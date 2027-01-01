import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { getAgencyTypeOrmConfig } from '../../config/typeorm.config';
import { CreateAiOperationalCosts1799000000000 } from '../../database/migrations/1799000000000-create-ai-operational-costs';
import { CreateAiSpendReservations1808200000000 } from '../../database/migrations/1808200000000-create-ai-spend-reservations';
import { CreateAiCreditWallet1808300000000 } from '../../database/migrations/1808300000000-create-ai-credit-wallet';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import {
  AiCostLedgerService,
  type AiCostEntryInput,
} from './ai-cost-ledger.service';
import { AiSpendAccessPolicy } from './ai-spend-access.policy';
import {
  AI_BOOKKEEPING_DEADLINE_MS,
  AiSpendDeniedError,
  AiSpendGate,
  type AiSpendRequest,
} from './ai-spend-gate.service';
import {
  AiUsageRecorder,
  type AiSend,
  type AiUsageContext,
} from './ai-usage-recorder.service';

const run = describePostgresIntegration();

const ENV = [
  'AI_SPEND_CONTROL_MODE',
  'AI_SPEND_KILL_SWITCH',
  'AI_SPEND_DISABLED_FEATURES',
  'AI_SPEND_GLOBAL_MONTHLY_USD',
  'AI_SPEND_TENANT_MONTHLY_USD',
  'AI_SPEND_PLATFORM_MONTHLY_USD',
];

/**
 * AI-ECO-E2 against real PostgreSQL: the gate's locking, its states and the
 * recorder running through it into the E1 ledger. Throwaway schema of the
 * guarded `_test` database. No provider is called.
 */
run('AI spend gate (real PostgreSQL)', () => {
  const schema = `eco2_${randomUUID().replace(/-/g, '')}`;
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const workspace = randomUUID();
  let db: DataSource;

  const config = () => ({
    ...(getAgencyTypeOrmConfig() as Extract<
      DataSourceOptions,
      { type: 'postgres' }
    >),
    entities: [],
    migrations: [],
    migrationsRun: false,
    synchronize: false,
    extra: { options: `-c search_path=${schema},public`, max: 12 },
  });

  beforeAll(async () => {
    db = new DataSource(config());
    await db.initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    const runner = db.createQueryRunner();
    await new CreateAiOperationalCosts1799000000000().up(runner);
    const migration = new CreateAiSpendReservations1808200000000();
    await migration.up(runner);
    await migration.down(runner);
    await migration.up(runner);
    await migration.up(runner);
    // The sweep also reads the E3 attempt receipts.
    await new CreateAiCreditWallet1808300000000().up(runner);
    await runner.release();
    // Only the columns the access policy reads.
    await db.query(
      `CREATE TABLE "${schema}".platform_accounts (tenant_id uuid, status varchar(30))`,
    );
    await db.query(
      `CREATE TABLE "${schema}".client_area_memberships (tenant_id uuid, user_id uuid)`,
    );
    await db.query(
      `CREATE TABLE "${schema}".tenant_product_entitlements (
         tenant_id uuid, product_key varchar(30), status varchar(30),
         starts_at timestamptz, ends_at timestamptz, trial_ends_at timestamptz)`,
    );
  });

  afterAll(async () => {
    for (const name of ENV) delete process.env[name];
    if (!db?.isInitialized) return;
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db.destroy();
  });

  beforeEach(async () => {
    for (const table of [
      'ai_spend_reservations',
      'ai_operational_costs',
      'platform_accounts',
      'tenant_product_entitlements',
      'client_area_memberships',
    ])
      await db.query(`DELETE FROM "${schema}".${table}`);
    for (const name of ENV) delete process.env[name];
    jest.restoreAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  /** A gate reads its configuration when it is built, as on a boot. */
  function gate(env: Record<string, string> = {}, source: DataSource = db) {
    for (const name of ENV) delete process.env[name];
    Object.assign(process.env, {
      AI_SPEND_CONTROL_MODE: 'enforce',
      AI_SPEND_GLOBAL_MONTHLY_USD: '100',
      AI_SPEND_TENANT_MONTHLY_USD: '1',
      AI_SPEND_PLATFORM_MONTHLY_USD: '1',
      ...env,
    });
    return new AiSpendGate(source, new AiSpendAccessPolicy(source));
  }

  const request = (
    patch: Partial<Omit<AiSpendRequest, 'context'>> & {
      context?: Partial<AiSpendRequest['context']>;
    } = {},
  ): AiSpendRequest => ({
    key: randomUUID(),
    provider: 'openai',
    model: 'gpt-5.6-terra',
    estimateUsd: '0.100000',
    ...patch,
    context: {
      feature: 'social.copy',
      tenantId: tenantA,
      workspaceId: workspace,
      agencyClientId: null,
      companyContextId: null,
      logicalId: 'op',
      ...patch.context,
    },
  });

  const rows = () =>
    db.query<
      Array<{
        reservation_key: string;
        status: string;
        denial_reason: string | null;
        reserved_usd: string | null;
        captured_usd: string | null;
        overrun_usd: string | null;
        note: string | null;
      }>
    >(
      `SELECT * FROM "${schema}".ai_spend_reservations ORDER BY created_at, id`,
    );

  const reasonOf = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => (error as AiSpendDeniedError).reason,
    );

  const parallel = async (
    target: AiSpendGate,
    count: number,
    tenantId: string,
  ) => {
    const reasons = await Promise.all(
      Array.from({ length: count }, () =>
        reasonOf(target.reserve(request({ context: { tenantId } }))),
      ),
    );
    return reasons.filter((reason) => reason === null).length;
  };

  describe('client policy (temporary)', () => {
    it('refuses Social AI to a client user in observe too, and nobody else', async () => {
      const clientUser = randomUUID();
      const staff = randomUUID();
      await db.query(
        `INSERT INTO "${schema}".client_area_memberships VALUES ($1, $2)`,
        [tenantA, clientUser],
      );
      const target = gate({ AI_SPEND_CONTROL_MODE: 'observe' });
      const ask = (context: Partial<AiSpendRequest['context']>) =>
        reasonOf(target.reserve(request({ context })));

      expect(await ask({ executorUserId: clientUser })).toBe(
        'client_social_ai_unavailable',
      );
      expect(
        await ask({
          feature: 'social.image_generation',
          executorUserId: clientUser,
        }),
      ).toBe('client_social_ai_unavailable');
      // The team for a client, automations, and the client's LeadFlow.
      expect(
        await ask({ executorUserId: staff, agencyClientId: randomUUID() }),
      ).toBeNull();
      expect(await ask({})).toBeNull();
      expect(
        await ask({
          feature: 'leadflow.agent_simulation',
          executorUserId: clientUser,
        }),
      ).toBeNull();
      // Another tenant's client is not this tenant's.
      expect(
        await ask({ tenantId: tenantB, executorUserId: clientUser }),
      ).toBeNull();
      expect(await rows()).toHaveLength(4);
    });

    it('does not let a stuck lock hold the attendance in observe', async () => {
      const holder = db.createQueryRunner();
      await holder.connect();
      await holder.startTransaction();
      await holder.query(`SELECT pg_advisory_xact_lock(hashtext('ai-spend'))`);
      try {
        await expect(
          gate({ AI_SPEND_CONTROL_MODE: 'observe' }).reserve(
            request({ context: { feature: 'leadflow.agent_decision' } }),
          ),
        ).resolves.toBeNull();
      } finally {
        await holder.rollbackTransaction();
        await holder.release();
      }
      // The call went on; its row is still written once the lock is gone.
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if ((await rows()).length) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(await rows()).toMatchObject([{ status: 'reserved' }]);
    }, 15_000);
  });

  describe('budgets', () => {
    it('never lets concurrent reservations pass the tenant ceiling', async () => {
      expect(await parallel(gate(), 25, tenantA)).toBe(10);
    });

    it('holds the platform ceiling across tenants', async () => {
      const target = gate({ AI_SPEND_GLOBAL_MONTHLY_USD: '0.5' });
      const [a, b] = await Promise.all([
        parallel(target, 10, tenantA),
        parallel(target, 10, tenantB),
      ]);
      expect(a + b).toBe(5);
      expect(await reasonOf(target.reserve(request()))).toBe(
        'global_budget_exhausted',
      );
    });

    it('keeps tenants and Lyra’s own operations in separate pools', async () => {
      const target = gate();
      await parallel(target, 10, tenantA);
      expect(await reasonOf(target.reserve(request()))).toBe(
        'tenant_budget_exhausted',
      );
      await target.reserve(request({ context: { tenantId: tenantB } }));
      const platform = () =>
        request({ context: { feature: 'leadflow.flow_test' } });
      for (let i = 0; i < 10; i += 1) await target.reserve(platform());
      expect(await reasonOf(target.reserve(platform()))).toBe(
        'platform_budget_exhausted',
      );
    });

    it('counts only this month', async () => {
      const target = gate();
      await parallel(target, 10, tenantA);
      await db.query(
        `UPDATE "${schema}".ai_spend_reservations SET created_at = now() - interval '40 days'`,
      );
      await expect(target.reserve(request())).resolves.toEqual(
        expect.any(String),
      );
    });
  });

  describe('settlement', () => {
    it('captures once, releases what was proven unbilled and blocks after an overrun', async () => {
      const target = gate({ AI_SPEND_TENANT_MONTHLY_USD: '0.2' });
      const first = request();
      const second = request();
      const firstId = await target.reserve(first);
      const secondId = await target.reserve(second);
      await target.release(secondId, 'http_429');
      await target.capture(firstId, '0.250000');
      await target.capture(firstId, '9.000000');
      await target.release(firstId, 'never');
      expect(await rows()).toMatchObject([
        {
          status: 'captured',
          captured_usd: '0.250000',
          overrun_usd: '0.150000',
        },
        { status: 'released', note: 'http_429' },
      ]);
      expect(await reasonOf(target.reserve(request()))).toBe(
        'tenant_budget_exhausted',
      );
    });

    it('refuses the same attempt twice, and allows it again once released', async () => {
      const target = gate();
      const attempt = request();
      const id = await target.reserve(attempt);
      expect(await reasonOf(target.reserve(attempt))).toBe('duplicate_attempt');
      expect(await target.openReservation(attempt.key, tenantA)).toBe(id);
      expect(await target.openReservation(attempt.key, tenantB)).toBeNull();
      await target.release(id, 'not_dispatched');
      const next = await target.reserve(attempt);
      expect(next).not.toBe(id);
      expect((await rows()).map((row) => row.status)).toEqual([
        'released',
        'reserved',
      ]);

      // A late settlement of the first never touches the one that followed.
      await target.release(id, 'late');
      await target.hold(id, 'late');
      await target.capture(id, '0.900000');
      expect((await rows()).map((row) => row.status)).toEqual([
        'released',
        'reserved',
      ]);
    });

    const costRow = (
      patch: Partial<AiCostEntryInput> = {},
    ): AiCostEntryInput => ({
      tenantId: tenantA,
      workspaceId: workspace,
      agencyClientId: null,
      companyContextId: null,
      sourceDomain: 'social.creative_studio',
      sourceType: 'image_generation',
      sourceId: 'gen-1',
      logicalType: 'image_generation',
      logicalId: 'op',
      operationKind: 'image.generate',
      provider: 'openai',
      model: 'gpt-image-2.5-terra',
      outcome: 'succeeded',
      usage: { unit: null, quantity: null, metrics: null },
      unitPrice: null,
      pricingVersion: 'v',
      cost: {
        status: 'known',
        amount: '0.070000',
        currency: 'USD',
        source: 'lyra_calculated',
      },
      occurredAt: new Date(),
      correlation: { contentItemId: null, projectId: null, taskId: null },
      metadata: { attempts: 1 },
      ...patch,
    });

    const imageAttempt = (sourceId: string) =>
      request({
        ledgerSource: { type: 'image_generation', id: sourceId },
        context: { feature: 'social.image_generation' },
      });

    it('settles from a ledger row of the same tenant and beneficiary only', async () => {
      const target = gate();
      await target.reserve(imageAttempt('gen-1'));
      const ledger = new AiCostLedgerService(db);
      for (const foreign of [
        { tenantId: tenantB },
        { workspaceId: randomUUID() },
        { agencyClientId: randomUUID() },
      ]) {
        await db.query(`DELETE FROM "${schema}".ai_operational_costs`);
        await ledger.record([costRow(foreign)]);
        await target.sweep();
        expect(await rows()).toMatchObject([{ status: 'reserved' }]);
      }
    });

    it('takes an image total as one attempt’s cost only when there was one', async () => {
      const target = gate();
      await target.reserve(imageAttempt('gen-1'));
      await target.reserve(imageAttempt('gen-2'));
      await new AiCostLedgerService(db).record([
        costRow(),
        costRow({ sourceId: 'gen-2', metadata: { attempts: 2 } }),
      ]);
      await target.sweep();
      expect(await rows()).toMatchObject([
        { status: 'captured', captured_usd: '0.070000' },
        { status: 'reserved', captured_usd: null },
      ]);
    });

    it('holds an orphan after a restart, then settles it from the ledger', async () => {
      const before = gate();
      const lost = request({
        ledgerSource: { type: 'video_operation', id: 'op-1' },
        context: { feature: 'social.video_generation' },
      });
      await before.reserve(lost);
      const orphan = request();
      await before.reserve(orphan);
      await db.query(
        `UPDATE "${schema}".ai_spend_reservations SET expires_at = now() - interval '1 minute'`,
      );

      // The process that reserved is gone: only the rows remain.
      const after = gate({ AI_SPEND_TENANT_MONTHLY_USD: '0.2' });
      await after.sweep();
      expect((await rows()).map((row) => row.status)).toEqual(['held', 'held']);
      expect(await reasonOf(after.reserve(request()))).toBe(
        'tenant_budget_exhausted',
      );

      await new AiCostLedgerService(db).record([
        {
          tenantId: tenantA,
          workspaceId: workspace,
          agencyClientId: null,
          companyContextId: null,
          sourceDomain: 'social.creative_studio',
          sourceType: 'video_operation',
          sourceId: 'op-1',
          logicalType: 'video_generation',
          logicalId: 'op',
          operationKind: 'video.initial',
          provider: 'vidu',
          model: 'q3',
          outcome: 'succeeded',
          usage: { unit: null, quantity: null, metrics: null },
          unitPrice: null,
          pricingVersion: 'v',
          cost: {
            status: 'known',
            amount: '0.050000',
            currency: 'USD',
            source: 'lyra_calculated',
          },
          occurredAt: new Date(),
          correlation: { contentItemId: null, projectId: null, taskId: null },
          metadata: {},
        },
      ]);
      await after.sweep();
      expect(await rows()).toMatchObject([
        { status: 'captured', captured_usd: '0.050000', note: 'from_ledger' },
        { status: 'held', note: 'orphaned', captured_usd: null },
        { status: 'denied', denial_reason: 'tenant_budget_exhausted' },
      ]);
    });
  });

  describe('authorization and modes', () => {
    it('enforce refuses whatever it cannot prove', async () => {
      expect(
        await reasonOf(gate().reserve(request({ estimateUsd: null }))),
      ).toBe('cost_not_estimable');
      expect(
        await reasonOf(
          gate({ AI_SPEND_TENANT_MONTHLY_USD: '' }).reserve(request()),
        ),
      ).toBe('budget_not_configured');
      const broken = {
        query: () => Promise.reject(new Error('down')),
        transaction: () => Promise.reject(new Error('down')),
      } as unknown as DataSource;
      expect(await reasonOf(gate({}, broken).reserve(request()))).toBe(
        'control_unavailable',
      );
      expect((await rows()).map((row) => row.status)).toEqual([
        'denied',
        'denied',
      ]);
    });

    it('observe refuses nothing and records what enforce would', async () => {
      const observe = {
        AI_SPEND_CONTROL_MODE: 'observe',
        AI_SPEND_TENANT_MONTHLY_USD: '0.05',
      };
      await gate(observe).reserve(request());
      await gate(observe).reserve(request({ estimateUsd: null }));
      expect(await rows()).toMatchObject([
        { status: 'reserved', denial_reason: 'tenant_budget_exhausted' },
        { status: 'reserved', denial_reason: 'cost_not_estimable' },
      ]);
      const broken = {
        query: () => Promise.reject(new Error('down')),
      } as unknown as DataSource;
      await expect(
        gate(observe, broken).reserve(request()),
      ).resolves.toBeNull();
    });

    it('applies the kill switch and disabled features even while observing', async () => {
      const observe = { AI_SPEND_CONTROL_MODE: 'observe' };
      expect(
        await reasonOf(
          gate({ ...observe, AI_SPEND_KILL_SWITCH: 'true' }).reserve(request()),
        ),
      ).toBe('kill_switch');
      for (const disabled of ['social', 'social.copy'])
        expect(
          await reasonOf(
            gate({ ...observe, AI_SPEND_DISABLED_FEATURES: disabled }).reserve(
              request(),
            ),
          ),
        ).toBe('feature_disabled');
    });

    it('reads the account status and the product entitlement', async () => {
      const target = gate();
      await db.query(
        `INSERT INTO "${schema}".platform_accounts VALUES ($1,'suspended')`,
        [tenantA],
      );
      expect(await reasonOf(target.reserve(request()))).toBe(
        'account_suspended',
      );
      await db.query(
        `INSERT INTO "${schema}".tenant_product_entitlements (tenant_id, product_key, status)
         VALUES ($1,'social','cancelled')`,
        [tenantB],
      );
      const other = (feature: 'social.copy' | 'leadflow.agent_decision') =>
        request({ context: { tenantId: tenantB, feature } });
      expect(await reasonOf(target.reserve(other('social.copy')))).toBe(
        'product_not_entitled',
      );
      // No row for LeadFlow: nothing is invented.
      await expect(
        target.reserve(other('leadflow.agent_decision')),
      ).resolves.toEqual(expect.any(String));
    });

    it('fails the boot on a configuration it cannot read', () => {
      expect(() => gate({ AI_SPEND_CONTROL_MODE: 'enforced' })).toThrow(
        'AI_SPEND_CONTROL_MODE',
      );
      expect(() => gate({ AI_SPEND_GLOBAL_MONTHLY_USD: '10,5' })).toThrow(
        'AI_SPEND_GLOBAL_MONTHLY_USD',
      );
    });
  });

  describe('through the usage recorder and the cost ledger', () => {
    const URL = 'https://api.openai.com/v1/chat/completions';
    const context: AiUsageContext = {
      feature: 'social.copy',
      tenantId: tenantA,
      workspaceId: workspace,
      agencyClientId: null,
      companyContextId: null,
      logicalId: 'copy-run',
    };
    const body = JSON.stringify({
      model: 'gpt-5.6-terra',
      messages: [{ role: 'user', content: 'oi' }],
    });
    const ok = () =>
      new Response(
        JSON.stringify({
          usage: { prompt_tokens: 1000, completion_tokens: 500 },
        }),
      );
    /** Two tries at most, like the modules' own loops. */
    const twice = async (send: AiSend) => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          const response = await send(URL, { method: 'POST', body });
          if (response.ok) return 'answer';
          if (attempt === 2) throw new Error('provider failed');
        } catch (error) {
          if (attempt === 2) throw new Error('provider failed');
          void error;
        }
      }
    };
    const recorder = (target: AiSpendGate, ledger?: AiCostLedgerService) =>
      new AiUsageRecorder(ledger ?? new AiCostLedgerService(db), target);

    it('captures what the ledger records, holds the doubtful and releases the unbilled', async () => {
      const target = gate({ AI_SPEND_TENANT_MONTHLY_USD: '50' });
      const fetchSpy = jest.spyOn(globalThis, 'fetch');

      fetchSpy.mockResolvedValueOnce(ok());
      await recorder(target).track(context, 'gpt-5.6-terra', twice);
      fetchSpy
        .mockResolvedValueOnce(new Response('', { status: 429 }))
        .mockResolvedValueOnce(ok());
      await recorder(target).track(context, 'gpt-5.6-terra', twice);
      fetchSpy
        .mockRejectedValueOnce(new DOMException('slow', 'TimeoutError'))
        .mockResolvedValueOnce(new Response('', { status: 500 }));
      await expect(
        recorder(target).track(context, 'gpt-5.6-terra', twice),
      ).rejects.toThrow('provider failed');

      const reservations = await rows();
      expect(reservations.map((row) => row.status)).toEqual([
        'captured',
        'released',
        'captured',
        'held',
        'held',
      ]);
      const [{ total }] = await db.query<Array<{ total: string }>>(
        `SELECT sum(provider_cost)::text AS total FROM "${schema}".ai_operational_costs`,
      );
      expect(total).toBe('0.016000');
      expect(
        reservations
          .filter((row) => row.status === 'captured')
          .map((row) => row.captured_usd),
      ).toEqual(['0.008000', '0.008000']);
      // The ceiling travels with the request when enforcing.
      expect(
        JSON.parse(fetchSpy.mock.calls[0][1]?.body as string),
      ).toMatchObject({ max_completion_tokens: 16_000 });
    });

    it('a refusal reaches no provider and no ledger, and surfaces as itself', async () => {
      const target = gate({ AI_SPEND_TENANT_MONTHLY_USD: '0' });
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      const failure = await recorder(target)
        .track(context, 'gpt-5.6-terra', twice)
        .catch((error: unknown) => error as AiSpendDeniedError);
      expect(failure).toBeInstanceOf(AiSpendDeniedError);
      expect(failure).toMatchObject({
        reason: 'tenant_budget_exhausted',
        attemptsSent: 0,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      // The module's retry did not ask the gate a second time.
      expect((await rows()).map((row) => row.status)).toEqual(['denied']);
      const [{ count }] = await db.query<Array<{ count: number }>>(
        `SELECT count(*)::int AS count FROM "${schema}".ai_operational_costs`,
      );
      expect(count).toBe(0);
    });

    it('still charges the budget when the cost ledger cannot be written', async () => {
      const target = gate();
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
      const ledger = {
        record: () => Promise.reject(new Error('down')),
      } as unknown as AiCostLedgerService;
      await expect(
        recorder(target, ledger).track(context, 'gpt-5.6-terra', twice),
      ).resolves.toBe('answer');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(await rows()).toMatchObject([
        { status: 'captured', captured_usd: '0.008000' },
      ]);
    });

    /** Every write to the reservations waits; reads and the ledger go on. */
    const lockReservations = async () => {
      const holder = db.createQueryRunner();
      await holder.connect();
      await holder.startTransaction();
      await holder.query(
        `LOCK TABLE "${schema}".ai_spend_reservations IN EXCLUSIVE MODE`,
      );
      return async () => {
        await holder.rollbackTransaction();
        await holder.release();
      };
    };

    it('delivers a paid answer while the settlement is stuck, then settles', async () => {
      const target = gate({ AI_SPEND_CONTROL_MODE: 'observe' });
      let unlock: (() => Promise<void>) | undefined;
      jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        unlock = await lockReservations();
        return ok();
      });
      const started = Date.now();
      try {
        await expect(
          recorder(target).track(context, 'gpt-5.6-terra', twice),
        ).resolves.toBe('answer');
        expect(Date.now() - started).toBeLessThan(
          AI_BOOKKEEPING_DEADLINE_MS + 1_500,
        );
        expect(await rows()).toMatchObject([{ status: 'reserved' }]);
      } finally {
        await unlock?.();
      }
      for (let i = 0; i < 40; i += 1) {
        if ((await rows())[0].status === 'captured') break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(await rows()).toMatchObject([
        { status: 'captured', captured_usd: '0.008000' },
      ]);
    }, 20_000);

    it('refuses while enforcing a stuck admission, and leaves nothing held', async () => {
      const target = gate();
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      // The account lookup waits, so the admission is abandoned before it books.
      const holder = db.createQueryRunner();
      await holder.connect();
      await holder.startTransaction();
      await holder.query(
        `LOCK TABLE "${schema}".platform_accounts IN ACCESS EXCLUSIVE MODE`,
      );
      try {
        await expect(
          recorder(target).track(context, 'gpt-5.6-terra', twice),
        ).rejects.toMatchObject({ reason: 'control_unavailable' });
      } finally {
        await holder.rollbackTransaction();
        await holder.release();
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(await rows()).toEqual([]);
    }, 20_000);

    it('sends the request untouched while observing', async () => {
      const target = gate({ AI_SPEND_CONTROL_MODE: 'observe' });
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
      await recorder(target).track(context, 'gpt-5.6-terra', twice);
      expect(fetchSpy.mock.calls[0][1]?.body).toBe(body);
    });
  });
});

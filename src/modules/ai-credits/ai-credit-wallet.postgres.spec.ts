import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { getAgencyTypeOrmConfig } from '../../config/typeorm.config';
import { CreateAiOperationalCosts1799000000000 } from '../../database/migrations/1799000000000-create-ai-operational-costs';
import { CreateAiSpendReservations1808200000000 } from '../../database/migrations/1808200000000-create-ai-spend-reservations';
import { CreateAiCreditWallet1808300000000 } from '../../database/migrations/1808300000000-create-ai-credit-wallet';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import { AdminAiCreditsService } from '../admin/services/admin-ai-credits.service';
import { PlatformAdminAuditEventEntity } from '../admin/entities';
import type { AdminPrincipal } from '../admin/types/admin-access.types';
import { AiCostLedgerService } from '../ai-costs/ai-cost-ledger.service';
import { AiSpendAccessPolicy } from '../ai-costs/ai-spend-access.policy';
import {
  AiSpendDeniedError,
  AiSpendGate,
  type AiSpendRequest,
} from '../ai-costs/ai-spend-gate.service';
import {
  AiUsageRecorder,
  type AiSend,
  type AiUsageContext,
} from '../ai-costs/ai-usage-recorder.service';
import { CreativeImageGenerationWorker } from '../social-creative-studio/creative-image-generation.worker';
import { AiCreditMeter } from './ai-credit-meter.service';
import {
  AI_CREDIT_RATE_CARDS,
  type AiCreditRateCard,
} from './ai-credit-rate-card';
import { AiCreditWalletService } from './ai-credit-wallet.service';

const run = describePostgresIntegration();

const ENV = [
  'AI_CREDITS_MODE',
  'AI_SPEND_CONTROL_MODE',
  'AI_SPEND_GLOBAL_MONTHLY_USD',
  'AI_SPEND_TENANT_MONTHLY_USD',
  'AI_SPEND_PLATFORM_MONTHLY_USD',
];

/** FICTITIOUS rates, for tests only. */
const CARD: AiCreditRateCard = {
  version: 'test.v1',
  effectiveFrom: '2020-01-01T00:00:00Z',
  rates: {
    'social.copy': { fixed: 10 },
    'leadflow.agent_decision': {
      per: [
        { unit: 'input_tokens', credits: 1, size: 100 },
        { unit: 'output_tokens', credits: 1, size: 100 },
      ],
    },
    'social.image_generation': {
      per: [{ unit: 'images', credits: 25, size: 1 }],
    },
  },
};

/**
 * AI-ECO-E3.1 against real PostgreSQL: the ledger's invariants, the wallet's
 * operations and the E2 gate debiting through it. Throwaway schema of the
 * guarded `_test` database. No provider is called.
 */
run('AI credit wallet (real PostgreSQL)', () => {
  const schema = `eco3_${randomUUID().replace(/-/g, '')}`;
  const agency = randomUUID();
  const workspace = randomUUID();
  const clientA = { id: randomUUID(), managed: randomUUID() };
  const clientB = { id: randomUUID(), managed: randomUUID() };
  const unprovisioned = randomUUID();
  const otherAgency = randomUUID();
  const clientUser = randomUUID();
  const staffUser = randomUUID();
  const admin = {
    adminId: randomUUID(),
    userId: null,
  } as AdminPrincipal;
  let db: DataSource;

  beforeAll(async () => {
    db = new DataSource({
      ...(getAgencyTypeOrmConfig() as Extract<
        DataSourceOptions,
        { type: 'postgres' }
      >),
      entities: [PlatformAdminAuditEventEntity],
      migrations: [],
      migrationsRun: false,
      synchronize: false,
      extra: { options: `-c search_path=${schema},public`, max: 16 },
    });
    await db.initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    const runner = db.createQueryRunner();
    await new CreateAiOperationalCosts1799000000000().up(runner);
    await new CreateAiSpendReservations1808200000000().up(runner);
    const migration = new CreateAiCreditWallet1808300000000();
    await migration.up(runner);
    await migration.down(runner);
    await migration.up(runner);
    await migration.up(runner);
    await runner.release();
    // Only what the code under test reads of other modules' tables.
    await db.query(`
      CREATE TABLE platform_accounts (tenant_id uuid, status varchar(30));
      CREATE TABLE client_area_memberships (tenant_id uuid, user_id uuid);
      CREATE TABLE tenant_product_entitlements (
        tenant_id uuid, product_key varchar(30), status varchar(30),
        starts_at timestamptz, ends_at timestamptz, trial_ends_at timestamptz);
      CREATE TABLE agency_clients (
        id uuid, tenant_id uuid, managed_tenant_id uuid);
      CREATE TABLE social_creative_generations (
        id uuid, tenant_id uuid, workspace_id uuid, agency_client_id uuid,
        status varchar(20), attempts int, model varchar(120));
      CREATE TABLE social_creative_generation_outputs (generation_id uuid);
      CREATE TABLE platform_admin_audit_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_admin_id uuid,
        actor_user_id uuid, action varchar(120), target_type varchar(80),
        target_id varchar(160), outcome varchar(20), ip_address varchar(120),
        user_agent text, metadata jsonb, created_at timestamptz DEFAULT now())
    `);
  });

  afterAll(async () => {
    for (const name of ENV) delete process.env[name];
    if (!db?.isInitialized) return;
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db.destroy();
  });

  beforeEach(async () => {
    await db.query(`
      TRUNCATE ai_credit_entries, ai_credit_reservations, ai_credit_operations,
        ai_credit_lots, ai_credit_wallets, ai_attempt_receipts,
        ai_spend_reservations, ai_operational_costs, platform_accounts,
        client_area_memberships, agency_clients, platform_admin_audit_events,
        social_creative_generations, social_creative_generation_outputs
    `);
    for (const tenant of [agency, clientA.managed, clientB.managed])
      await db.query(`INSERT INTO platform_accounts VALUES ($1, 'active')`, [
        tenant,
      ]);
    for (const [id, tenant, managed] of [
      [clientA.id, agency, clientA.managed],
      [clientB.id, agency, clientB.managed],
      [unprovisioned, agency, null],
    ])
      await db.query(`INSERT INTO agency_clients VALUES ($1,$2,$3)`, [
        id,
        tenant,
        managed,
      ]);
    await db.query(`INSERT INTO client_area_memberships VALUES ($1,$2)`, [
      agency,
      clientUser,
    ]);
    jest.restoreAllMocks();
    for (const level of ['log', 'warn', 'error'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  });

  /** A gate and wallet read their configuration when built, as on a boot. */
  function system(
    env: Record<string, string> = { AI_CREDITS_MODE: 'enforce' },
    cards: readonly AiCreditRateCard[] = [CARD],
  ) {
    for (const name of ENV) delete process.env[name];
    Object.assign(process.env, env);
    const meter = new AiCreditMeter(db, cards);
    const gate = new AiSpendGate(db, new AiSpendAccessPolicy(db), meter);
    const wallets = new AiCreditWalletService(db, meter);
    const recorder = new AiUsageRecorder(new AiCostLedgerService(db), gate);
    return { meter, gate, wallets, recorder };
  }

  let sequence = 0;
  const grant = (
    wallets: AiCreditWalletService,
    beneficiaryTenantId: string,
    credits: number,
    patch: Partial<Parameters<AiCreditWalletService['grant']>[0]> = {},
  ) =>
    wallets.grant({
      kind: 'grant_manual',
      category: 'included',
      beneficiaryTenantId,
      credits,
      reason: 'test grant',
      actorAdminId: admin.adminId,
      idempotencyKey: `key-${++sequence}-${randomUUID()}`,
      ...patch,
    });

  const request = (
    context: Partial<AiSpendRequest['context']> = {},
    patch: Partial<Omit<AiSpendRequest, 'context'>> = {},
  ): AiSpendRequest => ({
    key: randomUUID(),
    provider: 'openai',
    model: 'gpt-5.6-terra',
    estimateUsd: '0.100000',
    ...patch,
    context: {
      feature: 'social.copy',
      tenantId: agency,
      workspaceId: workspace,
      agencyClientId: clientA.id,
      companyContextId: null,
      logicalId: 'op',
      ...context,
    },
  });

  const reservations = () =>
    db.query<
      Array<{
        id: string;
        spend: string;
        status: string;
        amount: string;
        captured: string | null;
        version: string;
        evidence: Record<string, unknown> | null;
        note: string | null;
      }>
    >(
      `SELECT id, spend_reservation_id AS spend, status, amount::text AS amount,
              captured::text AS captured, rate_card_version AS version,
              evidence, note
         FROM ai_credit_reservations ORDER BY created_at, id`,
    );

  const spendRows = () =>
    db.query<Array<{ status: string; denial_reason: string | null }>>(
      `SELECT status, denial_reason FROM ai_spend_reservations
        ORDER BY created_at, id`,
    );

  /** Every balance is the sum of its entries. */
  async function expectLedgerConsistent() {
    const broken = await db.query<unknown[]>(
      `SELECT l.id FROM ai_credit_lots l
         LEFT JOIN ai_credit_entries e ON e.lot_id = l.id
        GROUP BY l.id
       HAVING l.available <> COALESCE(SUM(e.available_delta), 0)
           OR l.reserved <> COALESCE(SUM(e.reserved_delta), 0)`,
    );
    expect(broken).toEqual([]);
  }

  describe('grants', () => {
    it('is idempotent, also concurrently, and refuses a reused key', async () => {
      const { wallets } = system();
      const input = {
        kind: 'grant_manual' as const,
        category: 'promotional' as const,
        beneficiaryTenantId: clientA.managed,
        credits: 100,
        reason: 'welcome',
        actorAdminId: admin.adminId,
        idempotencyKey: 'same-key-0001',
      };
      const results = await Promise.all(
        Array.from({ length: 6 }, () => wallets.grant(input)),
      );
      expect(results.filter((result) => !result.replayed)).toHaveLength(1);
      expect(new Set(results.map((result) => result.operationId)).size).toBe(1);
      expect(new Set(results.map((result) => result.lotId)).size).toBe(1);
      expect(await wallets.balance(clientA.managed)).toMatchObject({
        available: 100,
        reserved: 0,
      });
      await expect(
        wallets.grant({ ...input, credits: 200 }),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        wallets.grant({ ...input, beneficiaryTenantId: clientB.managed }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await wallets.balance(clientB.managed)).toMatchObject({
        available: 0,
      });
      const [{ contracting }] = await db.query<Array<{ contracting: string }>>(
        `SELECT contracting_tenant_id AS contracting FROM ai_credit_operations`,
      );
      expect(contracting).toBe(agency);
      await expectLedgerConsistent();
    });

    it('needs an active beneficiary and keeps each origin to its categories', async () => {
      const { wallets } = system();
      await expect(grant(wallets, randomUUID(), 5)).rejects.toMatchObject({
        status: 404,
      });
      await db.query(
        `UPDATE platform_accounts SET status = 'suspended' WHERE tenant_id = $1`,
        [clientB.managed],
      );
      await expect(grant(wallets, clientB.managed, 5)).rejects.toMatchObject({
        status: 409,
      });
      await expect(
        grant(wallets, clientA.managed, 5, { category: 'purchased' }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(grant(wallets, clientA.managed, 1.5)).rejects.toMatchObject({
        status: 400,
      });
      await expect(
        grant(wallets, clientA.managed, 5, { expiresAt: new Date(0) }),
      ).rejects.toMatchObject({ status: 400 });
      // The contracts prepared for plans and payments.
      await grant(wallets, clientA.managed, 7, {
        kind: 'grant_purchase',
        category: 'purchased',
        actorAdminId: null,
        sourceReference: 'gateway:payment-1',
      });
      await grant(wallets, clientA.managed, 3, {
        kind: 'grant_plan',
        actorAdminId: null,
      });
      expect((await wallets.balance(clientA.managed)).byCategory).toMatchObject(
        { purchased: { available: 7 }, included: { available: 3 } },
      );
      const [{ count }] = await db.query<Array<{ count: number }>>(
        `SELECT count(*)::int AS count FROM ai_credit_wallets`,
      );
      expect(count).toBe(1);
    });

    it('writes one admin audit event, in the same transaction', async () => {
      const { wallets } = system();
      const service = new AdminAiCreditsService(wallets);
      const dto = {
        credits: 50,
        category: 'included' as const,
        reason: 'pilot credits',
        idempotencyKey: 'admin-key-0001',
      };
      await service.grant(admin, clientA.managed, dto, {});
      await service.grant(admin, clientA.managed, dto, {});
      const events = await db.query<Array<Record<string, unknown>>>(
        `SELECT action, target_type, target_id, metadata
           FROM platform_admin_audit_events`,
      );
      expect(events).toMatchObject([
        {
          action: 'admin.ai_credits.granted',
          target_type: 'customer',
          target_id: clientA.managed,
          metadata: { credits: 50, category: 'included' },
        },
      ]);

      // No audit, no credit.
      await db.query(
        `ALTER TABLE "${schema}".platform_admin_audit_events
           ADD CONSTRAINT refuses CHECK (action = 'none') NOT VALID`,
      );
      await expect(
        service.grant(
          admin,
          clientA.managed,
          { ...dto, idempotencyKey: 'admin-key-0002' },
          {},
        ),
      ).rejects.toThrow('refuses');
      await db.query(
        `ALTER TABLE "${schema}".platform_admin_audit_events
           DROP CONSTRAINT refuses`,
      );
      expect((await service.wallet(clientA.managed)).available).toBe(50);
    });
  });

  describe('the ledger itself', () => {
    it('cannot be rewritten nor go negative, whatever the code does', async () => {
      const { wallets } = system();
      const { lotId } = await grant(wallets, clientA.managed, 10);
      const [lot] = await db.query<Array<{ wallet: string }>>(
        `SELECT wallet_id AS wallet FROM ai_credit_lots WHERE id = $1`,
        [lotId],
      );
      await expect(
        db.query(`UPDATE ai_credit_entries SET available_delta = 999`),
      ).rejects.toThrow('append-only');
      await expect(db.query(`DELETE FROM ai_credit_entries`)).rejects.toThrow(
        'append-only',
      );
      await expect(
        db.query(
          `INSERT INTO ai_credit_entries
             (wallet_id, lot_id, entry_type, available_delta, reserved_delta)
           VALUES ($1, $2, 'expire', -11, 0)`,
          [lot.wallet, lotId],
        ),
      ).rejects.toThrow('CK_ai_credit_lots_balance');
      await expect(
        db.query(
          `INSERT INTO ai_credit_entries
             (wallet_id, lot_id, entry_type, available_delta, reserved_delta)
           VALUES ($1, $2, 'expire', 5, 0)`,
          [lot.wallet, lotId],
        ),
      ).rejects.toThrow('CK_ai_credit_entries_shape');
      // An entry cannot move another wallet's lot.
      await expect(
        db.query(
          `INSERT INTO ai_credit_entries
             (wallet_id, lot_id, entry_type, available_delta, reserved_delta)
           VALUES ($1, $2, 'expire', -1, 0)`,
          [randomUUID(), lotId],
        ),
      ).rejects.toThrow('FK_ai_credit_entries_lot');
      await expectLedgerConsistent();
    });
  });

  describe('consumption through the gate', () => {
    it('never holds more than the balance under concurrency', async () => {
      const { wallets, gate } = system();
      await grant(wallets, clientA.managed, 35);
      const outcomes = await Promise.allSettled(
        Array.from({ length: 12 }, () => gate.reserve(request())),
      );
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(3);
      for (const outcome of outcomes)
        if (outcome.status === 'rejected')
          expect(outcome.reason).toMatchObject({
            reason: 'insufficient_credits',
          });
      expect(await wallets.balance(clientA.managed)).toMatchObject({
        available: 5,
        reserved: 30,
      });
      // Refused attempts are recorded and occupy no USD budget.
      expect(
        (await spendRows()).filter((row) => row.status === 'denied'),
      ).toHaveLength(9);
      await expectLedgerConsistent();
    });

    it('captures once or releases once, by the reservation id', async () => {
      const { wallets, gate } = system();
      await grant(wallets, clientA.managed, 100);
      const first = await gate.reserve(request());
      const second = await gate.reserve(request());
      await Promise.all([
        gate.deliver(first, {}, { proof: 1 }),
        gate.deliver(first, {}, { proof: 1 }),
      ]);
      await gate.undelivered(first, 'late');
      await gate.release(first, 'late');
      await gate.undelivered(second, 'not_delivered');
      await gate.undelivered(second, 'not_delivered');
      await gate.deliver(second, {}, { proof: 2 });
      expect(await reservations()).toMatchObject([
        { status: 'captured', captured: '10', evidence: { proof: 1 } },
        { status: 'released', captured: null },
      ]);
      expect(await wallets.balance(clientA.managed)).toMatchObject({
        available: 90,
        reserved: 0,
      });
      await expectLedgerConsistent();
    });

    it('charges the units used, never above the held ceiling', async () => {
      const { wallets, gate } = system();
      await grant(wallets, clientA.managed, 1000);
      const ask = () =>
        gate.reserve(
          request(
            { feature: 'leadflow.agent_decision' },
            { units: { input_tokens: 10_000, output_tokens: 2_000 } },
          ),
        );
      const cheap = await ask();
      await gate.deliver(
        cheap,
        { input_tokens: 1_001, output_tokens: 1 },
        { proof: true },
      );
      const huge = await ask();
      await gate.deliver(huge, { input_tokens: 1e9, output_tokens: 0 }, {});
      const blind = await ask();
      await gate.deliver(blind, { input_tokens: 5 }, {});
      expect(await reservations()).toMatchObject([
        { status: 'captured', amount: '120', captured: '12' },
        { status: 'captured', amount: '120', captured: '120' },
        // Unknown consumption is not debited: it stays held for a person.
        { status: 'reserved', captured: null, note: 'units_unknown' },
      ]);
      expect(await wallets.balance(clientA.managed)).toMatchObject({
        available: 748,
        reserved: 120,
      });
      await expect(
        gate.reserve(request({ feature: 'leadflow.agent_decision' })),
      ).rejects.toMatchObject({ reason: 'credits_not_estimable' });
      await expectLedgerConsistent();
    });

    it('debits only the beneficiary of the operation', async () => {
      const { wallets, gate } = system();
      await grant(wallets, agency, 100);
      await grant(wallets, clientA.managed, 10);
      await gate.deliver(await gate.reserve(request()), {}, {});
      // Client A is empty now: neither the agency nor B pays for it.
      await expect(gate.reserve(request())).rejects.toMatchObject({
        reason: 'insufficient_credits',
      });
      for (const agencyClientId of [clientB.id, unprovisioned, randomUUID()])
        await expect(
          gate.reserve(request({ agencyClientId })),
        ).rejects.toMatchObject({ reason: 'insufficient_credits' });
      // A client of this agency named under another tenant is nobody.
      await expect(
        gate.reserve(request({ tenantId: otherAgency })),
      ).rejects.toMatchObject({ reason: 'insufficient_credits' });
      // The agency's own operation is the agency's.
      await gate.deliver(
        await gate.reserve(request({ agencyClientId: null })),
        {},
        {},
      );
      expect((await wallets.balance(agency)).available).toBe(90);
      expect((await wallets.balance(clientA.managed)).available).toBe(0);
    });

    it('spends by expiry then category, and keeps purchased from the agency', async () => {
      const { wallets, gate } = system();
      const soon = new Date(Date.now() + 3_600_000);
      await grant(wallets, clientA.managed, 100, {
        kind: 'grant_purchase',
        category: 'purchased',
      });
      await grant(wallets, clientA.managed, 4, { category: 'promotional' });
      await grant(wallets, clientA.managed, 3, { expiresAt: soon });
      await grant(wallets, clientA.managed, 5);
      // Staff of the agency: 12 without the purchased credits is enough for one.
      await gate.deliver(
        await gate.reserve(request({ executorUserId: staffUser })),
        {},
        {},
      );
      await expect(
        gate.reserve(request({ executorUserId: staffUser })),
      ).rejects.toMatchObject({ reason: 'insufficient_credits' });
      expect((await wallets.balance(clientA.managed)).byCategory).toMatchObject(
        {
          // The expiring lot first, then promotional, then included.
          included: { available: 2 },
          promotional: { available: 0 },
          purchased: { available: 100 },
        },
      );
      // The client itself, and its automations, may spend what it bought.
      await gate.deliver(
        await gate.reserve(
          request(
            {
              feature: 'leadflow.agent_decision',
              executorUserId: clientUser,
            },
            { units: { input_tokens: 500, output_tokens: 500 } },
          ),
        ),
        { input_tokens: 500, output_tokens: 500 },
        {},
      );
      await gate.deliver(await gate.reserve(request()), {}, {});
      expect((await wallets.balance(clientA.managed)).available).toBe(82);
      await expectLedgerConsistent();
    });

    it('expires by an entry, never spending what has expired', async () => {
      const { wallets, gate } = system();
      await grant(wallets, clientA.managed, 30, {
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      const held = await gate.reserve(request());
      await db.query(
        `UPDATE ai_credit_lots SET expires_at = now() - interval '1 second'`,
      );
      expect((await wallets.balance(clientA.managed)).available).toBe(0);
      await expect(gate.reserve(request())).rejects.toMatchObject({
        reason: 'insufficient_credits',
      });
      await wallets.sweep();
      await gate.undelivered(held, 'not_delivered');
      await wallets.sweep();
      expect(await wallets.balance(clientA.managed)).toMatchObject({
        available: 0,
        reserved: 0,
      });
      const { items } = await wallets.statement(clientA.managed, {});
      expect(
        items.map((item) => (item as unknown as { type: string }).type),
      ).toEqual(['expire', 'release', 'expire', 'reserve', 'grant_manual']);
      await expectLedgerConsistent();
    });
  });

  describe('reversals and adjustments', () => {
    it('gives back a debit once, takes back only what is left of a grant', async () => {
      const { wallets, gate } = system();
      const { lotId } = await grant(wallets, clientA.managed, 6);
      await grant(wallets, clientA.managed, 24, { category: 'promotional' });
      await gate.deliver(await gate.reserve(request()), {}, {});
      const [debit] = await reservations();
      const base = {
        beneficiaryTenantId: clientA.managed,
        actorAdminId: admin.adminId,
        reason: 'audited correction',
      };
      const refund = {
        ...base,
        reservationId: debit.id,
        credits: 4,
        idempotencyKey: 'refund-0001',
      };
      await wallets.reverse(refund);
      expect(await wallets.reverse(refund)).toMatchObject({
        replayed: true,
        credits: 4,
      });
      await wallets.reverse({
        ...base,
        reservationId: debit.id,
        idempotencyKey: 'refund-0002',
      });
      await expect(
        wallets.reverse({
          ...base,
          reservationId: debit.id,
          idempotencyKey: 'refund-0003',
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect((await wallets.balance(clientA.managed)).available).toBe(30);

      // Held: released whole, and the late delivery debits nothing.
      const held = await gate.reserve(request());
      const open = await wallets.openReservations(clientA.managed);
      expect(open).toMatchObject([{ amount: 10 }]);
      await wallets.reverse({
        ...base,
        reservationId: open[0].id,
        idempotencyKey: 'release-0001',
      });
      await gate.deliver(held, {}, {});
      expect(await wallets.balance(clientA.managed)).toMatchObject({
        available: 30,
        reserved: 0,
      });

      // Another beneficiary cannot touch any of it.
      for (const [index, target] of [
        { reservationId: debit.id },
        { lotId },
      ].entries())
        await expect(
          wallets.reverse({
            ...base,
            ...target,
            beneficiaryTenantId: clientB.managed,
            idempotencyKey: `cross-000${index}`,
          }),
        ).rejects.toMatchObject({ status: 404 });

      await wallets.adjust({
        ...base,
        lotId: lotId as string,
        credits: -2,
        idempotencyKey: 'adjust-0001',
      });
      await expect(
        wallets.adjust({
          ...base,
          lotId: lotId as string,
          credits: -100,
          idempotencyKey: 'adjust-0002',
        }),
      ).rejects.toMatchObject({ status: 409 });
      await wallets.reverse({
        ...base,
        lotId,
        idempotencyKey: 'grant-rev-0001',
      });
      expect((await wallets.balance(clientA.managed)).available).toBe(24);

      const statement = await wallets.statement(clientA.managed, {
        audit: true,
      });
      expect(statement.items[0]).toMatchObject({
        type: 'reversal',
        reason: 'audited correction',
        actorAdminId: admin.adminId,
      });
      // A product never sees who, why or what it cost.
      const product = await wallets.statement(clientA.managed, { limit: 2 });
      expect(Object.keys(product.items[0])).not.toEqual(
        expect.arrayContaining(['reason']),
      );
      expect(product.items[0]).not.toHaveProperty('evidence');
      const next = await wallets.statement(clientA.managed, {
        before: product.nextCursor as string,
      });
      expect(Number(next.items[0].id)).toBeLessThan(
        Number(product.items[1].id),
      );
      expect(await wallets.consumption(clientA.managed, {})).toMatchObject({
        total: 0,
        features: [{ feature: 'social.copy', operations: 1, credits: 0 }],
      });
      await expectLedgerConsistent();
    });
  });

  describe('through the usage recorder', () => {
    const context: AiUsageContext = {
      feature: 'leadflow.agent_decision',
      tenantId: agency,
      workspaceId: workspace,
      agencyClientId: clientA.id,
      companyContextId: null,
      logicalId: 'turn-1',
    };
    const ok = () =>
      new Response(
        JSON.stringify({
          model: 'gpt-5.6-terra',
          usage: { prompt_tokens: 1000, completion_tokens: 500 },
        }),
        { status: 200 },
      );
    const call = async (send: AiSend) => {
      const post = () =>
        send('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }),
        });
      let response = await post().catch(() => null);
      if (!response?.ok) response = await post();
      if (!response.ok) throw new Error('provider failed');
      return 'answer';
    };

    async function funded(env?: Record<string, string>) {
      const built = system(env);
      await grant(built.wallets, clientA.managed, 10_000);
      return built;
    }

    it('debits only the attempt that delivered, with durable evidence', async () => {
      const { recorder, wallets } = await funded();
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValueOnce(new DOMException('slow', 'TimeoutError'))
        .mockResolvedValueOnce(ok());
      await recorder.track(context, 'gpt-5.6-terra', call);
      // Timeout: the USD cost is unknown and stays held; no credits are due.
      expect((await spendRows()).map((row) => row.status)).toEqual([
        'held',
        'captured',
      ]);
      expect(await reservations()).toMatchObject([
        { status: 'released' },
        {
          status: 'captured',
          captured: '15',
          evidence: {
            rateCardVersion: 'test.v1',
            provider: 'openai',
            usage: { input_tokens: 1000, output_tokens: 500 },
            costSource: { type: 'provider_attempt' },
          },
        },
      ]);
      expect((await wallets.balance(clientA.managed)).available).toBe(9985);
      // The ceiling travels with a request debited by output token.
      expect(
        JSON.parse(fetchSpy.mock.calls[0][1]?.body as string),
      ).toMatchObject({ max_completion_tokens: 16_000 });
    });

    it('debits nothing when the operation delivered nothing', async () => {
      const { recorder, wallets } = await funded();
      jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValueOnce(new DOMException('slow', 'TimeoutError'))
        .mockResolvedValueOnce(new Response('', { status: 429 }));
      await expect(
        recorder.track(context, 'gpt-5.6-terra', call),
      ).rejects.toThrow('provider failed');
      expect((await reservations()).map((row) => row.status)).toEqual([
        'released',
        'released',
      ]);
      expect((await wallets.balance(clientA.managed)).available).toBe(10_000);
    });

    it('refuses before the provider when the wallet is short', async () => {
      const { recorder } = system();
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      await expect(
        recorder.track(context, 'gpt-5.6-terra', call),
      ).rejects.toBeInstanceOf(AiSpendDeniedError);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(await spendRows()).toMatchObject([
        { status: 'denied', denial_reason: 'insufficient_credits' },
      ]);
    });

    it('survives lost writes without calling again, and recovers per attempt', async () => {
      const { recorder, wallets, meter } = await funded();
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(() => Promise.resolve(ok()));
      // The settlement fails: the process keeps the answer and the hold.
      const deliver = jest
        .spyOn(meter, 'deliver')
        .mockRejectedValueOnce(new Error('down'));
      await expect(
        recorder.track(context, 'gpt-5.6-terra', call),
      ).resolves.toBe('answer');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(await reservations()).toMatchObject([{ status: 'reserved' }]);
      deliver.mockRestore();
      await wallets.sweep();
      await wallets.sweep();
      expect(await reservations()).toMatchObject([
        { status: 'captured', captured: '15', evidence: { recovered: true } },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect((await wallets.balance(clientA.managed)).available).toBe(9985);
    });

    it('keeps the debit evidence when the cost ledger cannot be written', async () => {
      const { gate } = await funded();
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(ok());
      const recorder = new AiUsageRecorder(
        {
          record: () => Promise.reject(new Error('down')),
        } as unknown as AiCostLedgerService,
        gate,
      );
      await recorder.track(context, 'gpt-5.6-terra', call);
      expect(await reservations()).toMatchObject([
        {
          status: 'captured',
          evidence: { usage: { input_tokens: 1000 } },
        },
      ]);
    });

    it('keeps the version it was held under when the table changes', async () => {
      const v2: AiCreditRateCard = {
        version: 'test.v2',
        effectiveFrom: '2021-01-01T00:00:00Z',
        rates: { 'social.copy': { fixed: 40 } },
      };
      const before = await funded();
      const held = await before.gate.reserve(request());
      const after = system(undefined, [CARD, v2]);
      await after.gate.deliver(held, {}, {});
      await after.gate.deliver(await after.gate.reserve(request()), {}, {});
      expect(await reservations()).toMatchObject([
        { version: 'test.v1', captured: '10' },
        { version: 'test.v2', captured: '40' },
      ]);
      // A version still in the future is not in force.
      const later = { ...v2, version: 'v3', effectiveFrom: '2999-01-01' };
      const { gate } = system(undefined, [CARD, later]);
      await gate.reserve(request());
      expect((await reservations())[2]).toMatchObject({ version: 'test.v1' });
    });
  });

  describe('asynchronous image attempts', () => {
    const generation = async (status: string, attempts: number, images = 0) => {
      const id = randomUUID();
      await db.query(
        `INSERT INTO social_creative_generations VALUES ($1,$2,$3,$4,$5,$6,'m')`,
        [id, agency, workspace, clientA.id, status, attempts],
      );
      for (let index = 0; index < images; index += 1)
        await db.query(
          `INSERT INTO social_creative_generation_outputs VALUES ($1)`,
          [id],
        );
      return id;
    };

    it('recovers each attempt from the state of its generation', async () => {
      const { gate, wallets } = system();
      await grant(wallets, clientA.managed, 1000);
      const hold = (id: string, attempt: number) =>
        gate.reserve(
          request(
            { feature: 'social.image_generation', logicalId: id },
            { key: `image:${id}:${attempt}`, units: { images: 4 } },
          ),
        );
      const completed = await generation('completed', 2, 3);
      const running = await generation('processing', 1);
      const failed = await generation('failed', 1);
      await hold(completed, 1);
      await hold(completed, 2);
      await hold(running, 1);
      await hold(failed, 1);
      const worker = new CreativeImageGenerationWorker(
        db,
        {} as never,
        {} as never,
        { workerEnabled: true } as never,
        {} as never,
        {} as never,
        gate,
      );
      await worker.recoverCredits();
      await worker.recoverCredits();
      const rows = await db.query<
        Array<{ key: string; status: string; captured: string | null }>
      >(
        `SELECT s.reservation_key AS key, r.status, r.captured::text AS captured
           FROM ai_credit_reservations r
           JOIN ai_spend_reservations s ON s.id = r.spend_reservation_id`,
      );
      expect(Object.fromEntries(rows.map((r) => [r.key, r]))).toMatchObject({
        [`image:${completed}:1`]: { status: 'released' },
        [`image:${completed}:2`]: { status: 'captured', captured: '75' },
        [`image:${running}:1`]: { status: 'reserved' },
        [`image:${failed}:1`]: { status: 'released' },
      });
      await expectLedgerConsistent();
    });

    it('captures a lost USD settlement from the attempt receipt', async () => {
      const { gate } = system({});
      const id = await gate.reserve(
        request({ feature: 'social.image_generation' }, { key: 'image:g:2' }),
      );
      await gate.receipt(id, '0.030000', { attempt: 2 });
      await gate.receipt(id, '0.990000', { attempt: 2 });
      await gate.sweep();
      const [row] = await db.query<Array<Record<string, string>>>(
        `SELECT status, captured_usd, note FROM ai_spend_reservations`,
      );
      expect(row).toEqual({
        status: 'captured',
        captured_usd: '0.030000',
        note: 'from_receipt',
      });
    });
  });

  describe('temporary launch policy', () => {
    it('is what the defaults do: nothing is debited or refused for credits', async () => {
      expect(AI_CREDIT_RATE_CARDS).toEqual([]);
      for (const { gate } of [
        system({}),
        system({ AI_CREDITS_MODE: 'enforce' }, AI_CREDIT_RATE_CARDS),
      ]) {
        await expect(
          gate.reserve(
            request({
              feature: 'leadflow.agent_decision',
              executorUserId: clientUser,
            }),
          ),
        ).resolves.toEqual(expect.any(String));
        await expect(
          gate.reserve(request({ executorUserId: clientUser })),
        ).rejects.toMatchObject({ reason: 'client_social_ai_unavailable' });
      }
      const [{ count }] = await db.query<Array<{ count: number }>>(
        `SELECT (SELECT count(*) FROM ai_credit_wallets)::int
              + (SELECT count(*) FROM ai_credit_reservations)::int AS count`,
      );
      expect(count).toBe(0);
      expect(() => system({ AI_CREDITS_MODE: 'observe' })).toThrow();
    });

    it('never debits video, platform operations or an unknown client', async () => {
      for (const feature of [
        'social.video_generation',
        'leadflow.flow_test',
      ] as const)
        expect(() =>
          system(undefined, [{ ...CARD, rates: { [feature]: { fixed: 1 } } }]),
        ).toThrow('cannot be debited');
      const { gate } = system();
      await expect(
        gate.reserve(request({ agencyClientId: null, clientUnresolved: true })),
      ).resolves.toEqual(expect.any(String));
      expect(await reservations()).toEqual([]);
    });
  });
});

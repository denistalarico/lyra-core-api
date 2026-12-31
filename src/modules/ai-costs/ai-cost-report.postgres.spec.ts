import { fakeAiSpend } from './testing/ai-usage.fake';
import { randomUUID } from 'node:crypto';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { getAgencyTypeOrmConfig } from '../../config/typeorm.config';
import { CreateAiOperationalCosts1799000000000 } from '../../database/migrations/1799000000000-create-ai-operational-costs';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import {
  AiCostLedgerService,
  type AiCostEntryInput,
} from './ai-cost-ledger.service';
import {
  AiUsageRecorder,
  type AiUsageContext,
} from './ai-usage-recorder.service';

const run = describePostgresIntegration();

/**
 * AI-ECO-E1 against real PostgreSQL: the recorder writing through the real
 * ledger, and the consolidated report over it and over rows written before E1.
 * Throwaway schema of the guarded `_test` database. No provider is called.
 */
run('AI cost report (real PostgreSQL)', () => {
  const schema = `eco1_${randomUUID().replace(/-/g, '')}`;
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const workspaceA = randomUUID();
  const workspaceB = randomUUID();
  const client = randomUUID();
  let db: DataSource;
  let ledger: AiCostLedgerService;

  const config = () => ({
    ...(getAgencyTypeOrmConfig() as Extract<
      DataSourceOptions,
      { type: 'postgres' }
    >),
    entities: [],
    migrations: [],
    migrationsRun: false,
    synchronize: false,
    extra: { options: `-c search_path=${schema},public` },
  });

  beforeAll(async () => {
    db = new DataSource(config());
    await db.initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    const runner = db.createQueryRunner();
    await new CreateAiOperationalCosts1799000000000().up(runner);
    await runner.release();
    // Only the columns that tell a client's user from the team.
    await db.query(
      `CREATE TABLE "${schema}".client_area_memberships (tenant_id uuid, user_id uuid)`,
    );
    ledger = new AiCostLedgerService(db);
  });

  afterAll(async () => {
    if (!db?.isInitialized) return;
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db.destroy();
  });

  beforeEach(async () => {
    await db.query(`DELETE FROM "${schema}".ai_operational_costs`);
    jest.restoreAllMocks();
  });

  async function call(
    context: Partial<AiUsageContext> & Pick<AiUsageContext, 'feature'>,
    ...statuses: number[]
  ) {
    const responses = statuses.length ? statuses : [200];
    for (const status of responses)
      jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            usage: { prompt_tokens: 1000, completion_tokens: 500 },
          }),
          { status },
        ),
      );
    await new AiUsageRecorder(ledger, fakeAiSpend() as never).track(
      {
        tenantId: tenantA,
        workspaceId: workspaceA,
        agencyClientId: null,
        companyContextId: null,
        logicalId: randomUUID(),
        ...context,
      },
      'gpt-5.6-terra',
      async (send) => {
        for (let i = 0; i < responses.length; i++)
          await send('https://api.openai.com/v1/chat/completions', {});
      },
    );
  }

  const legacy = (
    patch: Partial<AiCostEntryInput> &
      Pick<AiCostEntryInput, 'sourceDomain' | 'sourceType'>,
  ): AiCostEntryInput => ({
    tenantId: tenantA,
    workspaceId: workspaceA,
    agencyClientId: null,
    companyContextId: null,
    sourceId: randomUUID(),
    logicalType: 'legacy',
    logicalId: randomUUID(),
    operationKind: 'legacy',
    provider: 'vidu',
    model: null,
    outcome: 'succeeded',
    usage: { unit: null, quantity: null, metrics: null },
    unitPrice: null,
    pricingVersion: null,
    cost: {
      status: 'known',
      amount: '0.100000',
      currency: 'USD',
      source: 'provider_reported',
    },
    occurredAt: new Date('2026-10-07T12:00:00.000Z'),
    correlation: { contentItemId: null, projectId: null, taskId: null },
    metadata: {},
    ...patch,
  });

  it('reports several features by class, with retries under one operation', async () => {
    await call({ feature: 'social.copy', agencyClientId: client }, 500, 200);
    await call({ feature: 'social.copy' });
    await call({ feature: 'leadflow.flow_test' });
    const rows = await ledger.report({ tenantId: tenantA }, {}, [
      'feature',
      'economicClass',
    ]);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          keys: { feature: 'social.copy', economicClass: 'customer' },
          usd: '0.008000',
          nonUsdAttempts: 0,
          attempts: 2,
          operations: 1,
          unknownAttempts: 1,
        },
        {
          keys: { feature: 'social.copy', economicClass: 'agency' },
          usd: '0.008000',
          nonUsdAttempts: 0,
          attempts: 1,
          operations: 1,
          unknownAttempts: 0,
        },
        expect.objectContaining({
          keys: { feature: 'leadflow.flow_test', economicClass: 'platform' },
        }),
      ]),
    );
  });

  it('filters by every axis and never crosses a tenant', async () => {
    await call({ feature: 'social.copy', agencyClientId: client });
    await call({
      feature: 'orion.chat',
      tenantId: tenantB,
      workspaceId: workspaceB,
    });
    const total = async (
      scope: Parameters<AiCostLedgerService['report']>[0],
      filter: Parameters<AiCostLedgerService['report']>[1] = {},
    ) => (await ledger.report(scope, filter, []))[0].attempts;

    expect(await total('platform')).toBe(2);
    expect(await total({ tenantId: tenantA })).toBe(1);
    expect(await total({ tenantId: tenantA, workspaceId: workspaceB })).toBe(0);
    expect(await total({ tenantId: undefined as never })).toBe(0);
    expect(await total({ tenantId: tenantA }, { product: 'orion' })).toBe(0);
    expect(
      await total('platform', {
        product: 'social',
        feature: 'social.copy',
        provider: 'openai',
        model: 'gpt-5.6-terra',
        agencyClientId: client,
        economicClass: 'customer',
        outcome: 'succeeded',
        confidence: 'calculated',
        from: new Date(Date.now() - 60_000),
        to: new Date(Date.now() + 60_000),
      }),
    ).toBe(1);
    expect(await total('platform', { agencyClientId: null })).toBe(1);
    expect(await total('platform', { to: new Date(0) })).toBe(0);
  });

  it('writes each attempt once, and a replay changes nothing', async () => {
    const entry = legacy({
      sourceDomain: 'social.planner',
      sourceType: 'provider_attempt',
    });
    expect(await ledger.record([entry])).toEqual({ inserted: 1, upgraded: 0 });
    expect(await ledger.record([entry])).toEqual({ inserted: 0, upgraded: 0 });
    expect((await ledger.report('platform', {}, []))[0]).toMatchObject({
      attempts: 1,
      usd: '0.100000',
    });
  });

  it('reads rows written before E1, without inventing who they were for', async () => {
    await ledger.record([
      legacy({
        sourceDomain: 'social.creative_studio',
        sourceType: 'video_operation',
      }),
      legacy({
        sourceDomain: 'agency.contracts',
        sourceType: 'template_ai_assist_run',
        cost: { status: 'unknown', reason: 'unpriced' },
      }),
      legacy({
        sourceDomain: 'social.creative_studio',
        sourceType: 'image_generation',
        cost: {
          status: 'known',
          amount: '5.000000',
          currency: 'BRL',
          source: 'reconciled',
        },
      }),
    ]);
    const rows = await ledger.report({ tenantId: tenantA }, {}, [
      'product',
      'feature',
      'economicClass',
      'confidence',
    ]);
    expect(rows.map((row) => row.keys)).toEqual(
      expect.arrayContaining([
        {
          product: 'social',
          feature: 'social.video_generation',
          economicClass: 'undetermined',
          confidence: 'authoritative',
        },
        {
          product: 'agency',
          feature: 'agency.contract_assist',
          economicClass: 'undetermined',
          confidence: 'unknown',
        },
        expect.objectContaining({ feature: 'social.image_generation' }),
      ]),
    );
    // Another currency is listed, never converted into the USD reference.
    expect((await ledger.report('platform', {}, []))[0]).toMatchObject({
      usd: '0.100000',
      nonUsdAttempts: 1,
      unknownAttempts: 1,
      attempts: 3,
    });
  });

  it('splits who consumed, who pays and what could be billed later', async () => {
    const clientUser = randomUUID();
    const staff = randomUUID();
    await db.query(
      `INSERT INTO "${schema}".client_area_memberships VALUES ($1, $2)`,
      [tenantA, clientUser],
    );
    // Inbound message of a client; the client asking; the team; the platform.
    await call({ feature: 'leadflow.agent_decision', agencyClientId: client });
    await call({
      feature: 'leadflow.agent_simulation',
      agencyClientId: client,
      executorUserId: clientUser,
    });
    await call({ feature: 'social.copy', executorUserId: staff });
    await call({
      feature: 'social.plan_grid',
      agencyClientId: client,
      executorUserId: staff,
    });
    await call({ feature: 'leadflow.flow_test', executorUserId: staff });

    const report = await ledger.report({ tenantId: tenantA }, {}, [
      'feature',
      'consumption',
      'fundedBy',
      'billable',
    ]);
    const of = (feature: string) =>
      Object.values(report.find((row) => row.keys.feature === feature)!.keys)
        .slice(1)
        .join(' ');
    expect(of('leadflow.agent_decision')).toBe('agency_for_client agency true');
    expect(of('leadflow.agent_simulation')).toBe('client_direct agency true');
    expect(of('social.copy')).toBe('agency_internal agency false');
    expect(of('social.plan_grid')).toBe('agency_for_client agency true');
    expect(of('leadflow.flow_test')).toBe('platform platform false');
  });
});

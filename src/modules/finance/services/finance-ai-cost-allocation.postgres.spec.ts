import { fakeAiSpend } from '../../ai-costs/testing/ai-usage.fake';
import { randomUUID } from 'node:crypto';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { getAgencyTypeOrmConfig } from '../../../config/typeorm.config';
import { CreateAiOperationalCosts1799000000000 } from '../../../database/migrations/1799000000000-create-ai-operational-costs';
import { describePostgresIntegration } from '../../../testing/postgres-integration';
import {
  AiCostLedgerService,
  type AiCostEntryInput,
} from '../../ai-costs/ai-cost-ledger.service';
import {
  AiUsageRecorder,
  type AiUsageContext,
} from '../../ai-costs/ai-usage-recorder.service';
import { FinanceProfitabilityService } from './finance-profitability.service';

const run = describePostgresIntegration();

/**
 * AI-ECO-E1 — Profitability over the real ledger: the telemetry E1 added is
 * measured but is not the agency's expense, and what Finance showed before E1
 * it still shows. Throwaway schema of the guarded `_test` database; no
 * provider is called.
 */
run('Finance AI cost allocation (real PostgreSQL)', () => {
  const schema = `eco1f_${randomUUID().replace(/-/g, '')}`;
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const client = randomUUID();
  const ctx = { tenantId, workspaceId, userId: randomUUID() };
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

  /** The service with everything but AI cost empty. */
  function profitability(baseCurrency: 'BRL' | 'USD') {
    const repo = (one: unknown = null) => ({
      find: () => Promise.resolve([]),
      findOne: () => Promise.resolve(one),
    });
    const settings = repo({ baseCurrency });
    const rules = repo({
      defaultHourlyCost: '0',
      healthyMarginThreshold: '0.4',
      attentionMarginThreshold: '0.2',
      riskMarginThreshold: '0',
      overheadAllocationMethod: 'revenue_share',
      includeFixedCostsInClientMargin: true,
      includeTeamTimeCosts: true,
    });
    const args = [
      settings,
      rules,
      ...Array.from({ length: 11 }, () => repo()),
      ledger,
      repo(),
      repo(),
    ];
    return new (FinanceProfitabilityService as unknown as new (
      ...deps: unknown[]
    ) => FinanceProfitabilityService)(...args);
  }

  /** One recorder call, one provider answer per status. */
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
        tenantId,
        workspaceId,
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

  /** A row written by a domain itself: the Studio, or anything before E1. */
  const domainRow = (
    patch: Partial<AiCostEntryInput> &
      Pick<AiCostEntryInput, 'sourceDomain' | 'sourceType'>,
  ): AiCostEntryInput => ({
    tenantId,
    workspaceId,
    agencyClientId: client,
    companyContextId: null,
    sourceId: randomUUID(),
    logicalType: 'image_generation',
    logicalId: randomUUID(),
    operationKind: 'legacy',
    provider: 'openai',
    model: null,
    outcome: 'succeeded',
    usage: { unit: null, quantity: null, metrics: null },
    unitPrice: null,
    pricingVersion: null,
    cost: {
      status: 'known',
      amount: '1.000000',
      currency: 'USD',
      source: 'lyra_calculated',
    },
    occurredAt: new Date(),
    correlation: { contentItemId: null, projectId: null, taskId: null },
    metadata: {},
    ...patch,
  });

  const imageAttempt = (generationId: string) =>
    new AiUsageRecorder(ledger, fakeAiSpend() as never).recordUnknownAttempt({
      context: {
        feature: 'social.image_generation',
        tenantId,
        workspaceId,
        agencyClientId: client,
        companyContextId: null,
        logicalId: generationId,
      },
      provider: 'openai',
      model: 'gpt-image-2',
      sourceType: 'image_generation_attempt',
      sourceId: `${generationId}:1`,
      operationKind: 'image_generation',
      occurredAt: new Date(),
    });

  /**
   * The same consumption twice: as the domains recorded it before E1, and the
   * telemetry E1 added, which must change nothing.
   */
  async function seed() {
    const generation = randomUUID();
    await ledger.record([
      domainRow({
        sourceDomain: 'social.creative_studio',
        sourceType: 'image_generation',
        sourceId: generation,
        logicalId: generation,
      }),
    ]);
    // Studio: an attempt of a generation already recorded adds nothing; a
    // generation whose only trace is the attempt stays one unknown operation.
    await imageAttempt(generation);
    await imageAttempt(randomUUID());

    // Orion: one turn, two rounds and a failed retry = one operation.
    const turnId = randomUUID();
    const turn = {
      feature: 'orion.chat' as const,
      agencyClientId: client,
      logicalId: turnId,
      metadata: { turnId },
    };
    await call(turn, 500, 200);
    await call(turn);

    // A turn recorded by the budget before E1 is never counted again.
    const oldTurn = randomUUID();
    await ledger.record([
      domainRow({
        sourceDomain: 'orion',
        sourceType: 'orion_turn',
        sourceId: oldTurn,
        logicalType: 'orion_turn',
        logicalId: oldTurn,
        cost: {
          status: 'known',
          amount: '0.200000',
          currency: 'USD',
          source: 'lyra_calculated',
        },
      }),
    ]);
    await call({
      ...turn,
      logicalId: oldTurn,
      metadata: { turnId: oldTurn },
    });

    // Priced since E1, unknown before it: still no amount in Finance.
    await call({ feature: 'agency.contract_assist' });
    await call({ feature: 'agency.form_email_extraction' });

    // Consumption Finance never showed.
    await call({ feature: 'leadflow.agent_decision', agencyClientId: client });
    await call({ feature: 'leadflow.flow_test' });
    await call({ feature: 'social.copy', agencyClientId: client });
    await call({ feature: 'social.copy' }, 500);
    await call({ feature: 'agency.meeting_summary' });
  }

  // 1.00 image + 0.20 old turn + two billed Orion rounds of 0.008 each.
  const CLIENT_USD = '1.216000';

  it.each(['BRL', 'USD'] as const)(
    'keeps the pre-E1 figures with %s as base currency',
    async (baseCurrency) => {
      await seed();
      const service = profitability(baseCurrency);
      const overview = await service.getOverview(ctx);
      const usd = baseCurrency === 'USD';

      expect(overview.clients.map((item) => item.id)).toEqual([client]);
      const { aiCost, grossProfit } = overview.clients[0];
      expect(aiCost.totals).toEqual([
        expect.objectContaining({ currency: 'USD', amount: CLIENT_USD }),
      ]);
      // image, lone attempt, old turn, new turn.
      expect(aiCost).toEqual(
        expect.objectContaining({ operations: 4, unknownOperations: 1 }),
      );
      expect(aiCost.includedInGrossProfit).toBe(usd ? 1.22 : 0);
      expect(aiCost.excludedFromGrossProfit).toEqual(
        usd ? [] : [{ currency: 'USD', amount: CLIENT_USD }],
      );
      expect(grossProfit).toBe(usd ? -1.22 : 0);
      expect(overview.summary.grossProfit).toBe(usd ? -1.22 : 0);

      // The agency's own operation: contract and form, both without amount.
      expect(overview.summary.aiCost.internal).toEqual(
        expect.objectContaining({
          totals: [],
          operations: 2,
          unknownOperations: 2,
        }),
      );

      const detail = await service.getClientDetail(ctx, client);
      expect(JSON.stringify(detail)).toContain(CLIENT_USD);

      const drilldown = await service.getAiCostDrilldown(ctx, {});
      expect(drilldown.summary.totals).toEqual([
        expect.objectContaining({ currency: 'USD', amount: CLIENT_USD }),
      ]);
      expect(drilldown.items.map((item) => item.sourceType).sort()).toEqual([
        'form_email_ai_extraction',
        'image_generation',
        'image_generation',
        'orion_turn',
        'orion_turn',
        'template_ai_assist_run',
      ]);
    },
  );

  it('keeps every attempt and every cost in the AI cost report', async () => {
    await seed();
    const rows = await ledger.report({ tenantId }, {}, ['feature']);
    const features = rows.map((row) => row.keys.feature);
    expect(features).toEqual(
      expect.arrayContaining([
        'leadflow.agent_decision',
        'leadflow.flow_test',
        'social.copy',
        'agency.meeting_summary',
        'agency.contract_assist',
        'agency.form_email_extraction',
        'orion.chat',
        'social.image_generation',
      ]),
    );
    expect(
      rows.find((row) => row.keys.feature === 'agency.contract_assist')?.usd,
    ).toBe('0.008000');
    const [{ count }] = await db.query<{ count: string }[]>(
      `SELECT count(*) FROM ai_operational_costs`,
    );
    expect(rows.reduce((sum, row) => sum + row.attempts, 0)).toBe(
      Number(count),
    );
  });
});

import { randomUUID } from 'crypto';
import { AgencyDataSource } from '../../../database/agency-typeorm.datasource';
import { PrivacyContributionGrain1806100000000 } from '../../../database/migrations/1806100000000-priv-02-contribution-grain';
import { describePostgresIntegration } from '../../../testing/postgres-integration';
import { BenchmarkService } from './benchmark.service';

const run = describePostgresIntegration();

/**
 * PRIV-02 — the benchmark's disclosure controls against real rows.
 *
 * Every contributor here is a real identity link (the PRIV-02 FK refuses a
 * fact without one) under a tenant that plays the role of its control group,
 * so diversity, concentration, workspace inflation and erasure are proven on
 * the SQL that production runs, inside `lyra_agency_test` only.
 *
 * Window: `closed_calendar_month_v1` at 2026-11-29 → October 2026.
 */
run('Benchmark against PostgreSQL (PRIV-02)', () => {
  const tenants = new Set<string>();
  const originalEnv = { ...process.env };
  const now = new Date('2026-11-29T12:00:00Z');
  const service = () => new BenchmarkService(AgencyDataSource);

  const COHORT = 'v1|bm=agency_services|p=meta|d=whatsapp';
  const SPEND_BRL = `${COHORT}|c=BRL`;
  const SPEND_USD = `${COHORT}|c=USD`;

  /** One company (identity link) of a control group (tenant). */
  const company = async (tenantId: string) => {
    tenants.add(tenantId);
    const pseudonym = randomUUID();
    await AgencyDataSource.query(
      `INSERT INTO leadflow_telemetry_identity_links
         (id, tenant_id, workspace_id, context_type, agency_client_id,
          company_context_id, scope_pseudonym)
       VALUES ($1, $2, $3, 'client', $4, $5, $6)`,
      [
        randomUUID(),
        tenantId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        pseudonym,
      ],
    );
    return pseudonym;
  };

  const contribute = async (input: {
    pseudonym: string;
    dailyValue: number;
    days?: number;
    dimensionKey?: string;
    metricKey?: string;
    /** First day, inside October 2026 by default. */
    startDay?: string;
  }) => {
    const days = input.days ?? 31;
    const start = new Date(`${input.startDay ?? '2026-10-01'}T00:00:00Z`);
    for (let offset = 0; offset < days; offset += 1) {
      const day = new Date(start);
      day.setUTCDate(day.getUTCDate() + offset);
      await AgencyDataSource.query(
        `INSERT INTO leadflow_product_telemetry_daily
           (id, scope_pseudonym, observed_on, metric_key, dimension_key,
            metric_value, sample_size, source_period_from, source_period_to)
         VALUES ($1, $2, $3::date, $4, $5, $6, 1,
                 $3::timestamptz, $3::timestamptz + interval '1 day')`,
        [
          randomUUID(),
          input.pseudonym,
          day.toISOString().slice(0, 10),
          input.metricKey ?? 'paid_impressions',
          input.dimensionKey ?? COHORT,
          String(input.dailyValue),
        ],
      );
    }
  };

  /** `count` companies spread round-robin over `groups` tenants. */
  const population = async (
    count: number,
    groups: number,
    valueOf: (index: number) => number = (index) => (index + 1) * 100,
  ) => {
    const groupIds = Array.from({ length: groups }, () => randomUUID());
    for (let index = 0; index < count; index += 1) {
      const pseudonym = await company(groupIds[index % groups]);
      await contribute({ pseudonym, dailyValue: valueOf(index) });
    }
    return groupIds;
  };

  const benchmark = (
    metricKey:
      | 'paid_impressions'
      | 'paid_spend_minor_units' = 'paid_impressions',
    currency: string | null = null,
    at: Date = now,
  ) =>
    service().getBenchmark({
      metricKey,
      cohort: {
        businessModeKey: 'agency_services',
        provider: 'meta',
        destination: 'whatsapp',
        currency,
      },
      windowKey: 'closed_calendar_month_v1',
      now: at,
    });

  const reset = async () => {
    for (const tenantId of tenants) {
      // FK ON DELETE CASCADE removes the facts with their link.
      await AgencyDataSource.query(
        `DELETE FROM leadflow_telemetry_identity_links WHERE tenant_id = $1`,
        [tenantId],
      );
    }
    tenants.clear();
  };

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
    const runner = AgencyDataSource.createQueryRunner();
    try {
      const migration = new PrivacyContributionGrain1806100000000();
      await migration.up(runner);
      await migration.up(runner); // idempotent
    } finally {
      await runner.release();
    }
  });

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.INTELLIGENCE_BENCHMARK_EXPOSURE_ENABLED = 'true';
  });

  afterEach(async () => {
    process.env = originalEnv;
    await reset();
  });

  afterAll(async () => {
    await reset();
    if (AgencyDataSource.isInitialized) await AgencyDataSource.destroy();
  });

  it('publishes rounded percentiles for 10 companies from 4 organizations', async () => {
    // Window totals: 3100, 6200, …, 31000 (31 days × 100·n).
    await population(10, 4);

    const result = await benchmark();

    expect(result.available).toBe(true);
    expect(result.sampleSize).toBe('10-19');
    // Exact: p25 10075, median 17050, p75 24025 → 2 significant figures.
    expect(result.percentiles).toEqual({
      p25: 10000,
      median: 17000,
      p75: 24000,
    });
  });

  it('suppresses 9 companies without disclosing the count', async () => {
    await population(9, 9);

    const result = await benchmark();

    expect(result).toMatchObject({
      available: false,
      reason: 'insufficient_anonymous_sample',
      sampleSize: 'insufficient',
      percentiles: null,
    });
  });

  it('cannot let one huge company satisfy the floor alone', async () => {
    const pseudonym = await company(randomUUID());
    await contribute({ pseudonym, dailyValue: 1_000_000 });

    const result = await benchmark();

    expect(result.available).toBe(false);
    expect(result.sampleSize).toBe('insufficient');
  });

  it('refuses a cohort formed by two organizations, however many companies', async () => {
    await population(30, 2);

    const result = await benchmark();

    expect(result.reason).toBe('insufficient_group_diversity');
    expect(result.percentiles).toBeNull();
  });

  /**
   * Workspace / company inflation: one tenant registering companies in many
   * workspaces is still ONE control group.
   */
  it('counts many workspaces of one tenant as one organization', async () => {
    const inflating = randomUUID();
    for (let index = 0; index < 12; index += 1) {
      const pseudonym = await company(inflating);
      await contribute({ pseudonym, dailyValue: 100 + index });
    }
    for (const tenantId of [randomUUID(), randomUUID()]) {
      const pseudonym = await company(tenantId);
      await contribute({ pseudonym, dailyValue: 500 });
    }

    const result = await benchmark();

    // 14 companies, 3 organizations, but one holds 12/14 > 50%.
    expect(result.reason).toBe('group_concentration');
    expect(result.percentiles).toBeNull();
  });

  it('publishes when no organization holds more than half', async () => {
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    for (const [tenantId, members] of [
      [a, 6],
      [b, 3],
      [c, 3],
    ] as const) {
      for (let index = 0; index < members; index += 1) {
        await contribute({
          pseudonym: await company(tenantId),
          dailyValue: 200,
        });
      }
    }

    expect((await benchmark()).available).toBe(true);
  });

  it('excludes a company below the coverage floor (and does not count it)', async () => {
    await population(9, 4);
    const thin = await company(randomUUID());
    await contribute({ pseudonym: thin, dailyValue: 100, days: 6 });

    const result = await benchmark();

    expect(result.reason).toBe('insufficient_anonymous_sample');
  });

  it('keeps currencies in separate cohorts', async () => {
    const groups = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (let index = 0; index < 10; index += 1) {
      await contribute({
        pseudonym: await company(groups[index % 4]),
        dailyValue: 664,
        metricKey: 'paid_spend_minor_units',
        dimensionKey: index < 5 ? SPEND_BRL : SPEND_USD,
      });
    }

    expect((await benchmark('paid_spend_minor_units', 'BRL')).available).toBe(
      false,
    );
    expect((await benchmark('paid_spend_minor_units', 'USD')).available).toBe(
      false,
    );
  });

  it('ignores facts outside the closed month', async () => {
    const groups = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (let index = 0; index < 10; index += 1) {
      await contribute({
        pseudonym: await company(groups[index % 4]),
        dailyValue: 100,
        startDay: '2026-11-01',
        days: 20,
      });
    }

    expect((await benchmark()).available).toBe(false);
  });

  it('gives the same answer on every day of the publication month', async () => {
    await population(12, 4);

    const answers = await Promise.all(
      ['2026-11-08', '2026-11-17', '2026-11-30', '2026-12-06'].map((day) =>
        benchmark('paid_impressions', null, new Date(`${day}T10:00:00Z`)),
      ),
    );

    for (const answer of answers) expect(answer).toEqual(answers[0]);
  });

  it('stops counting a company the moment its identity link is erased', async () => {
    const groups = await population(10, 4);
    expect((await benchmark()).available).toBe(true);

    // Erasure deletes the link; the FK cascades the facts away.
    const [link] = await AgencyDataSource.query<
      Array<{ scope_pseudonym: string }>
    >(
      `SELECT scope_pseudonym FROM leadflow_telemetry_identity_links
        WHERE tenant_id = $1 LIMIT 1`,
      [groups[0]],
    );
    await AgencyDataSource.query(
      `DELETE FROM leadflow_telemetry_identity_links WHERE scope_pseudonym = $1`,
      [link.scope_pseudonym],
    );
    const [{ remaining }] = await AgencyDataSource.query<
      Array<{ remaining: string }>
    >(
      `SELECT COUNT(*)::text AS remaining FROM leadflow_product_telemetry_daily
        WHERE scope_pseudonym = $1`,
      [link.scope_pseudonym],
    );

    expect(remaining).toBe('0');
    expect((await benchmark()).available).toBe(false);
  });

  it('refuses a fact without an identity link (no orphan can be counted)', async () => {
    await expect(
      contribute({ pseudonym: randomUUID(), dailyValue: 1, days: 1 }),
    ).rejects.toThrow(/FK_lf_product_telemetry_daily_identity|foreign key/i);
  });

  it('publishes nothing when exposure is off', async () => {
    await population(12, 4);
    delete process.env.INTELLIGENCE_BENCHMARK_EXPOSURE_ENABLED;

    const result = await benchmark();

    expect(result).toMatchObject({ available: false, reason: 'gate_disabled' });
  });

  it('sums large values without precision loss before rounding', async () => {
    await population(10, 4, () => 3_000_000_000);

    const result = await benchmark();

    expect(result.percentiles).toEqual({
      p25: 93_000_000_000,
      median: 93_000_000_000,
      p75: 93_000_000_000,
    });
  });
});

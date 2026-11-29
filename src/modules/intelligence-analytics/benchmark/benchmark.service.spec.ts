import type { DataSource } from 'typeorm';
import {
  BENCHMARK_DISCLOSURE_POLICY,
  type BenchmarkCohort,
} from '../../../common/intelligence';
import { BenchmarkService } from './benchmark.service';

/**
 * PRIV-02 — the benchmark's disclosure controls.
 *
 * Every refusal is tested for the same two properties: no percentiles, and no
 * hint about the members below the floor (sample size `insufficient`).
 */
describe('BenchmarkService (PRIV-02 disclosure policy)', () => {
  const originalEnv = { ...process.env };

  const cohort = (
    overrides: Partial<BenchmarkCohort> = {},
  ): BenchmarkCohort => ({
    businessModeKey: 'agency_services',
    provider: 'meta',
    destination: 'whatsapp',
    currency: null,
    ...overrides,
  });

  type Distribution = {
    values: Array<{ value: string; coveredDays: number }>;
    control_groups: number;
    largest_group: number;
  };

  /** `count` companies spread round-robin over `groups` control groups. */
  const distribution = (
    count: number,
    groups = 4,
    valueOf: (index: number) => number = (index) => 1000 + index * 10,
    coveredDays = 31,
  ): Distribution => {
    const sizes = Array.from(
      { length: groups },
      (_, group) =>
        Math.floor(count / groups) + (group < count % groups ? 1 : 0),
    ).filter((size) => size > 0);
    return {
      values: Array.from({ length: count }, (_, index) => ({
        value: String(valueOf(index)),
        coveredDays,
      })),
      control_groups: sizes.length,
      largest_group: Math.max(0, ...sizes),
    };
  };

  const fixture = (rows: Distribution = distribution(0)) => {
    const query = jest.fn().mockResolvedValue([rows]);
    return {
      query,
      service: new BenchmarkService({ query } as unknown as DataSource),
    };
  };

  const now = new Date('2026-11-29T12:00:00Z');
  const ask = (
    service: BenchmarkService,
    overrides: Partial<Parameters<BenchmarkService['getBenchmark']>[0]> = {},
  ) =>
    service.getBenchmark({
      metricKey: 'paid_impressions',
      cohort: cohort(),
      windowKey: 'closed_calendar_month_v1',
      now,
      ...overrides,
    });

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.INTELLIGENCE_BENCHMARK_EXPOSURE_ENABLED = 'true';
    delete process.env.LEADFLOW_PRODUCT_TELEMETRY_ENABLED;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('gates', () => {
    it('refuses without querying when exposure is off', async () => {
      delete process.env.INTELLIGENCE_BENCHMARK_EXPOSURE_ENABLED;
      const { service, query } = fixture(distribution(40));

      const result = await ask(service);

      expect(result).toMatchObject({
        available: false,
        reason: 'gate_disabled',
        percentiles: null,
        sampleSize: 'insufficient',
      });
      expect(query).not.toHaveBeenCalled();
    });

    it('does not expose because collection is on (independent gates)', async () => {
      delete process.env.INTELLIGENCE_BENCHMARK_EXPOSURE_ENABLED;
      process.env.LEADFLOW_PRODUCT_TELEMETRY_ENABLED = 'true';
      const { service, query } = fixture(distribution(40));

      const result = await ask(service);

      expect(result.reason).toBe('gate_disabled');
      expect(query).not.toHaveBeenCalled();
    });

    it('exposes closed periods with collection off', async () => {
      const { service } = fixture(distribution(12));

      const result = await ask(service);

      expect(result.available).toBe(true);
    });
  });

  describe('sample size', () => {
    it('suppresses below ten companies, with no count disclosed', async () => {
      const { service } = fixture(distribution(9, 9));

      const result = await ask(service);

      expect(result).toMatchObject({
        available: false,
        reason: 'insufficient_anonymous_sample',
        sampleSize: 'insufficient',
        percentiles: null,
      });
      expect(result.quality.sampleSize).toBe('insufficient');
      expect(result.quality.meanCoverage).toBe(0);
      expect(JSON.stringify(result)).not.toMatch(/"sampleSize":\s*9/);
    });

    it('publishes at ten companies from enough groups', async () => {
      const { service } = fixture(distribution(10, 4));

      const result = await ask(service);

      expect(result.available).toBe(true);
      expect(result.sampleSize).toBe('10-19');
    });

    it.each([
      [19, '10-19'],
      [20, '20-49'],
      [49, '20-49'],
      [50, '50-99'],
      [120, '100+'],
    ])('publishes %i companies as the band %s', async (count, band) => {
      const { service } = fixture(distribution(count, 10));

      expect((await ask(service)).sampleSize).toBe(band);
    });

    it('hides the membership change of one company (same band)', async () => {
      const before = await ask(fixture(distribution(14, 5)).service);
      const after = await ask(fixture(distribution(13, 5)).service);

      expect(before.sampleSize).toBe(after.sampleSize);
    });

    it('is not configurable below the policy floor', async () => {
      process.env.LEADFLOW_PRODUCT_TELEMETRY_K_ANONYMITY = '5';
      const { service } = fixture(distribution(7, 7));

      expect((await ask(service)).available).toBe(false);
      expect(BENCHMARK_DISCLOSURE_POLICY.minContributors).toBe(10);
    });
  });

  describe('group diversity and concentration', () => {
    it('refuses a cohort formed by fewer than three organizations', async () => {
      // 30 companies, but all from two agencies.
      const { service } = fixture(distribution(30, 2));

      const result = await ask(service);

      expect(result).toMatchObject({
        available: false,
        reason: 'insufficient_group_diversity',
        percentiles: null,
        sampleSize: 'insufficient',
      });
    });

    it('refuses when one organization holds more than half of the companies', async () => {
      const { service } = fixture({
        ...distribution(12, 3),
        control_groups: 3,
        largest_group: 7,
      });

      const result = await ask(service);

      expect(result).toMatchObject({
        available: false,
        reason: 'group_concentration',
        percentiles: null,
      });
    });

    it('publishes at exactly half', async () => {
      const { service } = fixture({
        ...distribution(12, 3),
        control_groups: 3,
        largest_group: 6,
      });

      expect((await ask(service)).available).toBe(true);
    });

    /**
     * One tenant splitting itself into many workspaces/companies is still one
     * control group: the SQL groups by the identity link's tenant.
     */
    it('counts control groups by tenant inside SQL', async () => {
      const { service, query } = fixture(distribution(12));

      await ask(service);

      const [sql] = query.mock.calls[0] as [string];
      expect(sql).toMatch(/link\.tenant_id\s+AS control_group/);
      expect(sql).toMatch(/GROUP BY fact\.scope_pseudonym, link\.tenant_id/);
      expect(sql).toMatch(/COUNT\(\*\) FROM per_group/);
      expect(sql).toMatch(/MAX\(members\) FROM per_group/);
    });
  });

  describe('published values', () => {
    it('rounds percentiles to two significant figures', async () => {
      const { service } = fixture(
        distribution(10, 4, (index) => 123_456 + index * 1_111),
      );

      const result = await ask(service);

      for (const value of Object.values(result.percentiles!)) {
        expect(Number(value.toPrecision(2))).toBe(value);
      }
    });

    it('never publishes a member value exactly, nor min, max, mean or sum', async () => {
      const values = [101, 207, 333, 419, 523, 611, 787, 853, 977, 1049];
      const { service } = fixture({
        values: values.map((value) => ({
          value: String(value),
          coveredDays: 31,
        })),
        control_groups: 4,
        largest_group: 3,
      });

      const result = await ask(service);
      const published = Object.values(result.percentiles!);

      for (const value of published) expect(values).not.toContain(value);
      expect(Object.keys(result.percentiles!).sort()).toEqual([
        'median',
        'p25',
        'p75',
      ]);
      expect(JSON.stringify(result)).not.toMatch(/"(min|max|mean|sum)"/);
    });

    it('does not move the published median when one extreme member changes', async () => {
      const base = (top: number) =>
        fixture(
          distribution(12, 4, (index) =>
            index === 11 ? top : 1000 + index * 10,
          ),
        ).service;

      const low = await ask(base(2_000));
      const high = await ask(base(9_000_000));

      expect(low.percentiles).toEqual(high.percentiles);
    });
  });

  describe('cohort', () => {
    it('refuses a tenant-custom business mode before any query', async () => {
      const { service, query } = fixture(distribution(40));

      const result = await ask(service, {
        cohort: cohort({ businessModeKey: 'minha_clinica' }),
      });

      expect(result.reason).toBe('ineligible_cohort');
      expect(query).not.toHaveBeenCalled();
    });

    it('requires a currency for spend', async () => {
      const { service } = fixture(distribution(40));

      const result = await ask(service, {
        metricKey: 'paid_spend_minor_units',
      });

      expect(result.reason).toBe('currency_required');
    });

    it('refuses a count split by currency (rarer cohort, no contribution)', async () => {
      const { service, query } = fixture(distribution(40));

      const result = await ask(service, {
        cohort: cohort({ currency: 'BRL' }),
      });

      expect(result.reason).toBe('ineligible_cohort');
      expect(query).not.toHaveBeenCalled();
    });

    it('queries the fully specified cohort key only', async () => {
      const { service, query } = fixture(distribution(12));

      await ask(service, {
        metricKey: 'paid_spend_minor_units',
        cohort: cohort({ currency: 'BRL' }),
      });

      const [, params] = query.mock.calls[0] as [string, unknown[]];
      expect(params[1]).toBe('v1|bm=agency_services|p=meta|d=whatsapp|c=BRL');
    });
  });

  describe('window and coverage', () => {
    it('queries the closed month and applies the coverage floor', async () => {
      const { service, query } = fixture(distribution(12));

      const result = await ask(service);

      const [, params] = query.mock.calls[0] as [string, unknown[]];
      expect(params.slice(2)).toEqual([
        '2026-10-01',
        '2026-10-31',
        BENCHMARK_DISCLOSURE_POLICY.minCoverageDays,
      ]);
      expect(result.provenance.window).toMatchObject({
        key: 'closed_calendar_month_v1',
        since: '2026-10-01',
        until: '2026-10-31',
      });
    });

    it('gives the same answer every day of the month (no day-over-day differencing)', async () => {
      const rows = distribution(15);
      const answers = await Promise.all(
        [8, 15, 22, 28].map((day) =>
          ask(fixture(rows).service, {
            now: new Date(Date.UTC(2026, 10, day)),
          }),
        ),
      );

      for (const answer of answers) expect(answer).toEqual(answers[0]);
    });
  });

  describe('privacy of the read path', () => {
    it('selects no identifier and reads no operational table', async () => {
      const { service, query } = fixture(distribution(12));

      await ask(service);

      const [sql] = query.mock.calls[0] as [string];
      const finalSelect = sql.slice(sql.lastIndexOf('SELECT\n'));
      expect(finalSelect).not.toMatch(
        /scope_pseudonym|tenant_id|control_group,/,
      );
      for (const table of [
        'social_ad_metrics_daily',
        'leadflow_automation_runs',
        'inbox_',
        'contacts',
        'leadflow_telemetry_consents',
      ]) {
        expect(sql).not.toContain(table);
      }
    });

    it('requires the identity link to exist (erased companies never count)', async () => {
      const { service, query } = fixture(distribution(12));

      await ask(service);

      const [sql] = query.mock.calls[0] as [string];
      expect(sql).toMatch(
        /INNER JOIN leadflow_telemetry_identity_links link\s+ON link\.scope_pseudonym = fact\.scope_pseudonym/,
      );
    });

    it('declares the disclosure policy in provenance, also when unavailable', async () => {
      const available = await ask(fixture(distribution(12)).service);
      const unavailable = await ask(fixture(distribution(3, 3)).service);

      for (const result of [available, unavailable]) {
        expect(result.provenance).toMatchObject({
          disclosurePolicyVersion: 'priv02.disclosure.v1',
          aggregationVersion: 'priv02.aggregation.v2',
          contributionSource: 'leadflow_product_telemetry_daily',
        });
      }
    });

    it('never presents itself as a confidence interval', async () => {
      const result = await ask(fixture(distribution(12)).service);

      expect(result.quality.notes).toContain(
        'Operational quality indicator, not a statistical confidence interval.',
      );
      expect(JSON.stringify(result)).not.toMatch(
        /confidence_interval|p_value/i,
      );
    });
  });
});

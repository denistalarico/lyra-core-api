import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import {
  BENCHMARK_AGGREGATION_VERSION,
  BENCHMARK_COHORT_VERSION,
  BENCHMARK_DISCLOSURE_POLICY,
  BENCHMARK_METRICS_BY_KEY,
  benchmarkSampleSizeBand,
  computePercentiles,
  isBenchmarkEligibleBusinessMode,
  resolveBenchmarkWindow,
  roundBenchmarkValue,
  serializeBenchmarkCohortKey,
  type BenchmarkCohort,
  type BenchmarkDataQuality,
  type BenchmarkMetricKey,
  type BenchmarkPercentiles,
  type BenchmarkQuality,
  type BenchmarkResult,
  type BenchmarkWindowKey,
} from '../../../common/intelligence';
import { BENCHMARK_SYSTEM_BUSINESS_MODES } from '../../leadflow-analytics/intelligence/benchmark-business-mode-vocabulary';

/**
 * Reads a cross-company benchmark out of pseudonymous contributions.
 *
 * ## What it reads
 *
 * `leadflow_product_telemetry_daily` (facts, keyed only by a random
 * `scope_pseudonym`) joined, INSIDE SQL, to `leadflow_telemetry_identity_links`
 * for two reasons only: (1) a fact counts only while its company's identity
 * link exists — an erased or expired company can never be counted, even if a
 * stray fact survived; (2) to count distinct independent control groups (the
 * operating tenant) and the size of the largest one. No identifier, pseudonym
 * or per-company value ever leaves the query except the per-company window
 * sums, which stay in this process and are reduced to rounded percentiles.
 *
 * Consent is enforced at write time (`collectSnapshot`), not re-checked here:
 * contributions made before a revocation may remain for the retention period
 * (PRIV-D07), and erasure deletes them.
 *
 * ## Disclosure controls (PRIV-02, `BENCHMARK_DISCLOSURE_POLICY`)
 *
 * - one value per company: facts are summed per pseudonym before any
 *   cross-company statistic (a company with 40 campaigns weighs as one);
 * - closed calendar month, published after a settlement delay — no rolling
 *   window to difference day over day;
 * - ≥ 10 companies AND ≥ 3 independent control groups AND no group above 50%
 *   of the companies — so one agency's portfolio (or a tenant splitting itself
 *   into workspaces/companies) can neither form nor dominate a cohort;
 * - only p25/median/p75, interpolated and rounded to 2 significant figures —
 *   never min, max, mean, sum or a single member's exact value;
 * - sample size published as a band, `insufficient` below the floor;
 * - a fully specified cohort only: there are no marginals or totals, so
 *   overlapping filters cannot be subtracted from each other.
 *
 * These are disclosure controls, not an anonymization guarantee; residual
 * risks are in docs/legal/privacy-data-protection.md §5.
 *
 * ## Gates
 *
 * Exposure has its own gate (`INTELLIGENCE_BENCHMARK_EXPOSURE_ENABLED`),
 * independent of the collection gate: stopping collection does not have to
 * hide closed periods, and enabling collection never exposes anything.
 */
@Injectable()
export class BenchmarkService {
  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
  ) {}

  async getBenchmark(input: {
    metricKey: BenchmarkMetricKey;
    cohort: BenchmarkCohort;
    windowKey: BenchmarkWindowKey;
    now?: Date;
  }): Promise<BenchmarkResult> {
    const descriptor = BENCHMARK_METRICS_BY_KEY.get(input.metricKey);
    const window = resolveBenchmarkWindow(
      input.windowKey,
      input.now ?? new Date(),
    );

    if (!descriptor) {
      return this.unavailable({
        ...input,
        window,
        reason: 'unsupported_metric',
        limitations: [`Unknown metric key: ${input.metricKey}.`],
      });
    }

    if (
      !isBenchmarkEligibleBusinessMode(
        input.cohort.businessModeKey,
        BENCHMARK_SYSTEM_BUSINESS_MODES,
      )
    ) {
      return this.unavailable({
        ...input,
        window,
        descriptor,
        reason: 'ineligible_cohort',
        businessModeEligible: false,
        limitations: [
          'Only system-defined business modes participate in cross-company cohorts. ' +
            'A tenant-custom mode is never mapped onto an official one.',
        ],
      });
    }

    if (descriptor.requiresCurrency && !input.cohort.currency) {
      return this.unavailable({
        ...input,
        window,
        descriptor,
        reason: 'currency_required',
        currencyCompatible: false,
        limitations: [
          'Monetary benchmarks are split by currency and no FX is applied.',
        ],
      });
    }
    // A count split by currency is an unnecessary extra axis (rarer cohorts);
    // contributions never carry it, so such a cohort is refused, not empty.
    if (!descriptor.requiresCurrency && input.cohort.currency) {
      return this.unavailable({
        ...input,
        window,
        descriptor,
        reason: 'ineligible_cohort',
        limitations: ['Count metrics are not split by currency.'],
      });
    }

    if (!this.isExposureEnabled()) {
      return this.unavailable({
        ...input,
        window,
        descriptor,
        reason: 'gate_disabled',
        limitations: [
          'Benchmark exposure is disabled for this deployment. No distribution is produced.',
        ],
      });
    }

    const dimensionKey = serializeBenchmarkCohortKey(
      input.cohort,
      BENCHMARK_SYSTEM_BUSINESS_MODES,
    );
    const distribution = await this.contributorDistribution({
      metricKey: input.metricKey,
      dimensionKey,
      since: window.since,
      until: window.until,
    });
    const contributors = distribution.values;
    const policy = BENCHMARK_DISCLOSURE_POLICY;

    if (contributors.length < policy.minContributors) {
      return this.unavailable({
        ...input,
        window,
        descriptor,
        reason: 'insufficient_anonymous_sample',
        limitations: [
          `A benchmark requires at least ${policy.minContributors} contributing companies.`,
        ],
      });
    }
    if (distribution.controlGroups < policy.minControlGroups) {
      return this.unavailable({
        ...input,
        window,
        descriptor,
        reason: 'insufficient_group_diversity',
        limitations: [
          `A benchmark requires companies from at least ${policy.minControlGroups} independent organizations.`,
        ],
      });
    }
    if (
      distribution.largestGroup >
      contributors.length * policy.maxControlGroupShare
    ) {
      return this.unavailable({
        ...input,
        window,
        descriptor,
        reason: 'group_concentration',
        limitations: [
          'One organization holds too large a share of this cohort to publish it.',
        ],
      });
    }

    return {
      metricKey: input.metricKey,
      cohort: input.cohort,
      unit: descriptor.unit,
      available: true,
      sampleSize: benchmarkSampleSizeBand(contributors.length),
      percentiles: this.publishedPercentiles(
        contributors.map((entry) => entry.value),
      ),
      quality: this.quality(contributors, window.days),
      provenance: this.provenance(input.metricKey, window, descriptor),
      dataQuality: {
        gateEnabled: true,
        consentRequired: true,
        sufficientSample: true,
        businessModeEligible: true,
        currencyCompatible: true,
        coverageEligible: true,
        limitations: [
          'Percentiles are rounded to 2 significant figures.',
          ...(descriptor.limitation ? [descriptor.limitation] : []),
        ],
      },
    };
  }

  /** Interpolated percentiles, rounded: never one member's exact value. */
  private publishedPercentiles(
    values: readonly number[],
  ): BenchmarkPercentiles {
    const exact = computePercentiles(values);
    return {
      p25: roundBenchmarkValue(exact.p25),
      median: roundBenchmarkValue(exact.median),
      p75: roundBenchmarkValue(exact.p75),
    };
  }

  /**
   * One aggregated value per company, plus control-group diversity — in SQL.
   *
   * The inner aggregation is by pseudonym (one company = one value). The
   * identity link is joined only to require that the company still exists as
   * a contributor and to count its control group (tenant); neither the tenant
   * nor the pseudonym is selected out.
   */
  private async contributorDistribution(input: {
    metricKey: string;
    dimensionKey: string;
    since: string;
    until: string;
  }): Promise<{
    values: ContributorValue[];
    controlGroups: number;
    largestGroup: number;
  }> {
    const [row] = await this.dataSource.query<DistributionRow[]>(
      `
        /* intelligence-benchmark:contributor-distribution */
        WITH per_company AS (
          SELECT
            link.tenant_id               AS control_group,
            SUM(fact.metric_value)       AS value,
            COUNT(*)                     AS covered_days
          FROM leadflow_product_telemetry_daily fact
          INNER JOIN leadflow_telemetry_identity_links link
            ON link.scope_pseudonym = fact.scope_pseudonym
          WHERE fact.metric_key = $1
            AND fact.dimension_key = $2
            AND fact.observed_on >= $3::date
            AND fact.observed_on <= $4::date
          GROUP BY fact.scope_pseudonym, link.tenant_id
          HAVING COUNT(*) >= $5
        ),
        per_group AS (
          SELECT control_group, COUNT(*) AS members
          FROM per_company
          GROUP BY control_group
        )
        SELECT
          COALESCE(
            (SELECT json_agg(json_build_object(
                      'value', per_company.value::text,
                      'coveredDays', per_company.covered_days)
                    ORDER BY per_company.value)
               FROM per_company),
            '[]'::json
          )                                                 AS values,
          (SELECT COUNT(*) FROM per_group)::int              AS control_groups,
          COALESCE((SELECT MAX(members) FROM per_group), 0)::int AS largest_group
      `,
      [
        input.metricKey,
        input.dimensionKey,
        input.since,
        input.until,
        BENCHMARK_DISCLOSURE_POLICY.minCoverageDays,
      ],
    );

    const values = (row?.values ?? []).map((entry) => ({
      value: Number(entry.value),
      coveredDays: Number(entry.coveredDays),
    }));
    return {
      values,
      controlGroups: Number(row?.control_groups ?? 0),
      largestGroup: Number(row?.largest_group ?? 0),
    };
  }

  /**
   * Operational quality, with no statistical claim attached (no confidence
   * interval: contributors are whoever opted in, not a random sample).
   */
  private quality(
    contributors: readonly ContributorValue[],
    windowDays: number,
  ): BenchmarkQuality {
    const count = contributors.length;
    const meanCoverage = count
      ? contributors.reduce((sum, entry) => sum + entry.coveredDays, 0) /
        (count * windowDays)
      : 0;
    const sufficient = count >= BENCHMARK_DISCLOSURE_POLICY.minContributors;

    const notes: string[] = [];
    let tier: BenchmarkQuality['tier'] = 'low';
    if (count >= 50 && meanCoverage >= 0.8) tier = 'good';
    else if (count >= 20 && meanCoverage >= 0.5) tier = 'moderate';
    if (sufficient && count < 20) {
      notes.push(
        'Few contributing companies; percentiles move substantially with each addition.',
      );
    }
    if (sufficient && meanCoverage < 0.5) {
      notes.push(
        'Contributors covered under half the window on average; totals understate a full period.',
      );
    }
    notes.push(
      'Operational quality indicator, not a statistical confidence interval.',
    );

    return {
      tier,
      sampleSize: benchmarkSampleSizeBand(count),
      // Below the floor nothing about the members is described.
      meanCoverage: sufficient ? Math.round(meanCoverage * 10) / 10 : 0,
      notes,
    };
  }

  private provenance(
    metricKey: BenchmarkMetricKey,
    window: BenchmarkResult['provenance']['window'],
    descriptor?: { source: string; definitionVersion: string },
  ): BenchmarkResult['provenance'] {
    return {
      metricKey,
      metricSource: descriptor?.source ?? 'unknown',
      definitionVersion: descriptor?.definitionVersion ?? 'unknown',
      aggregationVersion: BENCHMARK_AGGREGATION_VERSION,
      contributionSource: 'leadflow_product_telemetry_daily',
      cohortEncodingVersion: BENCHMARK_COHORT_VERSION,
      disclosurePolicyVersion: BENCHMARK_DISCLOSURE_POLICY.version,
      window,
      businessModeTemporalSemantics: 'prospective_contribution_snapshot',
    };
  }

  private unavailable(input: {
    metricKey: BenchmarkMetricKey;
    cohort: BenchmarkCohort;
    window: BenchmarkResult['provenance']['window'];
    reason: NonNullable<BenchmarkResult['reason']>;
    descriptor?: {
      unit: BenchmarkResult['unit'];
      source: string;
      definitionVersion: string;
      limitation?: string;
    };
    businessModeEligible?: boolean;
    currencyCompatible?: boolean;
    limitations: readonly string[];
  }): BenchmarkResult {
    const dataQuality: BenchmarkDataQuality = {
      gateEnabled: this.isExposureEnabled(),
      consentRequired: true,
      sufficientSample: false,
      businessModeEligible: input.businessModeEligible ?? true,
      currencyCompatible: input.currencyCompatible ?? true,
      // PRIV-02: no hint about how many members exist below the floor.
      coverageEligible: false,
      limitations: [
        ...input.limitations,
        ...(input.descriptor?.limitation ? [input.descriptor.limitation] : []),
      ],
    };

    return {
      metricKey: input.metricKey,
      cohort: input.cohort,
      unit: input.descriptor?.unit ?? 'count',
      available: false,
      reason: input.reason,
      sampleSize: 'insufficient',
      percentiles: null,
      quality: {
        tier: 'low',
        sampleSize: 'insufficient',
        meanCoverage: 0,
        notes: [
          'Operational quality indicator, not a statistical confidence interval.',
        ],
      },
      provenance: this.provenance(
        input.metricKey,
        input.window,
        input.descriptor,
      ),
      dataQuality,
    };
  }

  /** PRIV-02 — exposure gate, distinct from the collection gate. Off by default. */
  private isExposureEnabled(): boolean {
    return process.env.INTELLIGENCE_BENCHMARK_EXPOSURE_ENABLED === 'true';
  }
}

type ContributorValue = { value: number; coveredDays: number };
type DistributionRow = {
  values: Array<{ value: string; coveredDays: number | string }> | null;
  control_groups: number | string;
  largest_group: number | string;
};

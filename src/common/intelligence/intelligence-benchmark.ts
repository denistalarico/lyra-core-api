import type { BenchmarkCohort } from './intelligence-benchmark-cohort';

/**
 * The shared benchmark contract: what may be asked, and what comes back.
 *
 * Types and pure functions, like the rest of this folder. The privacy rules it
 * encodes are not enforced *here* — the projector and the endpoint enforce them
 * — but the shapes are chosen so that a violation is hard to express. There is
 * no `tenantId` field to filter on, no `excludeTenant`, no free `from`/`until`,
 * and no place to put a contributor identifier. §17 is largely implemented by
 * what this file omits.
 */

/**
 * The metrics a benchmark can be asked for.
 *
 * Phase A only: Social paid media aggregates with a stable, versioned
 * definition. Every key is prefixed `paid_` and monetary keys carry their unit
 * in the name, because these strings are stored in `metric_key` and read back
 * months later — a bare `spend` in a row would not say whether it was reais or
 * centavos, and by the time anyone asked, the contributor's currency context
 * would be a join away.
 *
 * ## Why `paid_provider_leads` is included
 *
 * The decisions admit it "SOMENTE se a auditoria confirmar definição/
 * versionamento suficientemente estáveis". It qualifies, narrowly:
 * `social_ad_metrics_daily.leads` is the output of S2.4's action-family
 * de-duplication, whose rule is documented, versioned and covered by specs — one
 * lead reported under seven Meta action-type names counts once. That is a
 * defensible cross-tenant definition.
 *
 * What it is *not* is a count of conversations. The five
 * `onsite_conversion.messaging_*` action types are deliberately excluded from
 * this column (`UNCOUNTED_MESSAGING_ACTION_TYPES`), so a messaging-objective
 * advertiser contributes `0` here while genuinely receiving conversations. Two
 * consequences, both stated in `limitation` below and both load-bearing: a
 * cohort mixing messaging and lead-form advertisers benchmarks a mix of real
 * zeros and real leads, and `unit: 'count'` must never be read as "leads the
 * business received".
 *
 * ## Why reach is absent
 *
 * `reach` is non-additive — Meta de-duplicates people within a day, so two days
 * of reach share an unknown number of the same people. A contributor's window
 * value would have to be a sum, and that sum is not a measurement of anything.
 * §16 excludes it and there is no correct way to include it without a
 * period-level reach this platform never requested.
 */
export type BenchmarkMetricKey =
  | 'paid_spend_minor_units'
  | 'paid_impressions'
  | 'paid_clicks'
  | 'paid_link_clicks'
  | 'paid_provider_leads';

export type BenchmarkMetricDescriptor = {
  key: BenchmarkMetricKey;
  /** Which column of `social_ad_metrics_daily` the contribution sums. */
  source: string;
  unit: 'count' | 'currency_minor_units';
  /** Whether the cohort must be split by currency for this metric. */
  requiresCurrency: boolean;
  /** Version of the metric's *definition*, surfaced in provenance. */
  definitionVersion: string;
  limitation?: string;
};

export const BENCHMARK_METRICS: readonly BenchmarkMetricDescriptor[] = [
  {
    key: 'paid_spend_minor_units',
    source: 'social_ad_metrics_daily.spend',
    unit: 'currency_minor_units',
    requiresCurrency: true,
    definitionVersion: 'i6.paid_spend.v1',
    limitation:
      'Integer minor units of the cohort currency, never a major-unit amount. ' +
      'No FX is applied: cohorts in different currencies are different cohorts.',
  },
  {
    key: 'paid_impressions',
    source: 'social_ad_metrics_daily.impressions',
    unit: 'count',
    requiresCurrency: false,
    definitionVersion: 'i6.paid_impressions.v1',
  },
  {
    key: 'paid_clicks',
    source: 'social_ad_metrics_daily.clicks',
    unit: 'count',
    requiresCurrency: false,
    definitionVersion: 'i6.paid_clicks.v1',
    limitation: 'All clicks, matching Meta’s own definition — not link clicks.',
  },
  {
    key: 'paid_link_clicks',
    source: 'social_ad_metrics_daily.link_clicks',
    unit: 'count',
    requiresCurrency: false,
    definitionVersion: 'i6.paid_link_clicks.v1',
  },
  {
    key: 'paid_provider_leads',
    source: 'social_ad_metrics_daily.leads',
    unit: 'count',
    requiresCurrency: false,
    definitionVersion: 'i6.paid_provider_leads.v1',
    limitation:
      'Provider-reported leads after S2.4 action-family de-duplication. Messaging ' +
      'conversations are deliberately NOT counted here, so a messaging-objective ' +
      'advertiser contributes a real zero. Not a count of conversations received.',
  },
];

export const BENCHMARK_METRICS_BY_KEY: ReadonlyMap<
  string,
  BenchmarkMetricDescriptor
> = new Map(BENCHMARK_METRICS.map((metric) => [metric.key, metric]));

/**
 * The only window a benchmark may be asked over.
 *
 * A single enumerated value rather than a `from`/`until` pair, and that is a
 * privacy control before it is a simplification. Arbitrary date ranges are a
 * differencing attack in plain sight: ask for 30 days, ask for 29, and the
 * difference is one day of one cohort — repeated narrowly enough, that isolates
 * a contributor. A fixed window has no dial to turn.
 *
 * PRIV-02: the window is a CLOSED calendar month, not a rolling one. The I6
 * `trailing_30_completed_days_v1` window moved every day, so two consecutive
 * days' answers differed by exactly one day entering and one leaving — the
 * temporal differencing the 28/11 audit flagged. A closed month changes only
 * when its membership changes (late collection, erasure, retention), and it is
 * published only after `settlementDays`, when late collection has settled.
 * The rolling key is retired: it is no longer accepted.
 */
export type BenchmarkWindowKey = 'closed_calendar_month_v1';

export const BENCHMARK_WINDOW_KEYS: readonly BenchmarkWindowKey[] = [
  'closed_calendar_month_v1',
];

export const DEFAULT_BENCHMARK_WINDOW: BenchmarkWindowKey =
  'closed_calendar_month_v1';

export type BenchmarkWindowDefinition = {
  key: BenchmarkWindowKey;
  /** Inclusive first day, `YYYY-MM-DD`. */
  since: string;
  /** Inclusive last day, `YYYY-MM-DD`. Never today. */
  until: string;
  days: number;
  /**
   * The timezone whose calendar days the window means.
   *
   * UTC, and stated rather than assumed. Contribution rows are written under
   * `observed_on`, which the Social metrics table fills from the *ad account's*
   * timezone — Meta closes a São Paulo account's day at 03:00 UTC. So a
   * contributor's day boundary is its own account's, while the window that
   * selects those days is UTC. That is a deliberate mismatch of at most one day
   * at each edge, and the honest alternative — a per-contributor window — would
   * mean contributors covering different real periods inside one distribution,
   * which is worse and invisible.
   */
  timezone: 'UTC';
};

/**
 * PRIV-02 — statistical disclosure policy of every cross-company benchmark.
 *
 * Initial, conservative parameters (docs/legal/privacy-data-protection.md §5).
 * They are disclosure controls, NOT an anonymization guarantee: each one
 * closes a specific attack found in the 28/11 audit, and the residual risks
 * are documented there. Constants on purpose — no env var can lower them.
 */
export const BENCHMARK_DISCLOSURE_POLICY = {
  version: 'priv02.disclosure.v1',
  /** Distinct contributing companies (one pseudonym each), after coverage. */
  minContributors: 10,
  /**
   * Distinct independent control groups (the operating tenant: an agency with
   * all its clients and workspaces, or a direct company). Stops one agency
   * from producing a "benchmark" out of its own portfolio.
   */
  minControlGroups: 3,
  /** No single control group may hold more than this share of contributors. */
  maxControlGroupShare: 0.5,
  /** Minimum days a contributor must cover inside the window. */
  minCoverageDays: 7,
  /** Published percentiles are rounded to this many significant figures. */
  significantFigures: 2,
  /** Days after a month closes before it may be published. */
  settlementDays: 7,
} as const;

/**
 * Resolves the window, relative to an instant the caller supplies: the most
 * recent calendar month (UTC) that ended at least `settlementDays` ago.
 *
 * Takes `now` rather than reading the clock so the specs and any future
 * scheduled job resolve the same window from the same input.
 */
export function resolveBenchmarkWindow(
  key: BenchmarkWindowKey,
  now: Date,
): BenchmarkWindowDefinition {
  if (key !== 'closed_calendar_month_v1') {
    throw new Error(`Unsupported benchmark window: ${String(key)}.`);
  }

  const settled = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() - BENCHMARK_DISCLOSURE_POLICY.settlementDays,
    ),
  );
  // The last day of the month before `settled`'s month… unless `settled` is
  // itself the last day of its month, in which case that month is closed.
  const lastOfSettledMonth = new Date(
    Date.UTC(settled.getUTCFullYear(), settled.getUTCMonth() + 1, 0),
  );
  const until =
    settled.getTime() === lastOfSettledMonth.getTime()
      ? lastOfSettledMonth
      : new Date(Date.UTC(settled.getUTCFullYear(), settled.getUTCMonth(), 0));
  const since = new Date(
    Date.UTC(until.getUTCFullYear(), until.getUTCMonth(), 1),
  );

  return {
    key,
    since: since.toISOString().slice(0, 10),
    until: until.toISOString().slice(0, 10),
    days: until.getUTCDate(),
    timezone: 'UTC',
  };
}

/**
 * PRIV-02 — published sample size, as a band. An exact count that changes by
 * one when a company joins, leaves or erases is itself a differencing signal.
 */
export type BenchmarkSampleSizeBand =
  | 'insufficient'
  | '10-19'
  | '20-49'
  | '50-99'
  | '100+';

export function benchmarkSampleSizeBand(
  contributors: number,
): BenchmarkSampleSizeBand {
  if (contributors < BENCHMARK_DISCLOSURE_POLICY.minContributors)
    return 'insufficient';
  if (contributors < 20) return '10-19';
  if (contributors < 50) return '20-49';
  if (contributors < 100) return '50-99';
  return '100+';
}

/** Rounds to the policy's significant figures (0 stays 0). */
export function roundBenchmarkValue(
  value: number,
  significantFigures: number = BENCHMARK_DISCLOSURE_POLICY.significantFigures,
): number {
  if (value === 0 || !Number.isFinite(value)) return 0;
  return Number(value.toPrecision(significantFigures));
}

/**
 * How much to trust a benchmark, without claiming statistics it does not do.
 *
 * Three named tiers, derived from sample size and coverage. Deliberately *not*
 * called a confidence interval and deliberately carrying no percentage: there is
 * no sampling model here, no variance estimate and no population to generalise
 * to. Calling a count of contributors "95% confidence" would be inventing
 * rigour, which §22 forbids. `quality` describes the evidence; it does not
 * quantify uncertainty.
 */
export type BenchmarkQualityTier = 'low' | 'moderate' | 'good';

export type BenchmarkQuality = {
  tier: BenchmarkQualityTier;
  /** PRIV-02: distinct contributing companies, as a band (never exact). */
  sampleSize: BenchmarkSampleSizeBand;
  /**
   * Mean share of the window each contributor actually covered, 0–1.
   *
   * A contributor with 3 of 30 days and one with all 30 are not equally
   * informative, and §19 requires the difference to be disclosed rather than
   * silently averaged over.
   */
  meanCoverage: number;
  notes: readonly string[];
};

/** Minimum days a contributor must cover to enter a distribution at all. */
export const MIN_CONTRIBUTOR_COVERAGE_DAYS =
  BENCHMARK_DISCLOSURE_POLICY.minCoverageDays;

export type BenchmarkPercentiles = {
  p25: number;
  median: number;
  p75: number;
};

export type BenchmarkProvenance = {
  metricKey: BenchmarkMetricKey;
  metricSource: string;
  definitionVersion: string;
  /** Version of the aggregation logic itself, independent of the metric. */
  aggregationVersion: string;
  contributionSource: 'leadflow_product_telemetry_daily';
  cohortEncodingVersion: string;
  /** PRIV-02: version of the disclosure policy applied to this answer. */
  disclosurePolicyVersion: string;
  window: BenchmarkWindowDefinition;
  /**
   * How the business-mode axis relates to time.
   *
   * `prospective_contribution_snapshot`: the mode is stamped onto each
   * contribution when it is collected and never revised. There is no history
   * table and no retroactive relabelling — a context that changes mode
   * contributes under the new one from that day forward, and its earlier rows
   * keep the mode that was true when they were written.
   */
  businessModeTemporalSemantics: 'prospective_contribution_snapshot';
};

export type BenchmarkDataQuality = {
  gateEnabled: boolean;
  consentRequired: true;
  sufficientSample: boolean;
  businessModeEligible: boolean;
  currencyCompatible: boolean;
  coverageEligible: boolean;
  limitations: readonly string[];
};

/** Why a benchmark is unavailable. Never a percentile in disguise. */
export type BenchmarkUnavailableReason =
  | 'gate_disabled'
  | 'insufficient_anonymous_sample'
  /** PRIV-02: fewer than `minControlGroups` independent groups. */
  | 'insufficient_group_diversity'
  /** PRIV-02: one control group dominates the cohort. */
  | 'group_concentration'
  | 'unsupported_metric'
  | 'ineligible_cohort'
  | 'currency_required';

export type BenchmarkResult = {
  metricKey: BenchmarkMetricKey;
  cohort: BenchmarkCohort;
  unit: BenchmarkMetricDescriptor['unit'];
  available: boolean;
  /** Present only when `available` is false. */
  reason?: BenchmarkUnavailableReason;
  /**
   * PRIV-02: distinct contributing companies, as a band. Below the minimum it
   * is `insufficient` — an exact "4 of 10" moving by one is a membership
   * signal (who joined, who erased), so it is no longer reported.
   */
  sampleSize: BenchmarkSampleSizeBand;
  /** Null unless `available` — never a partial or placeholder distribution. */
  percentiles: BenchmarkPercentiles | null;
  quality: BenchmarkQuality;
  provenance: BenchmarkProvenance;
  dataQuality: BenchmarkDataQuality;
};

/** Version of the aggregation logic, surfaced in provenance. */
export const BENCHMARK_AGGREGATION_VERSION = 'priv02.aggregation.v2';

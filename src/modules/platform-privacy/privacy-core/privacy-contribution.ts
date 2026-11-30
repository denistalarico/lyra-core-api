// PRIV-02 — the statistical contribution, owned by the privacy core.
//
// Everything that decides WHETHER and WHAT a company contributes to the
// collective intelligence lives here, so the Agency collector and the Client
// Area operate the same identity grain, the same erasure and the same
// allowlists:
//
//  - one contributing purpose (`platform_product_improvement_v1`); legacy
//    purposes are history/withdrawal only and never authorize a new fact;
//  - the identity link (pseudonym) is keyed by the canonical company scope
//    (`CompanyAwareScope`), exactly the scope of the decision — never by the
//    managed client as a whole;
//  - a closed registry of contributing sources, each with its declared data
//    origins, metric allowlist and dimension rule; a row outside it is dropped;
//  - a fact is persisted only if its metric is ALSO listed in the categories of
//    the notice the company accepted (the notice is the authorization text).

import { IsNull, type EntityManager, type FindOperator } from 'typeorm';
import {
  BENCHMARK_METRICS_BY_KEY,
  parseBenchmarkCohortKey,
  type BenchmarkMetricKey,
} from '../../../common/intelligence';
import { isCollectiveContributionEligible } from '../../../common/intelligence/intelligence-data-origin';
import { LeadFlowProductTelemetryDailyEntity } from '../../leadflow-privacy/entities/leadflow-product-telemetry-daily.entity';
import { LeadFlowTelemetryIdentityLinkEntity } from '../../leadflow-privacy/entities/leadflow-telemetry-identity-link.entity';
import { LeadFlowBusinessMode } from '../../leadflow-settings/enums/leadflow-business-mode.enum';
import type { LeadFlowSettingsContextType } from '../../leadflow-settings/enums/leadflow-settings-context-type.enum';
import { PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE } from './privacy-purposes';
import { privacyContextType, type PrivacyCompanyScope } from './privacy-scope';

/** The ONLY purpose under which a new contribution fact may be written. */
export const CONTRIBUTION_PURPOSE = PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE;

/**
 * The minimum number of distinct companies any cross-company result must
 * aggregate (stated to the company in the status guarantees). The benchmark's
 * disclosure policy must never be below it — asserted by
 * `benchmark.boundary.spec`. Declared here so the privacy core does not
 * depend on the benchmark.
 */
export const CONTRIBUTION_DISCLOSURE_FLOOR = 10;

/** System business modes: the only ones a contributed cohort may carry. */
const SYSTEM_BUSINESS_MODES: ReadonlySet<string> = new Set<string>(
  Object.values(LeadFlowBusinessMode),
);

/** Default retention of pseudonymous facts (days), unchanged from I6. */
export const DEFAULT_CONTRIBUTION_RETENTION_DAYS = 90;

// ------------------------------------------------------------ identity grain

/** `where` of the identity link of exactly this company. */
export function contributionIdentityWhere(scope: PrivacyCompanyScope): {
  tenantId: string;
  workspaceId: string;
  contextType: LeadFlowSettingsContextType;
  agencyClientId: string | FindOperator<string>;
  companyContextId: string | FindOperator<string>;
} {
  return {
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    contextType: privacyContextType(scope),
    agencyClientId: scope.agencyClientId ?? IsNull(),
    companyContextId: scope.companyContextId ?? IsNull(),
  };
}

/**
 * Fails closed on the `legacy_unassigned` shape: a managed client without a
 * company can neither collect nor be erased "as a whole" — that would mix the
 * contributions of several companies under one pseudonym.
 */
export function assertContributionScope(scope: PrivacyCompanyScope): void {
  if (Boolean(scope.agencyClientId) !== Boolean(scope.companyContextId)) {
    throw new Error('contribution_scope_requires_company');
  }
}

/**
 * Mirrors a decision on the identity link (collection lock). Same row, same
 * grain on every surface. Must run inside the decision's transaction.
 */
export async function mirrorContributionLock(
  manager: Pick<EntityManager, 'getRepository'>,
  scope: PrivacyCompanyScope,
  optedOut: boolean,
  now: Date = new Date(),
): Promise<void> {
  const identities = manager.getRepository(LeadFlowTelemetryIdentityLinkEntity);
  const identity = await identities.findOne({
    where: contributionIdentityWhere(scope),
  });
  if (!identity) return;
  identity.optedOutAt = optedOut ? now : null;
  await identities.save(identity);
}

export type ContributionErasureResult = {
  deletedFacts: number;
  deletedIdentityLinks: number;
};

/**
 * Synchronous erasure of ONE company's contributions: its facts and its
 * identity link, nothing else. Never touches operational data, decisions or
 * another company of the same client. Must run inside the caller's
 * transaction, after `lockPrivacyScope`.
 */
export async function eraseScopeContributions(
  manager: Pick<EntityManager, 'getRepository' | 'delete'>,
  scope: PrivacyCompanyScope,
): Promise<ContributionErasureResult> {
  assertContributionScope(scope);
  const identities = manager.getRepository(LeadFlowTelemetryIdentityLinkEntity);
  const identity = await identities.findOne({
    where: contributionIdentityWhere(scope),
    lock: { mode: 'pessimistic_write' },
  });
  if (!identity) return { deletedFacts: 0, deletedIdentityLinks: 0 };
  const facts = await manager.delete(LeadFlowProductTelemetryDailyEntity, {
    scopePseudonym: identity.scopePseudonym,
  });
  await identities.delete({ id: identity.id });
  return { deletedFacts: facts.affected ?? 0, deletedIdentityLinks: 1 };
}

// ------------------------------------------------------- source allowlists

export type ContributionDimensionRule = 'undimensioned' | 'benchmark_cohort_v1';

export type ContributionSourcePolicy = {
  sourceKey: string;
  /** Origins the source is allowed to declare; Google origins never pass. */
  dataOrigins: readonly string[];
  metricKeys: readonly string[];
  dimension: ContributionDimensionRule;
};

/** LeadFlow automation statistics (internal Lyra data, no external provider). */
export const LEADFLOW_AUTOMATION_SOURCE_KEY = 'leadflow_automation_runs';
/** Social paid media, Meta Ads only. */
export const SOCIAL_PAID_MEDIA_SOURCE_KEY = 'social_paid_media';

export const LEADFLOW_AUTOMATION_METRIC_KEYS = [
  // Executions and failures; successes = terminal − failed (not stored twice).
  'automation_live_terminal_runs',
  'automation_live_failed_runs',
] as const;

const PAID_MEDIA_METRIC_KEYS: readonly BenchmarkMetricKey[] = [
  'paid_spend_minor_units',
  'paid_impressions',
  'paid_clicks',
  'paid_link_clicks',
  'paid_provider_leads',
];

/**
 * The closed registry. A source not listed here contributes nothing, even if
 * registered in the runtime registry; a source may not widen its origins.
 */
export const CONTRIBUTION_SOURCE_POLICIES: ReadonlyMap<
  string,
  ContributionSourcePolicy
> = new Map(
  [
    {
      sourceKey: LEADFLOW_AUTOMATION_SOURCE_KEY,
      dataOrigins: ['lyra_leadflow'],
      metricKeys: LEADFLOW_AUTOMATION_METRIC_KEYS,
      dimension: 'undimensioned' as const,
    },
    {
      sourceKey: SOCIAL_PAID_MEDIA_SOURCE_KEY,
      dataOrigins: ['meta_ads'],
      metricKeys: PAID_MEDIA_METRIC_KEYS,
      dimension: 'benchmark_cohort_v1' as const,
    },
  ].map((policy) => [policy.sourceKey, policy]),
);

/**
 * The cohort axes a `benchmark_cohort_v1` dimension may carry
 * (`v1|bm|p=meta|d[|c]`): system business mode, ad provider (origin), canonical
 * campaign destination and — for money metrics only — currency.
 */
export const CONTRIBUTION_DIMENSION_CATEGORIES = [
  'business_mode_dimension',
  'ad_provider_dimension',
  'campaign_destination_dimension',
  'currency_dimension',
] as const;

/**
 * PRIV-03 — what the contribution notice must list, derived from the closed
 * registry above: every allowlisted metric of every source plus the cohort
 * axes. The current notice's `categories` must equal this set exactly
 * (`privacy-notice-texts.spec.ts`).
 */
export const CONTRIBUTION_NOTICE_CATEGORIES: readonly string[] = [
  ...[...CONTRIBUTION_SOURCE_POLICIES.values()].flatMap(
    (policy) => policy.metricKeys,
  ),
  ...CONTRIBUTION_DIMENSION_CATEGORIES,
];

export type ContributionRowCandidate = {
  observedOn: unknown;
  metricKey: unknown;
  dimensionKey: unknown;
  metricValue: unknown;
};

export type AllowedContributionRow = {
  observedOn: string;
  metricKey: string;
  dimensionKey: string;
  metricValue: string;
};

export type ContributionRejection =
  | 'source_not_registered'
  | 'origin_not_allowed'
  | 'metric_not_allowed'
  | 'metric_not_in_notice'
  | 'dimension_not_allowed'
  | 'value_invalid'
  | 'day_outside_window';

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const VALUE_PATTERN = /^(0|[1-9]\d{0,17})$/;

/** Whether a source, as declared, may contribute at all. */
export function isContributionSourceAllowed(source: {
  contributionSourceKey: string;
  dataOrigins: readonly string[];
}): ContributionRejection | null {
  const policy = CONTRIBUTION_SOURCE_POLICIES.get(source.contributionSourceKey);
  if (!policy) return 'source_not_registered';
  if (
    !isCollectiveContributionEligible(source.dataOrigins) ||
    source.dataOrigins.some((origin) => !policy.dataOrigins.includes(origin))
  ) {
    return 'origin_not_allowed';
  }
  return null;
}

/**
 * Validates one candidate row against the source policy, the notice the
 * company accepted and the completed-day window. The returned row is rebuilt
 * from the four known fields only: any extra field a source returns is
 * discarded structurally, never copied.
 */
export function validateContributionRow(input: {
  sourceKey: string;
  row: ContributionRowCandidate;
  noticeCategories: readonly string[];
  window: { since: string; until: string };
}): { row: AllowedContributionRow } | { rejected: ContributionRejection } {
  const policy = CONTRIBUTION_SOURCE_POLICIES.get(input.sourceKey);
  if (!policy) return { rejected: 'source_not_registered' };
  const { observedOn, metricKey, dimensionKey, metricValue } = input.row;
  if (typeof metricKey !== 'string' || !policy.metricKeys.includes(metricKey))
    return { rejected: 'metric_not_allowed' };
  if (!input.noticeCategories.includes(metricKey))
    return { rejected: 'metric_not_in_notice' };
  if (
    typeof dimensionKey !== 'string' ||
    !isAllowedDimension(policy, metricKey, dimensionKey)
  )
    return { rejected: 'dimension_not_allowed' };
  if (typeof metricValue !== 'string' || !VALUE_PATTERN.test(metricValue))
    return { rejected: 'value_invalid' };
  if (
    typeof observedOn !== 'string' ||
    !DAY_PATTERN.test(observedOn) ||
    observedOn < input.window.since ||
    observedOn > input.window.until
  ) {
    return { rejected: 'day_outside_window' };
  }
  return { row: { observedOn, metricKey, dimensionKey, metricValue } };
}

function isAllowedDimension(
  policy: ContributionSourcePolicy,
  metricKey: string,
  dimensionKey: string,
): boolean {
  if (policy.dimension === 'undimensioned') return dimensionKey === 'all';
  const cohort = parseBenchmarkCohortKey(dimensionKey, SYSTEM_BUSINESS_MODES);
  if (!cohort || cohort.provider !== 'meta') return false;
  const descriptor = BENCHMARK_METRICS_BY_KEY.get(
    metricKey as BenchmarkMetricKey,
  );
  if (!descriptor) return false;
  // Currency exactly when the metric needs it: a count split by currency is
  // an extra, unnecessary axis (rarer cohorts), a money metric without one
  // would mix currencies.
  return descriptor.requiresCurrency
    ? cohort.currency !== null
    : cohort.currency === null;
}

// ------------------------------------------------------------- read model

export type ContributionSummary = {
  purposeKey: string;
  /** Pseudonymous daily facts currently held for this company. */
  contributedFacts: number;
  lastCollectedAt: string | null;
  collectionLocked: boolean;
  retentionDays: number;
};

/** What the company contributed so far. Never exposes the pseudonym. */
export async function loadContributionSummary(
  manager: Pick<EntityManager, 'getRepository'>,
  scope: PrivacyCompanyScope,
  retentionDays: number,
): Promise<ContributionSummary> {
  const identity = await manager
    .getRepository(LeadFlowTelemetryIdentityLinkEntity)
    .findOne({ where: contributionIdentityWhere(scope) });
  const contributedFacts = identity
    ? await manager
        .getRepository(LeadFlowProductTelemetryDailyEntity)
        .count({ where: { scopePseudonym: identity.scopePseudonym } })
    : 0;
  return {
    purposeKey: CONTRIBUTION_PURPOSE,
    contributedFacts,
    lastCollectedAt: identity?.lastCollectedAt?.toISOString() ?? null,
    collectionLocked: Boolean(identity?.optedOutAt),
    retentionDays,
  };
}

/**
 * Retention days from env, bounded. PRIV-03: the notice states "até 90 dias",
 * so the configuration may only SHORTEN retention (7–90). A value above the
 * stated maximum would make the notice in force materially wrong; it falls
 * back to the default instead of being honoured.
 */
export const MAX_CONTRIBUTION_RETENTION_DAYS =
  DEFAULT_CONTRIBUTION_RETENTION_DAYS;

export function contributionRetentionDays(
  env: Record<string, string | undefined> = process.env,
): number {
  const parsed = Number(
    env.LEADFLOW_PRODUCT_TELEMETRY_RETENTION_DAYS ??
      DEFAULT_CONTRIBUTION_RETENTION_DAYS,
  );
  return Number.isInteger(parsed) &&
    parsed >= 7 &&
    parsed <= MAX_CONTRIBUTION_RETENTION_DAYS
    ? parsed
    : DEFAULT_CONTRIBUTION_RETENTION_DAYS;
}

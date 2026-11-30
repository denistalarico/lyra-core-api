// PRIV-01 §10 — the shared read contract every surface returns, prepared for
// the future shared privacy component (PRIV-03). Built from the same store and
// the same planner, so "what the user may do" is computed by the rules that
// will judge the request, never re-implemented in a UI.

import type { Repository } from 'typeorm';
import type { LeadFlowTelemetryConsentEntity } from '../../leadflow-privacy/entities/leadflow-telemetry-consent.entity';
import type { LeadFlowTelemetryConsentNoticeEntity } from '../../leadflow-privacy/entities/leadflow-telemetry-consent-notice.entity';
import {
  PRIVACY_OPERATIONS,
  type PrivacyActorCapacity,
  type PrivacyAuthority,
  type PrivacyOperation,
} from './privacy-authority';
import { planPrivacyDecision } from './privacy-decision';
import {
  findCurrentPrivacyNotice,
  loadPrivacyHistory,
} from './privacy-decision.store';
import {
  isNoticeLegallyApproved,
  isNoticeLegallyEligible,
} from './privacy-legal-eligibility';
import {
  CANONICAL_PRIVACY_PURPOSE_KEYS,
  getPrivacyPurpose,
  LEGACY_CLIENT_AREA_ESSENTIAL_PURPOSE,
  LEGACY_LEADFLOW_PRODUCT_IMPROVEMENT_PURPOSE,
  PLATFORM_ESSENTIAL_PURPOSE,
  PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
  type PrivacyPurposeDefinition,
} from './privacy-purposes';
import type { PrivacyActorNameResolver } from './privacy-actor-names';
import {
  privacyExperience,
  privacyLegalReferences,
  type PrivacyExperience,
  type PrivacyLegalReferences,
} from './privacy-legal-references';
import type { PrivacyCompanyScope } from './privacy-scope';
import { derivePrivacyState, type PrivacyDecisionState } from './privacy-state';

/**
 * Purposes whose contribution lives in `leadflow_product_telemetry_daily` and
 * may be erased. PRIV-02: only the contribution purpose — facts are not stored
 * per purpose, and an erasure recorded under a legacy key would leave the
 * canonical authorization (and thus collection) running.
 */
export const ERASABLE_CONTRIBUTION_PURPOSES: readonly string[] = [
  PLATFORM_PRODUCT_IMPROVEMENT_PURPOSE,
];

export type PrivacyNoticeView = {
  id: string;
  version: number;
  locale: string;
  jurisdiction: string;
  title: string;
  body: string;
  contentHash: string;
  /** Technical categories the notice authorizes (empty for the essential one). */
  categories: string[];
  retentionDays: number;
  legalReviewStatus: string;
  /** True only for `approved`. `provisional`/`pending` are never shown as approved. */
  legallyApproved: boolean;
  /** Whether a new acceptance may be recorded against it here and now. */
  acceptanceEligible: boolean;
  effectiveAt: string;
};

export type PrivacyPurposeView = {
  purposeKey: string;
  kind: PrivacyPurposeDefinition['kind'];
  canonical: boolean;
  available: boolean;
  unavailableReason: PrivacyPurposeDefinition['unavailableReason'];
  supersededBy: string | null;
  notice: PrivacyNoticeView | null;
  state: PrivacyDecisionState;
  lastDecision: {
    status: 'opted_in' | 'opted_out' | 'erased';
    reasonCode: string | null;
    occurredAt: string;
    actorSurface: 'agency' | 'client_area' | 'system';
    actorCapacity: string | null;
    /** Display name only (PRIV-03); never the user id. */
    actorName: string | null;
    noticeVersion: number | null;
  } | null;
  allowedOperations: Record<PrivacyOperation, boolean>;
};

export type PrivacyOverview = {
  scope: {
    kind: 'own_context' | 'managed_company';
    agencyClientId: string | null;
    companyContextId: string | null;
  };
  actor: {
    capacity: PrivacyActorCapacity | null;
    operations: Record<PrivacyOperation, boolean>;
  };
  /**
   * Unified essential gate, PREPARED but not enforced globally (PRIV-01 §11).
   * Only the Client Area keeps gating its product modules on it.
   */
  essentialGate: {
    purposeKey: string;
    state: PrivacyDecisionState;
    satisfied: boolean;
    enforcedSurfaces: readonly ['client_area'];
  };
  purposes: PrivacyPurposeView[];
  /** Legacy purposes with history in this company: read-only, withdrawable. */
  legacyPurposes: PrivacyPurposeView[];
  /** PRIV-03 rollout of the shared Wizard (off unless explicitly enabled). */
  experience: PrivacyExperience;
  /** Legal documents and privacy channel, with their real publication state. */
  legal: PrivacyLegalReferences;
};

function noticeView(
  notice: LeadFlowTelemetryConsentNoticeEntity,
  env?: Record<string, string | undefined>,
): PrivacyNoticeView {
  return {
    id: notice.id,
    version: notice.version,
    locale: notice.locale,
    jurisdiction: notice.jurisdiction ?? 'BR',
    title: notice.title,
    body: notice.body,
    contentHash: notice.contentHash,
    categories: [...(notice.categories ?? [])],
    retentionDays: notice.retentionDays,
    legalReviewStatus: notice.legalReviewStatus,
    legallyApproved: isNoticeLegallyApproved(notice.legalReviewStatus),
    acceptanceEligible: isNoticeLegallyEligible(notice.legalReviewStatus, env),
    effectiveAt: notice.effectiveAt.toISOString(),
  };
}

export async function buildPurposeView(input: {
  notices: Repository<LeadFlowTelemetryConsentNoticeEntity>;
  consents: Repository<LeadFlowTelemetryConsentEntity>;
  scope: PrivacyCompanyScope;
  purpose: PrivacyPurposeDefinition;
  authority: PrivacyAuthority;
  actorSurface: 'agency' | 'client_area';
  now?: Date;
  env?: Record<string, string | undefined>;
  resolveActorNames?: PrivacyActorNameResolver;
}): Promise<PrivacyPurposeView> {
  const [notice, history] = await Promise.all([
    findCurrentPrivacyNotice(input.notices, input.purpose.key, input.now),
    loadPrivacyHistory(input.consents, input.scope, input.purpose.key),
  ]);
  const state = derivePrivacyState(history, notice);
  const latest = history[0] ?? null;
  const actorNames =
    latest?.actorUserId && input.resolveActorNames
      ? await input.resolveActorNames([latest.actorUserId])
      : {};
  const allowedOperations = Object.fromEntries(
    PRIVACY_OPERATIONS.map((operation) => {
      if (operation === 'request_erasure')
        return [
          operation,
          input.authority.operations.request_erasure &&
            ERASABLE_CONTRIBUTION_PURPOSES.includes(input.purpose.key) &&
            state !== 'erased',
        ];
      try {
        const plan = planPrivacyDecision({
          request: {
            purposeKey: input.purpose.key,
            operation,
            noticeId: notice?.id ?? null,
            contentHash: notice?.contentHash ?? null,
          },
          purpose: input.purpose,
          authority: input.authority,
          actorSurface: input.actorSurface,
          history,
          currentNotice: notice,
          env: input.env,
        });
        return [operation, plan.kind === 'record'];
      } catch {
        return [operation, false];
      }
    }),
  ) as Record<PrivacyOperation, boolean>;

  return {
    purposeKey: input.purpose.key,
    kind: input.purpose.kind,
    canonical: input.purpose.canonical,
    available: input.purpose.acceptsNewAcceptance,
    unavailableReason: input.purpose.unavailableReason,
    supersededBy: input.purpose.supersededBy,
    notice: notice ? noticeView(notice, input.env) : null,
    state,
    lastDecision: latest
      ? {
          status: latest.status,
          reasonCode: latest.reasonCode,
          occurredAt: latest.occurredAt.toISOString(),
          actorSurface: latest.actorSurface,
          actorCapacity: latest.actorCapacity ?? null,
          actorName: latest.actorUserId
            ? (actorNames[latest.actorUserId] ?? null)
            : null,
          noticeVersion: latest.noticeVersion,
        }
      : null,
    allowedOperations,
  };
}

export async function buildPrivacyOverview(input: {
  notices: Repository<LeadFlowTelemetryConsentNoticeEntity>;
  consents: Repository<LeadFlowTelemetryConsentEntity>;
  scope: PrivacyCompanyScope;
  authority: PrivacyAuthority;
  actorSurface: 'agency' | 'client_area';
  now?: Date;
  env?: Record<string, string | undefined>;
  resolveActorNames?: PrivacyActorNameResolver;
}): Promise<PrivacyOverview> {
  const view = (key: string) =>
    buildPurposeView({ ...input, purpose: getPrivacyPurpose(key)! });
  const [purposes, legacy] = await Promise.all([
    Promise.all(CANONICAL_PRIVACY_PURPOSE_KEYS.map(view)),
    Promise.all(
      [
        LEGACY_CLIENT_AREA_ESSENTIAL_PURPOSE,
        LEGACY_LEADFLOW_PRODUCT_IMPROVEMENT_PURPOSE,
      ].map(view),
    ),
  ]);
  const essential = purposes.find(
    (purpose) => purpose.purposeKey === PLATFORM_ESSENTIAL_PURPOSE,
  )!;
  return {
    scope: {
      kind: input.scope.agencyClientId ? 'managed_company' : 'own_context',
      agencyClientId: input.scope.agencyClientId,
      companyContextId: input.scope.companyContextId,
    },
    actor: {
      capacity: input.authority.capacity,
      operations: input.authority.operations,
    },
    essentialGate: {
      purposeKey: PLATFORM_ESSENTIAL_PURPOSE,
      state: essential.state,
      satisfied:
        essential.state === 'accepted' &&
        Boolean(essential.notice?.acceptanceEligible),
      enforcedSurfaces: ['client_area'] as const,
    },
    purposes,
    legacyPurposes: legacy.filter((purpose) => purpose.lastDecision !== null),
    experience: privacyExperience(input.env),
    legal: privacyLegalReferences(input.env),
  };
}

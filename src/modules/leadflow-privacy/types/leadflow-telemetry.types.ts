import type {
  PrivacyActorCapacity,
  PrivacyDecisionState,
  PrivacyOperation,
} from '../../platform-privacy/privacy-core';

/**
 * The consent scope, as a contributing domain sees it.
 *
 * Structurally identical to `IntelligenceScope` and deliberately declared here
 * rather than imported from it: this is the *consent* grain — the four columns
 * every consent, identity link and audit row is keyed by — and it must not drift
 * to follow an analytics type. `contextType` is omitted because it is derived
 * from `agencyClientId` and duplicating it would allow the two to disagree.
 *
 * No `userId` and no `role`. Consent belongs to the context, never to the person
 * who happened to accept the notice.
 */
export type TelemetryContributionScope = {
  tenantId: string;
  workspaceId: string;
  /** `null` means the agency's own context, never "any client". */
  agencyClientId: string | null;
  /**
   * PRIV-02: the company the authorization covers — required when
   * `agencyClientId` is set, `null` only for the own context. A source must
   * filter its operational rows by exactly this company and must return
   * nothing for rows it cannot attribute to it (never the client as a whole).
   */
  companyContextId: string | null;
};

export type LeadFlowTelemetryConsentState =
  | 'not_configured'
  | 'opted_in'
  | 'opted_out'
  | 'erased';

export type LeadFlowTelemetryStatusResponse = {
  purpose: {
    key: string;
    description: string;
  };
  notice: {
    id: string;
    version: number;
    locale: string;
    title: string;
    body: string;
    contentHash: string;
    categories: string[];
    retentionDays: number;
    kAnonymityThreshold: number;
    legalReviewStatus: 'pending' | 'provisional' | 'approved' | 'rejected';
    effectiveAt: string;
  } | null;
  consent: {
    state: LeadFlowTelemetryConsentState;
    occurredAt: string | null;
    noticeVersion: number | null;
    noticeContentHash: string | null;
    requiresRenewal: boolean;
    /**
     * PRIV-01 canonical state (`PrivacyDecisionState`): distinguishes
     * `declined` from `revoked` and exposes `requires_renewal`. `state` above
     * keeps the stored value for backward compatibility.
     */
    decisionState: PrivacyDecisionState;
  };
  /** PRIV-01 — what the current user may do in this company, per the shared matrix. */
  authority: {
    capacity: PrivacyActorCapacity | null;
    operations: Record<PrivacyOperation, boolean>;
  };
  collection: {
    platformGateEnabled: boolean;
    eligible: boolean;
    lastCollectedAt: string | null;
    contributedDailyFacts: number;
  };
  guarantees: {
    noMessageContent: true;
    noContactIdentity: true;
    pseudonymousFacts: true;
    identitySeparated: true;
    minimumAggregateScopes: number;
    optOutStopsCollection: true;
    erasureAvailable: true;
  };
  recentAudit: Array<{
    action: string;
    occurredAt: string;
    noticeVersion: number | null;
    details: Record<string, string | number | boolean | null>;
  }>;
};

export type LeadFlowTelemetryCollectionResponse = {
  from: string;
  to: string;
  days: number;
  factsWritten: number;
  terminalRuns: number;
  failedRuns: number;
  /**
   * What each registered contributing domain produced, by source key.
   *
   * Reported so that "Social contributed nothing" is visible as a zero rather
   * than as an absence indistinguishable from Social not being wired at all —
   * the two have very different causes and only one is a bug.
   */
  contributionsBySource: Array<{
    sourceKey: string;
    factsWritten: number;
  }>;
  /**
   * PRIV-02: rows a source returned that the allowlist or the accepted
   * notice did not cover, by source and reason. They were never persisted.
   */
  rejectedBySource: Record<string, Record<string, number>>;
};

/** PRIV-02 — outcome of a contribution erasure (synchronous today). */
export type PrivacyErasureOutcome = {
  purposeKey: string;
  /**
   * `completed` only after facts and identity link were deleted in the same
   * transaction that recorded `erased`. `requested`/`processing`/`legal_hold`
   * are reserved for an asynchronous erasure and are never produced today; a
   * failure is an error response plus a `telemetry_erasure_failed` audit event.
   */
  status: 'completed';
  deletedFacts: number;
  deletedIdentityLinks: number;
  completedAt: string;
};

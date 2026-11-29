// PRIV-01 §8 — one unambiguous state per (company scope, purpose), derived
// from the append-only decision history. No status column was renamed: the
// stored values stay `opted_in | opted_out | erased`; the distinctions below
// are derived from the sequence and the reason code.
//
//   not_configured     no row at all
//   accepted           latest `opted_in` bound to the current notice id +
//                      version + hash
//   requires_renewal   latest `opted_in` bound to another notice/hash, or no
//                      current notice exists any more (material change)
//   declined           latest `opted_out` that is an initial refusal: reason
//                      `declined`, or no earlier `opted_in` in the history
//   revoked            latest `opted_out` after an earlier `opted_in`
//   erased             latest `erased` (contribution facts deleted)
//   erasure_requested  reserved for an asynchronous erasure (PRIV-02). The
//                      current mechanism deletes synchronously, so it is never
//                      derived today — and a mere request is never shown as
//                      `erased`.

export type PrivacyDecisionState =
  | 'not_configured'
  | 'accepted'
  | 'requires_renewal'
  | 'declined'
  | 'revoked'
  | 'erasure_requested'
  | 'erased';

export const PRIVACY_DECISION_STATES: readonly PrivacyDecisionState[] = [
  'not_configured',
  'accepted',
  'requires_renewal',
  'declined',
  'revoked',
  'erasure_requested',
  'erased',
];

/** Reason codes written by PRIV-01 (free `varchar(40)`, no migration). */
export const PRIVACY_REASON_CODES = {
  declined: 'declined',
  ownerRevoked: 'owner_revoked',
  reauthorized: 'reauthorized',
  renewed: 'renewed',
} as const;

export type PrivacyDecisionRowLike = {
  status: 'opted_in' | 'opted_out' | 'erased';
  reasonCode: string | null;
  noticeId: string | null;
  noticeVersion?: number | null;
  noticeContentHash: string | null;
};

export type PrivacyNoticeLike = {
  id: string;
  version?: number;
  contentHash: string;
};

/** `history` must be ordered newest first. */
export function derivePrivacyState(
  history: readonly PrivacyDecisionRowLike[],
  currentNotice: PrivacyNoticeLike | null,
): PrivacyDecisionState {
  const [latest, ...earlier] = history;
  if (!latest) return 'not_configured';
  if (latest.status === 'erased') return 'erased';
  if (latest.status === 'opted_in') {
    return currentNotice &&
      latest.noticeId === currentNotice.id &&
      latest.noticeContentHash === currentNotice.contentHash &&
      (currentNotice.version === undefined ||
        latest.noticeVersion === undefined ||
        latest.noticeVersion === currentNotice.version)
      ? 'accepted'
      : 'requires_renewal';
  }
  if (latest.reasonCode === PRIVACY_REASON_CODES.declined) return 'declined';
  return earlier.some((row) => row.status === 'opted_in')
    ? 'revoked'
    : 'declined';
}

/** A state an Agency must not silently reverse (PRIV-01 §7). */
export function isWithdrawnState(state: PrivacyDecisionState): boolean {
  return (
    state === 'declined' ||
    state === 'revoked' ||
    state === 'erased' ||
    state === 'erasure_requested'
  );
}

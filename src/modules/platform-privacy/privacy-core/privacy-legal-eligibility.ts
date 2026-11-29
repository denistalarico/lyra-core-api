// PRIV-01 §9 — the ONE rule that decides whether a notice may receive a new
// acceptance or back an optional collection. Replaces the two divergent rules
// that existed before (Agency: `provisional` counted as cleared, legacy purpose
// accepted even `pending`; Client Area: only `approved`).
//
//  - `approved`    → eligible.
//  - `provisional` → eligible ONLY in an isolated non-production environment
//                    that opts in explicitly (`PRIVACY_ALLOW_PROVISIONAL_NOTICES=true`
//                    and `NODE_ENV !== 'production'`). Fail-closed: a missing
//                    NODE_ENV does not count as non-production.
//  - `pending` / `rejected` → never eligible.
//
// Revocation, decline and erasure NEVER call this: a legal status must not
// trap anyone in a decision they want to withdraw.

export type NoticeLegalReviewStatus =
  | 'pending'
  | 'provisional'
  | 'approved'
  | 'rejected';

type Env = Record<string, string | undefined>;

export function provisionalNoticesAllowed(env: Env = process.env): boolean {
  return (
    env.PRIVACY_ALLOW_PROVISIONAL_NOTICES === 'true' &&
    typeof env.NODE_ENV === 'string' &&
    env.NODE_ENV !== '' &&
    env.NODE_ENV !== 'production'
  );
}

export function isNoticeLegallyEligible(
  /** A `NoticeLegalReviewStatus`; typed loosely because rows are data. */
  status: string | null | undefined,
  env: Env = process.env,
): boolean {
  if (status === 'approved') return true;
  if (status === 'provisional') return provisionalNoticesAllowed(env);
  return false;
}

/** Presentation flag: only `approved` may ever be shown as legally approved. */
export function isNoticeLegallyApproved(
  /** A `NoticeLegalReviewStatus`; typed loosely because rows are data. */
  status: string | null | undefined,
): boolean {
  return status === 'approved';
}

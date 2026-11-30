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
  if (env.PRIVACY_ALLOW_PROVISIONAL_NOTICES !== 'true') return false;
  if (typeof env.NODE_ENV !== 'string' || env.NODE_ENV === '') return false;
  if (env.NODE_ENV !== 'production') return true;
  // Owner-authorized production testing (30/11/2026, single real tenant):
  // a SECOND, explicit key so the dev flag alone never opens production.
  // Decisions recorded under a provisional notice are experimental and are
  // reset in PRIV-04 before any notice is approved.
  return env.PRIVACY_ALLOW_PROVISIONAL_NOTICES_IN_PRODUCTION === 'true';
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

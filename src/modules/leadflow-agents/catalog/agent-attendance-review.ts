import { createHash } from 'node:crypto';
import { readAgentAttendance } from './agent-attendance.catalog';

/**
 * The "Revisado pela IA" seal of the attendance instructions (§4.7).
 *
 * It lives in `agent.metadata`, outside `behaviorConfig`: it is not runtime
 * configuration, so it must not enter the published contract nor be dropped by
 * a save of the attendance tab. Only the server writes it. It is valid while
 * the saved text is exactly the one that was confirmed, so any edit voids it.
 */
export const ATTENDANCE_REVIEW_METADATA_KEY = 'attendanceReview' as const;

export type AgentAttendanceReviewSeal = {
  textHash: string;
  reviewedAt: string;
  confirmedByUserId: string;
};

type ReviewSubject = {
  behaviorConfig?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
};

export function attendanceTextHash(text: string): string {
  return createHash('sha256')
    .update(text.replace(/\r\n?/g, '\n').trim(), 'utf8')
    .digest('hex');
}

export function savedAttendanceInstructions(
  agent: ReviewSubject,
): string | null {
  return (
    readAgentAttendance(agent.behaviorConfig?.attendance)?.instructions ?? null
  );
}

/** The seal as the screen shows it: null when absent or outdated. */
export function resolveAttendanceReview(
  agent: ReviewSubject,
): { textHash: string; reviewedAt: string } | null {
  const seal = agent.metadata?.[ATTENDANCE_REVIEW_METADATA_KEY] as
    | Partial<AgentAttendanceReviewSeal>
    | undefined;
  const text = savedAttendanceInstructions(agent);
  if (!text || typeof seal?.reviewedAt !== 'string') return null;
  return seal.textHash === attendanceTextHash(text)
    ? { textHash: seal.textHash, reviewedAt: seal.reviewedAt }
    : null;
}

export function withoutAttendanceReview<T extends Record<string, unknown>>(
  metadata: T,
): T {
  const next = { ...metadata };
  delete next[ATTENDANCE_REVIEW_METADATA_KEY];
  return next;
}

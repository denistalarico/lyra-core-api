/**
 * F6 (D15) — what a client may read about the agency's people once the team is
 * anonymized. Pure functions: the service decides *when*, these decide *what*.
 * Stored rows are never changed, so turning the switch off restores the names.
 */
import type { ClientConversationMessageMetadata } from '../client-conversation.types';

/** Stands for any agency person wherever a seat id would travel. */
export const AGENCY_TEAM_PARTICIPANT_ID = 'agency-team';
/** How a mention of an agency person reads on the client side. */
export const AGENCY_TEAM_MENTION = 'Equipe';

export function maskAgencyMentions(
  text: string,
  names: readonly string[],
): string {
  const alternatives = [...new Set(names.map((name) => name.trim()))]
    .filter(Boolean)
    // Longest first, so "Ana" never leaves the "Souza" of "Ana Souza" behind.
    .sort((left, right) => right.length - left.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!alternatives.length) return text;
  return text.replace(
    new RegExp(
      `(?<![\\p{L}\\p{N}_])@(?:${alternatives.join('|')})(?![\\p{L}\\p{N}_])`,
      'giu',
    ),
    `@${AGENCY_TEAM_MENTION}`,
  );
}

/**
 * Removes agency seat ids from reactions and pins, and rewrites the quote of a
 * reply. `quote` is given only when the quoted author is an agency person.
 */
export function maskAgencyMetadata(
  metadata: ClientConversationMessageMetadata | null,
  agencySeatIds: ReadonlySet<string>,
  quote: { senderDisplayName?: string; body: string } | null,
): ClientConversationMessageMetadata | null {
  if (!metadata) return metadata;
  const next: ClientConversationMessageMetadata = { ...metadata };

  const reactionUsers = next.reactionUsers;
  if (reactionUsers && typeof reactionUsers === 'object') {
    // One pseudo key per agency reaction, so the counts still add up.
    let team = 0;
    next.reactionUsers = Object.fromEntries(
      Object.entries(reactionUsers as Record<string, unknown>).map(
        ([seatId, emoji]) => [
          agencySeatIds.has(seatId)
            ? `${AGENCY_TEAM_PARTICIPANT_ID}-${++team}`
            : seatId,
          emoji,
        ],
      ),
    );
  }
  if (
    typeof next.pinnedBySeatId === 'string' &&
    agencySeatIds.has(next.pinnedBySeatId)
  ) {
    next.pinnedBySeatId = AGENCY_TEAM_PARTICIPANT_ID;
  }
  if (quote && next.replyTo && typeof next.replyTo === 'object') {
    next.replyTo = { ...next.replyTo, ...quote };
  }
  return next;
}

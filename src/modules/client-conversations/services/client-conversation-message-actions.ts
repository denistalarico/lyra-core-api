import type { ClientConversationMessageMetadata } from '../client-conversation.types';

/**
 * 2026-12-03 — message actions of a client conversation (reactions, pin and
 * quoted reply), the same set Team Chat offers.
 *
 * Everything lives in the message's `metadata` with the shape Team Chat already
 * uses (`reactions`/`reactionUsers`, `pinned`, `replyTo`), so the presentation
 * reads both the same way. These keys are written only by the server: a send
 * strips them (`RESERVED_METADATA_KEYS`), so a surface can never forge a quote
 * or someone else's reaction.
 *
 * Reactions are keyed by the **seat id** (`client_conversation_participants.id`),
 * never by a user id. The seat id already travels as `sender.participantId`, so
 * the client learns nothing new about who is on the agency side.
 */

/** The quick picker of both surfaces; anything else is rejected (400). */
export const CLIENT_CONVERSATION_REACTIONS = [
  '👍',
  '❤️',
  '😂',
  '🙏',
  '✅',
  '🎉',
] as const;

export type ClientConversationReaction =
  (typeof CLIENT_CONVERSATION_REACTIONS)[number];

/** How much of the quoted message travels in `replyTo.body`. */
export const REPLY_EXCERPT_LENGTH = 200;

const record = (value: unknown): Record<string, string> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
    : {};

/**
 * Toggles the seat's reaction: the same emoji again removes it, another one
 * replaces it (one reaction per person, as in Team Chat). Returns the whole new
 * metadata, or null when nothing remains in it.
 */
export function toggleReaction(
  metadata: ClientConversationMessageMetadata | null,
  seatId: string,
  emoji: string,
): ClientConversationMessageMetadata | null {
  const next: ClientConversationMessageMetadata = { ...(metadata ?? {}) };
  const reactionUsers = record(next.reactionUsers);
  if (reactionUsers[seatId] === emoji) delete reactionUsers[seatId];
  else reactionUsers[seatId] = emoji;

  const reactions: Record<string, number> = {};
  for (const value of Object.values(reactionUsers)) {
    reactions[value] = (reactions[value] ?? 0) + 1;
  }

  if (Object.keys(reactionUsers).length) {
    next.reactionUsers = reactionUsers;
    next.reactions = reactions;
  } else {
    delete next.reactionUsers;
    delete next.reactions;
  }
  return Object.keys(next).length ? next : null;
}

/** Pins (for everyone in the conversation) or unpins a message. */
export function setPinned(
  metadata: ClientConversationMessageMetadata | null,
  pinned: boolean,
  seatId: string,
  now: Date,
): ClientConversationMessageMetadata | null {
  const next: ClientConversationMessageMetadata = { ...(metadata ?? {}) };
  if (pinned) {
    next.pinned = true;
    next.pinnedAt = now.toISOString();
    next.pinnedBySeatId = seatId;
  } else {
    delete next.pinned;
    delete next.pinnedAt;
    delete next.pinnedBySeatId;
  }
  return Object.keys(next).length ? next : null;
}

/** The quote stored on a reply: the target's id, author name and an excerpt. */
export function replyQuote(
  target: { id: string; body: string; hasAttachments: boolean },
  senderDisplayName: string | null,
): { id: string; senderDisplayName: string | null; body: string } {
  const text = target.body.trim();
  return {
    id: target.id,
    senderDisplayName,
    body: text
      ? text.length > REPLY_EXCERPT_LENGTH
        ? `${text.slice(0, REPLY_EXCERPT_LENGTH - 1)}…`
        : text
      : target.hasAttachments
        ? 'Anexo'
        : 'Mensagem',
  };
}

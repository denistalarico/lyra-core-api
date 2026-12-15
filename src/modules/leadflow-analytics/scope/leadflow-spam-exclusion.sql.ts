import { CONVERSATION_BLOCKED_SQL } from '../../inbox/services/inbox-contact-block';
import { CONVERSATION_FILTERED_SQL } from '../../inbox/services/inbound-solicitation.state';

/**
 * Spam stays out of the numbers (§8B.4, D24), written once.
 *
 * Nothing is stored: each predicate reads the marks the Inbox and the CRM
 * already keep, so a mark made later removes the rows retroactively and "Não é
 * spam" (or an unblock) brings them back, with no backfill and nothing to undo.
 *
 * - **Conversation** (messages, first replies, qualifications, attribution): the
 *   marketing/spam filter flagged it and nobody lifted the flag, or the contact
 *   is blocked. A blocked conversation is hidden from the Inbox, so it leaves the
 *   numbers too, whether or not the card was deleted.
 * - **Opportunity** (commercial journey, scores, attribution): lost as `spam`, or
 *   its conversation was flagged by the filter. A card kept after blocking the
 *   contact stays: that was the user's choice, and they can still mark it lost as
 *   spam, which takes it out.
 *
 * Both are never NULL, so they can be negated. They are folded into the `CHANNEL`
 * and `OPPORTUNITY` scope predicates, so a read that is scoped is also spam-free,
 * and a new read cannot forget it.
 */

/** Requires alias `conversation`. */
export const SPAM_CONVERSATION_SQL = `(${CONVERSATION_FILTERED_SQL} OR ${CONVERSATION_BLOCKED_SQL})`;

/** Requires alias `opportunity`. Its own `conversation` alias shadows the outer one. */
export const SPAM_OPPORTUNITY_SQL = `(
  lower(btrim(COALESCE(opportunity.lost_reason, ''))) = 'spam'
  OR EXISTS (
    SELECT 1 FROM inbox_conversations conversation
    WHERE conversation.tenant_id = opportunity.tenant_id
      AND conversation.workspace_id = opportunity.workspace_id
      AND conversation.id = opportunity.inbox_conversation_id
      AND ${CONVERSATION_FILTERED_SQL}
  )
)`;

export const NOT_SPAM_CONVERSATION_SQL = `NOT ${SPAM_CONVERSATION_SQL}`;
export const NOT_SPAM_OPPORTUNITY_SQL = `NOT ${SPAM_OPPORTUNITY_SQL}`;

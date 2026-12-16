import type { InboxConversationEntity } from '../entities/inbox-conversation.entity';

/** A conversation the server ends on its own; the caller persists it. */
export function closeConversationRecord(
  conversation: InboxConversationEntity,
  status: 'closed' | 'resolved',
  reason: string,
  occurredAt: Date,
): void {
  conversation.status = status;
  conversation.closedAt = occurredAt;
  conversation.ownershipState = 'closed';
  conversation.ownershipChangedAt = occurredAt;
  conversation.ownershipReason = reason;
  conversation.ownershipVersion += 1;
  conversation.aiEnabled = false;
}

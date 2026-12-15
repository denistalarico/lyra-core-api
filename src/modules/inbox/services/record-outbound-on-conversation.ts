import type { EntityManager } from 'typeorm';
import { InboxConversationEntity } from '../entities/inbox-conversation.entity';

/**
 * Records a delivered message on its conversation, touching the delivery
 * columns only.
 *
 * The caller read the conversation before calling the provider. Saving that
 * copy would undo whatever was written during the call — an opt-out, a
 * follow-up stop, a handoff — so nothing else is ever written back.
 */
export async function recordOutboundOnConversation(
  manager: EntityManager,
  conversation: InboxConversationEntity,
  preview: string,
  sentAt: Date,
): Promise<void> {
  const repository = manager.getRepository(InboxConversationEntity);
  const scope = {
    id: conversation.id,
    tenantId: conversation.tenantId,
    workspaceId: conversation.workspaceId,
  };
  const delivery = {
    lastMessagePreview: preview.slice(0, 260),
    lastMessageAt: sentAt,
  };
  await repository.update(scope, delivery);
  await repository.update({ ...scope, status: 'new' }, { status: 'open' });
  // For the response of this request.
  Object.assign(conversation, delivery);
  if (conversation.status === 'new') conversation.status = 'open';
}

import { EntityManager } from 'typeorm';
import { InboxChannelEntity } from '../entities/inbox-channel.entity';
import { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import { InboxProcessingBatchEntity } from '../entities/inbox-processing-batch.entity';

const DEFAULT_DEBOUNCE_SECONDS = 20;

/** Queues (or pushes back) the agent's turn for this conversation. */
export async function extendInboxDebounce(
  manager: EntityManager,
  channel: InboxChannelEntity,
  conversation: InboxConversationEntity,
) {
  const secondsValue = Number(
    channel.settings?.debounceSeconds ?? DEFAULT_DEBOUNCE_SECONDS,
  );
  const seconds = Number.isFinite(secondsValue)
    ? Math.min(300, Math.max(1, secondsValue))
    : DEFAULT_DEBOUNCE_SECONDS;
  const dueAt = new Date(Date.now() + seconds * 1000);
  const repository = manager.getRepository(InboxProcessingBatchEntity);
  const pending = await repository.findOne({
    where: {
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      conversationId: conversation.id,
      status: 'pending',
    },
    order: { generation: 'DESC' },
  });
  if (pending) {
    pending.dueAt = dueAt;
    pending.messageCount += 1;
    await repository.save(pending);
    return;
  }
  const latest = await repository.findOne({
    where: {
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      conversationId: conversation.id,
    },
    order: { generation: 'DESC' },
  });
  await repository.save(
    repository.create({
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      conversationId: conversation.id,
      channelId: channel.id,
      generation: (latest?.generation ?? 0) + 1,
      status: 'pending',
      dueAt,
      messageCount: 1,
      claimedAt: null,
      claimedBy: null,
      completedAt: null,
      errorCode: null,
    }),
  );
}

/**
 * Drops the agent turns still waiting for a conversation that must stay silent.
 * One already running is stopped by the ownership version instead.
 */
export async function cancelPendingInboxBatches(
  manager: EntityManager,
  conversation: Pick<
    InboxConversationEntity,
    'id' | 'tenantId' | 'workspaceId'
  >,
  errorCode: string,
) {
  await manager.getRepository(InboxProcessingBatchEntity).update(
    {
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      conversationId: conversation.id,
      status: 'pending',
    },
    { status: 'cancelled', completedAt: new Date(), errorCode },
  );
}

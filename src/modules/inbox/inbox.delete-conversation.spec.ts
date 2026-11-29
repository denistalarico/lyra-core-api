import { Logger } from '@nestjs/common';
import { InboxService } from './inbox.service';
import { InboxAgentDecisionEntity } from './entities/inbox-agent-decision.entity';
import { InboxConversationEntity } from './entities/inbox-conversation.entity';
import { InboxConversationEventEntity } from './entities/inbox-conversation-event.entity';
import { InboxConversationParticipantEntity } from './entities/inbox-conversation-participant.entity';
import { InboxMediaAssetEntity } from './entities/inbox-media-asset.entity';
import { InboxMediaDerivativeEntity } from './entities/inbox-media-derivative.entity';
import { InboxMessageEntity } from './entities/inbox-message.entity';
import { InboxProcessingBatchEntity } from './entities/inbox-processing-batch.entity';

/**
 * PRIV-02 §13 — deleting a conversation leaves nothing derived from it behind:
 * media rows and their private objects, transcriptions/OCR derivatives and AI
 * agent decisions, all scoped to the tenant/workspace, in one transaction.
 */
describe('InboxService.deleteConversation (PRIV-02)', () => {
  const ctx = {
    tenantId: 'tenant-1',
    workspaceId: 'workspace-1',
    userId: 'user-1',
    role: 'owner',
  } as never;
  const scope = { tenantId: 'tenant-1', workspaceId: 'workspace-1' };

  const build = (
    assets: Array<{ id: string; objectKey: string | null }>,
    deleteObject = jest.fn().mockResolvedValue(undefined),
  ) => {
    const deletes: Array<[unknown, Record<string, unknown>]> = [];
    const manager = {
      getRepository: jest.fn(() => ({
        find: jest.fn().mockResolvedValue(assets),
      })),
      delete: jest.fn((entity: unknown, where: Record<string, unknown>) => {
        deletes.push([entity, where]);
        return Promise.resolve({ affected: 1 });
      }),
    };
    const transaction = jest.fn(
      (work: (value: typeof manager) => Promise<unknown>) => work(manager),
    );
    const service = Object.create(InboxService.prototype) as InboxService;
    Object.assign(service, {
      conversationsRepository: { manager: { transaction } },
      filesService: { deleteObject },
      logger: new Logger('test'),
      getConversation: jest.fn().mockResolvedValue({ id: 'conversation-1' }),
      getWorkspaceId: () => 'workspace-1',
    });
    return { service, deletes, transaction, deleteObject };
  };

  it('deletes media, derivatives, AI decisions and the conversation in one transaction', async () => {
    const { service, deletes, transaction } = build([
      { id: 'asset-1', objectKey: 'tenants/t/inbox/c/a1' },
      { id: 'asset-2', objectKey: 'tenants/t/inbox/c/a2' },
    ]);

    await expect(
      service.deleteConversation(ctx, 'conversation-1'),
    ).resolves.toEqual({ deleted: true, id: 'conversation-1' });

    expect(transaction).toHaveBeenCalledTimes(1);
    const entities = deletes.map(([entity]) => entity);
    expect(entities).toEqual([
      InboxMediaDerivativeEntity,
      InboxMediaAssetEntity,
      InboxAgentDecisionEntity,
      InboxProcessingBatchEntity,
      InboxMessageEntity,
      InboxConversationParticipantEntity,
      InboxConversationEventEntity,
      InboxConversationEntity,
    ]);
    // Every delete is fenced by tenant and workspace.
    for (const [, where] of deletes) expect(where).toMatchObject(scope);
  });

  it('removes the private storage objects after the commit', async () => {
    const { service, deleteObject } = build([
      { id: 'asset-1', objectKey: 'tenants/t/inbox/c/a1' },
      { id: 'asset-2', objectKey: null },
    ]);

    await service.deleteConversation(ctx, 'conversation-1');

    expect(deleteObject).toHaveBeenCalledTimes(1);
    expect(deleteObject).toHaveBeenCalledWith({
      bucket: 'private',
      path: 'tenants/t/inbox/c/a1',
    });
  });

  it('keeps the deletion when a storage object cannot be removed', async () => {
    const { service } = build(
      [{ id: 'asset-1', objectKey: 'tenants/t/inbox/c/a1' }],
      jest.fn().mockRejectedValue(new Error('storage down')),
    );

    await expect(
      service.deleteConversation(ctx, 'conversation-1'),
    ).resolves.toEqual({ deleted: true, id: 'conversation-1' });
  });

  it('does not touch contacts, opportunities or other conversations', async () => {
    const { service, deletes } = build([]);

    await service.deleteConversation(ctx, 'conversation-1');

    for (const [entity, where] of deletes) {
      expect(String((entity as { name: string }).name)).toMatch(/^Inbox/);
      expect(
        where.conversationId === 'conversation-1' ||
          where.id === 'conversation-1',
      ).toBe(true);
    }
  });
});

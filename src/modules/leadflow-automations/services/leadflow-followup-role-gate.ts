import { IsNull, Not, type Repository } from 'typeorm';
import type { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import type { InboxMessageEntity } from '../../inbox/entities/inbox-message.entity';
import type { LeadFlowAgentEntity } from '../../leadflow-agents/entities/leadflow-agent.entity';
import { LeadFlowAgentType } from '../../leadflow-agents/enums/leadflow-agent-type.enum';

/**
 * Support answers whoever asked and does not chase silence (D27): no follow-up
 * is armed nor delivered for a conversation a Support agent attends.
 */
export async function isAttendedBySupport(
  repositories: {
    agents: Repository<LeadFlowAgentEntity>;
    messages: Repository<InboxMessageEntity>;
  },
  conversation: Pick<
    InboxConversationEntity,
    'id' | 'tenantId' | 'workspaceId' | 'assignedAgentId'
  >,
): Promise<boolean> {
  const scope = {
    tenantId: conversation.tenantId,
    workspaceId: conversation.workspaceId,
  };
  // With no agent assigned the channel binding still picks one to answer, and
  // the last agent reply says which.
  const agentId =
    conversation.assignedAgentId ??
    (
      await repositories.messages.findOne({
        select: { id: true, senderAgentId: true },
        where: {
          ...scope,
          conversationId: conversation.id,
          direction: 'outbound',
          senderAgentId: Not(IsNull()),
        },
        order: { occurredAt: 'DESC' },
      })
    )?.senderAgentId;
  if (!agentId) return false;
  const agent = await repositories.agents.findOne({
    select: { id: true, type: true },
    where: { ...scope, id: agentId },
  });
  return agent?.type === LeadFlowAgentType.Support;
}

import { ConflictException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import {
  isAutomatedContactSuppressed,
  isAwaitingRelevantContent,
} from './inbound-solicitation.state';
import { isInboxContactBlocked } from './inbox-contact-block';
import {
  hasLeadFlowOutboundOptOut,
  LEADFLOW_COMMERCIAL_REFUSAL_REASON,
} from './leadflow-contact-opt-out';
import { hasLeadFlowOutreachStopped } from './leadflow-outreach-stop';

export const LEADFLOW_OUTREACH_BLOCKED = 'leadflow_outreach_blocked';

/** Whether no unsolicited follow-up may reach this conversation. */
export function isLeadFlowOutreachBlocked(
  conversation: Pick<
    InboxConversationEntity,
    | 'metadata'
    | 'qualificationStatus'
    | 'qualificationReason'
    | 'ownershipState'
    | 'status'
  >,
): boolean {
  return (
    hasLeadFlowOutreachStopped(conversation) ||
    hasLeadFlowOutboundOptOut(conversation) ||
    isAutomatedContactSuppressed(conversation) ||
    isAwaitingRelevantContent(conversation) ||
    conversation.qualificationReason === LEADFLOW_COMMERCIAL_REFUSAL_REASON ||
    conversation.ownershipState === 'closed' ||
    ['resolved', 'closed', 'archived'].includes(conversation.status)
  );
}

/**
 * Last gate before the provider call of a follow-up.
 *
 * Ingestion and the agent decision write the conversation under a row lock, so
 * reading it under a shared lock orders this send against them: a refusal,
 * handoff, proposed close or opt-out committed first is seen here. The lock is
 * not held during the provider call.
 *
 * `automated` also blocks a conversation a person has taken over; a person
 * sending a pending follow-up may be that person.
 */
export async function assertLeadFlowOutreachDispatchable(
  dataSource: DataSource,
  target: {
    tenantId: string;
    workspaceId: string;
    conversationIds: string[];
    automated: boolean;
  },
): Promise<void> {
  await dataSource.transaction(async (manager) => {
    for (const id of new Set(target.conversationIds)) {
      const conversation = await manager
        .getRepository(InboxConversationEntity)
        .findOne({
          where: {
            id,
            tenantId: target.tenantId,
            workspaceId: target.workspaceId,
          },
          lock: { mode: 'pessimistic_read' },
        });
      if (
        !conversation ||
        isLeadFlowOutreachBlocked(conversation) ||
        (await isInboxContactBlocked(manager, conversation)) ||
        (target.automated &&
          ['handoff_requested', 'human_active'].includes(
            conversation.ownershipState,
          ))
      ) {
        throw new ConflictException(LEADFLOW_OUTREACH_BLOCKED);
      }
    }
  });
}

/**
 * Last gate of a transactional notice (order or reservation status). It may
 * leave while a person attends and on a finished thread, never to a blocked,
 * opted-out or spam contact.
 */
export async function assertLeadFlowTransactionalDispatchable(
  dataSource: DataSource,
  target: {
    tenantId: string;
    workspaceId: string;
    conversationIds: string[];
  },
): Promise<void> {
  await dataSource.transaction(async (manager) => {
    for (const id of new Set(target.conversationIds)) {
      const conversation = await manager
        .getRepository(InboxConversationEntity)
        .findOne({
          where: {
            id,
            tenantId: target.tenantId,
            workspaceId: target.workspaceId,
          },
          lock: { mode: 'pessimistic_read' },
        });
      if (
        !conversation ||
        hasLeadFlowOutboundOptOut(conversation) ||
        isAutomatedContactSuppressed(conversation) ||
        (await isInboxContactBlocked(manager, conversation))
      ) {
        throw new ConflictException(LEADFLOW_OUTREACH_BLOCKED);
      }
    }
  });
}

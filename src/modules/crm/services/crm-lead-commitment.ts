import { EntityManager, In, IsNull, MoreThan, Not, Raw } from 'typeorm';
import { ScheduledItemEntity } from '../../appointments/entities/scheduled-item.entity';
import { InboxConversationEventEntity } from '../../inbox/entities/inbox-conversation-event.entity';
import type { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import { FULFILLMENT_OPEN_STATUSES } from '../catalog/fulfillment-status.catalog';
import { CrmOpportunityEntity } from '../entities/crm-opportunity.entity';

/** Agenda types that are a commitment with the lead, not an internal to-do. */
const COMMITMENT_TYPES = ['event', 'meeting', 'call'];
const ENDED_STATUSES = ['canceled', 'completed', 'no_show', 'missed'];

/**
 * §11.3: a lead with a future commitment, or whose conversation was handed to a
 * person, is never marked lost by the server.
 */
export async function hasProtectedLeadCommitment(
  manager: EntityManager,
  conversation: InboxConversationEntity,
): Promise<boolean> {
  const { tenantId, workspaceId, id } = conversation;
  const handedOff = await manager
    .getRepository(InboxConversationEventEntity)
    .exists({
      where: {
        tenantId,
        workspaceId,
        conversationId: id,
        eventType: 'ownership_request_handoff',
      },
    });
  if (handedOff) return true;
  return hasFutureLeadCommitment(manager, conversation);
}

/** An order or reservation still under way on a card of this conversation. */
async function hasOpenFulfillment(
  manager: EntityManager,
  conversation: InboxConversationEntity,
): Promise<boolean> {
  const { tenantId, workspaceId, id, opportunityId } = conversation;
  const links = [
    { inboxConversationId: id },
    ...(opportunityId ? [{ id: opportunityId }] : []),
  ];
  return manager.getRepository(CrmOpportunityEntity).exists({
    where: links.map((link) => ({
      ...link,
      tenantId,
      workspaceId,
      status: In(['open', 'won']),
      deletedAt: IsNull(),
      businessContext: Raw(
        (alias) =>
          `${alias} -> 'fulfillment' ->> 'status' IN (:...openFulfillment)`,
        { openFulfillment: FULFILLMENT_OPEN_STATUSES },
      ),
    })),
  });
}

/**
 * Something still to happen with this lead: an order or reservation under way,
 * or an agenda commitment.
 */
export async function hasFutureLeadCommitment(
  manager: EntityManager,
  conversation: InboxConversationEntity,
): Promise<boolean> {
  const { tenantId, workspaceId, id, contactId, opportunityId } = conversation;
  if (await hasOpenFulfillment(manager, conversation)) return true;

  // A link to this conversation or card is already this company's. A contact
  // may be shared, so that one is also narrowed to the company.
  const links = [
    { sourceConversationId: id },
    ...(opportunityId ? [{ sourceOpportunityId: opportunityId }] : []),
    ...(contactId
      ? [
          {
            contactId,
            agencyClientId: conversation.agencyClientId ?? IsNull(),
            companyContextId: conversation.companyContextId ?? IsNull(),
          },
        ]
      : []),
  ];
  const now = new Date();
  return manager.getRepository(ScheduledItemEntity).exists({
    where: links.flatMap((link) =>
      (['startAt', 'dueAt'] as const).map((column) => ({
        ...link,
        tenantId,
        workspaceId,
        type: In(COMMITMENT_TYPES),
        status: Not(In(ENDED_STATUSES)),
        deletedAt: IsNull(),
        [column]: MoreThan(now),
      })),
    ),
  });
}

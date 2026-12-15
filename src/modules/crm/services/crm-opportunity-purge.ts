import { ConflictException, NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { archiveLinkedActivities } from '../../activities/services/activity-archive';
import { ActivityEntityType } from '../../activities/enums';
import { InboxConversationEventEntity } from '../../inbox/entities/inbox-conversation-event.entity';
import { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import { isInboxContactBlocked } from '../../inbox/services/inbox-contact-block';
import { CrmOpportunityEntity } from '../entities/crm-opportunity.entity';

type PurgeTarget = { id: string; tenantId: string; workspaceId: string };

/** Rows that only describe the card and leave with it. */
const OWNED_TABLES = [
  'crm_opportunity_tags',
  'crm_lead_score_states',
  'google_ads_conversion_uploads',
];
/** Append-only ledgers: their triggers refuse a DELETE outside replica mode. */
const LEDGER_TABLES = ['crm_opportunity_events', 'crm_lead_score_snapshots'];
/** Records with a life of their own: they stay and lose the link. */
const LINKS: Array<[table: string, column: string]> = [
  ['inbox_conversations', 'opportunity_id'],
  ['form_submissions', 'opportunity_id'],
  ['scheduled_items', 'source_opportunity_id'],
];

/**
 * Permanently deletes the card of a blocked contact, with its history (D24).
 * There is no undo. The messages of the conversation are not touched.
 *
 * Refused, and nothing changes, when the card is not only that contact's to
 * lose: won, copied into another card, or shared with a conversation that is
 * not blocked. Must run inside a transaction.
 */
export async function purgeBlockedContactOpportunity(
  manager: EntityManager,
  target: PurgeTarget,
  actorUserId: string | null,
): Promise<void> {
  const { id, tenantId, workspaceId } = target;
  const scope = { tenantId, workspaceId };
  const params = [tenantId, workspaceId, id];

  // Conversations before the card, the order the agent runtime locks in.
  const conversations = await manager
    .getRepository(InboxConversationEntity)
    .createQueryBuilder('conversation')
    .where('conversation.tenant_id = :tenantId', { tenantId })
    .andWhere('conversation.workspace_id = :workspaceId', { workspaceId })
    .andWhere(
      `(conversation.opportunity_id = :id OR conversation.id = (
        SELECT card.inbox_conversation_id FROM crm_opportunities AS card
        WHERE card.tenant_id = :tenantId AND card.workspace_id = :workspaceId
          AND card.id = :id))`,
      { id },
    )
    .setLock('pessimistic_write')
    .getMany();
  const opportunity = await manager
    .getRepository(CrmOpportunityEntity)
    .findOne({
      where: { id, ...scope },
      lock: { mode: 'pessimistic_write' },
    });
  if (!opportunity) throw new NotFoundException('CRM opportunity not found.');

  let blocked = conversations.length > 0;
  for (const conversation of conversations) {
    blocked &&= await isInboxContactBlocked(manager, conversation);
  }
  if (!blocked) {
    throw new ConflictException(
      'crm_opportunity_purge_requires_blocked_contact',
    );
  }
  if (opportunity.status === 'won') {
    throw new ConflictException('crm_opportunity_purge_won');
  }
  const copies: unknown[] = await manager.query(
    `SELECT 1 FROM crm_opportunities
     WHERE tenant_id = $1 AND workspace_id = $2 AND source_opportunity_id = $3
     LIMIT 1`,
    params,
  );
  if (copies.length) {
    throw new ConflictException('crm_opportunity_purge_has_copies');
  }

  await archiveLinkedActivities(
    manager,
    opportunity,
    ActivityEntityType.CrmOpportunity,
    ActivityEntityType.SalesOpportunity,
  );
  await manager.query(
    `DELETE FROM agency_activity_links
     WHERE tenant_id = $1 AND workspace_id = $2 AND entity_id = $3
       AND entity_type IN ($4, $5)`,
    [
      ...params,
      ActivityEntityType.CrmOpportunity,
      ActivityEntityType.SalesOpportunity,
    ],
  );
  for (const [table, column] of LINKS) {
    await manager.query(
      `UPDATE ${table} SET ${column} = NULL
       WHERE tenant_id = $1 AND workspace_id = $2 AND ${column} = $3`,
      params,
    );
  }
  // A survey about nothing else cannot exist without its subject.
  await manager.query(
    `DELETE FROM leadflow_csat_responses
     WHERE tenant_id = $1 AND workspace_id = $2 AND opportunity_id = $3
       AND contact_id IS NULL AND conversation_id IS NULL
       AND appointment_id IS NULL`,
    params,
  );
  await manager.query(
    `UPDATE leadflow_csat_responses SET opportunity_id = NULL
     WHERE tenant_id = $1 AND workspace_id = $2 AND opportunity_id = $3`,
    params,
  );
  for (const table of OWNED_TABLES) {
    await manager.query(
      `DELETE FROM ${table}
       WHERE tenant_id = $1 AND workspace_id = $2 AND opportunity_id = $3`,
      params,
    );
  }

  // Replica mode also skips foreign keys, so it covers only the two ledgers.
  // A role without the privilege fails here and the whole delete rolls back.
  await manager.query(`SET LOCAL session_replication_role = replica`);
  for (const table of LEDGER_TABLES) {
    await manager.query(
      `DELETE FROM ${table}
       WHERE tenant_id = $1 AND workspace_id = $2 AND opportunity_id = $3`,
      params,
    );
  }
  await manager.query(`SET LOCAL session_replication_role = origin`);

  await manager.query(
    `DELETE FROM crm_opportunities
     WHERE tenant_id = $1 AND workspace_id = $2 AND id = $3`,
    params,
  );

  for (const conversation of conversations) {
    await manager.getRepository(InboxConversationEventEntity).save({
      ...scope,
      conversationId: conversation.id,
      eventType: 'conversation_opportunity_deleted',
      actorType: actorUserId ? 'user' : 'system',
      actorUserId,
      payload: { opportunityId: id },
    });
  }
}

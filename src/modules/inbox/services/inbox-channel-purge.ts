import type { EntityManager } from 'typeorm';

export type InboxChannelPurgeScope = {
  tenantId: string;
  workspaceId: string;
  channelId: string;
};

/** Children of a conversation, in delete order. */
const CONVERSATION_CHILDREN = [
  'inbox_agent_decisions',
  'inbox_processing_batches',
  'inbox_meta_operations',
  'inbox_governed_actions',
  'inbox_attribution_observations',
  'inbox_media_assets',
  'inbox_messages',
  'inbox_conversation_participants',
  'inbox_conversation_events',
  'leadflow_csat_responses',
];

/** Rows keyed by the channel itself, conversation or not. */
const CHANNEL_CHILDREN = [
  'inbox_comment_agent_actions',
  'inbox_comments',
  'inbox_comment_contents',
  'inbox_channel_contact_identities',
  'inbox_attribution_observations',
  'inbox_meta_operations',
  'inbox_processing_batches',
  'inbox_media_assets',
  'inbox_messages',
  'inbox_webhook_logs',
  'inbox_channel_lifecycle_requests',
];

/**
 * Erases a channel as if it had never been connected: the channel row, its
 * conversations, messages, attachments, comments and logs. CRM contacts, leads,
 * opportunities and agenda items stay, only losing the link to the deleted
 * conversation. Anonymized intelligence facts are not keyed by channel.
 *
 * Returns the private storage keys to remove once the transaction commits.
 */
export async function purgeInboxChannel(
  manager: EntityManager,
  { tenantId, workspaceId, channelId }: InboxChannelPurgeScope,
): Promise<string[]> {
  const params = [tenantId, workspaceId, channelId];
  const scoped = 'tenant_id = $1 AND workspace_id = $2';
  const conversations = `SELECT id FROM inbox_conversations WHERE ${scoped} AND channel_id = $3`;

  const media: Array<{ object_key: string }> = await manager.query(
    `SELECT object_key FROM inbox_media_assets
     WHERE ${scoped} AND object_key IS NOT NULL
       AND (channel_id = $3 OR conversation_id IN (${conversations}))`,
    params,
  );

  await manager.query(
    `UPDATE crm_opportunities SET inbox_conversation_id = NULL
     WHERE ${scoped} AND inbox_conversation_id IN (${conversations})`,
    params,
  );
  await manager.query(
    `UPDATE scheduled_items SET source_conversation_id = NULL
     WHERE ${scoped} AND source_conversation_id IN (${conversations})`,
    params,
  );
  await manager.query(
    `DELETE FROM inbox_media_derivatives WHERE ${scoped} AND media_asset_id IN (
       SELECT id FROM inbox_media_assets
       WHERE ${scoped} AND (channel_id = $3 OR conversation_id IN (${conversations})))`,
    params,
  );
  for (const table of CONVERSATION_CHILDREN) {
    await manager.query(
      `DELETE FROM ${table} WHERE ${scoped} AND conversation_id IN (${conversations})`,
      params,
    );
  }
  for (const table of CHANNEL_CHILDREN) {
    await manager.query(
      `DELETE FROM ${table} WHERE ${scoped} AND channel_id = $3`,
      params,
    );
  }
  await manager.query(
    `DELETE FROM leadflow_agent_channel_bindings
     WHERE ${scoped} AND (external_ref = $3::text OR config->>'channelId' = $3::text)`,
    params,
  );
  await manager.query(
    `DELETE FROM inbox_conversations WHERE ${scoped} AND channel_id = $3`,
    params,
  );
  await manager.query(
    `DELETE FROM inbox_channels WHERE ${scoped} AND id = $3`,
    params,
  );

  return media.map((row) => row.object_key);
}

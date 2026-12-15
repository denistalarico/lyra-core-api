import { ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import {
  identifyIgnoredInboxContact,
  readIgnoredInboxContacts,
} from './ignored-inbox-contacts';

/**
 * A blocked contact (§8B.4) is an entry of `inbox_settings.ignored_contacts`,
 * per company and channel: nothing is received from it and nothing is sent to
 * it. The old `metadata.blocked` flag of a conversation is only read, so what
 * was marked before stays blocked until someone unblocks it.
 */
export const INBOX_CONTACT_BLOCKED = 'inbox_contact_blocked';

export type BlockableConversation = Pick<
  InboxConversationEntity,
  | 'tenantId'
  | 'workspaceId'
  | 'agencyClientId'
  | 'companyContextId'
  | 'scopeKind'
  | 'source'
  | 'externalThreadId'
  | 'metadata'
>;

/** Null on channels that have no identity to block, such as webchat. */
export function inboxContactKey(
  conversation: Pick<InboxConversationEntity, 'source' | 'externalThreadId'>,
): string | null {
  return (
    identifyIgnoredInboxContact(
      conversation.source,
      conversation.externalThreadId,
    )?.key ?? null
  );
}

export async function isInboxContactBlocked(
  manager: EntityManager,
  conversation: BlockableConversation,
): Promise<boolean> {
  const key = inboxContactKey(conversation);
  if (!key) return false;
  if (conversation.metadata?.blocked === true) return true;
  return Object.hasOwn(
    await readIgnoredInboxContacts(manager, conversation),
    key,
  );
}

export async function assertInboxContactNotBlocked(
  manager: EntityManager,
  conversation: BlockableConversation,
): Promise<void> {
  if (await isInboxContactBlocked(manager, conversation)) {
    throw new ConflictException(INBOX_CONTACT_BLOCKED);
  }
}

/** SQL twin of {@link inboxContactKey}, over the `conversation` alias. */
export const CONVERSATION_CONTACT_KEY_SQL = `CASE
  WHEN conversation.source IN ('whatsapp', 'sms')
       AND btrim(conversation.external_thread_id) ~ '^[+]?[0-9(). -]+$'
    THEN conversation.source || ':' || regexp_replace(conversation.external_thread_id, '[^0-9]', '', 'g')
  WHEN conversation.source IN ('instagram', 'facebook_messenger')
       AND btrim(conversation.external_thread_id) LIKE (conversation.source || ':%')
    THEN btrim(conversation.external_thread_id)
END`;

/** SQL twin of {@link isInboxContactBlocked}. Never NULL, so it can be negated. */
export const CONVERSATION_BLOCKED_SQL = `(EXISTS (
  SELECT 1 FROM inbox_settings AS settings
  WHERE settings.tenant_id = conversation.tenant_id
    AND settings.workspace_id = conversation.workspace_id
    AND settings.scope_kind = conversation.scope_kind
    AND settings.agency_client_id IS NOT DISTINCT FROM conversation.agency_client_id
    AND settings.company_context_id IS NOT DISTINCT FROM conversation.company_context_id
    AND jsonb_exists(settings.ignored_contacts, ${CONVERSATION_CONTACT_KEY_SQL})
) OR (
  COALESCE(conversation.metadata ->> 'blocked', '') = 'true'
  AND (${CONVERSATION_CONTACT_KEY_SQL}) IS NOT NULL
))`;

/** Hidden from the list until the contact writes again (D22). */
export const CONVERSATION_HIDDEN_SQL = `COALESCE(conversation.metadata ->> 'hiddenAt', '') <> ''`;

export function revealInboxConversation(
  conversation: Pick<InboxConversationEntity, 'metadata'>,
): void {
  if (!conversation.metadata?.hiddenAt) return;
  const metadata = { ...conversation.metadata };
  delete metadata.hiddenAt;
  delete metadata.hiddenBy;
  conversation.metadata = metadata;
}

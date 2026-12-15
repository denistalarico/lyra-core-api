import { createHash } from 'node:crypto';
import { Between, EntityManager, IsNull, Raw } from 'typeorm';
import { ContactEntity } from '../../../contacts/entities/contact.entity';
import { ContactMethodEntity } from '../../../contacts/entities/contact-method.entity';
import { CrmOpportunityEntity } from '../../../crm/entities/crm-opportunity.entity';
import { ContactRelationship } from '../../../leadflow-agents/catalog/contact-relationship.catalog';
import { InboxChannelContactIdentityEntity } from '../../entities/inbox-channel-contact-identity.entity';
import { InboxChannelEntity } from '../../entities/inbox-channel.entity';
import { InboxConversationEntity } from '../../entities/inbox-conversation.entity';
import { InboxMessageEntity } from '../../entities/inbox-message.entity';
import type { ContactRelationshipResolver } from '../../services/contact-relationship.resolver';
import {
  loopFingerprint,
  LOOP_MIN_MESSAGES,
  LOOP_WINDOW_MS,
  matchAutoAttendant,
  matchFirstInbound,
  type InboundSolicitationMatch,
} from '../../services/inbound-solicitation.catalog';
import { readInboundFilter } from '../../services/inbound-solicitation.state';
import { resolveCanonicalIdentity } from '../../services/inbox-governed-action.worker';
import { readAttributionObservation } from '../types/inbound-attribution-observation';
import type { NormalizedInboundMessage } from '../types/normalized-inbound-message';

const SCREENED_CHANNELS = [
  'whatsapp',
  'sms',
  'instagram',
  'facebook_messenger',
];

interface ScreenInput {
  input: NormalizedInboundMessage;
  channel: InboxChannelEntity;
  /** Null on the first inbound of the thread. */
  conversation: InboxConversationEntity | null;
  occurredAt: Date;
  contactRelationshipResolver?: ContactRelationshipResolver;
  /** The agent's message filter; absent = on, with no company expressions. */
  filter?: { enabled: boolean; expressions: string[] };
}

/** An ad or referral click: "I want the offer from the ad" is a lead. */
export function hasAdReferral(input: NormalizedInboundMessage): boolean {
  return (
    input.metadata?.referralTrusted === true ||
    Boolean(readAttributionObservation(input.metadata))
  );
}

/**
 * Decides whether an inbound is obviously unsolicited. The first inbound of a
 * thread gets every rule; later ones only the loop guard, so a conversation
 * that already proved legitimate is never reclassified as spam.
 *
 * The cheap text rules run first; who the sender is only gets looked up when a
 * rule matched.
 */
export async function screenInboundSolicitation(
  manager: EntityManager,
  screen: ScreenInput,
): Promise<InboundSolicitationMatch | null> {
  const { input, conversation } = screen;
  if (!SCREENED_CHANNELS.includes(input.channelType)) return null;
  if (readInboundFilter(conversation)?.trustedAt) return null;

  // The loop guard stays on with the filter off: it stops two bots talking.
  const match = conversation
    ? ((await matchAttendant(manager, screen, conversation)) ??
      (await matchLoop(manager, screen, conversation)))
    : screen.filter?.enabled === false
      ? null
      : matchFirstInbound({
          channelType: input.channelType,
          senderId: input.externalThreadId,
          content: input.content,
          expressions: screen.filter?.expressions,
        });
  if (!match) return null;
  return (await hasKnownRelationship(manager, screen)) ? null : match;
}

async function matchAttendant(
  manager: EntityManager,
  { input }: ScreenInput,
  conversation: InboxConversationEntity,
): Promise<InboundSolicitationMatch | null> {
  const match = matchAutoAttendant(input.content);
  if (!match) return null;
  const openCard = await manager.getRepository(CrmOpportunityEntity).findOne({
    select: { id: true },
    where: {
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      inboxConversationId: conversation.id,
      status: 'open',
      deletedAt: IsNull(),
    },
  });
  return openCard ? null : match;
}

async function matchLoop(
  manager: EntityManager,
  { input, occurredAt }: ScreenInput,
  conversation: InboxConversationEntity,
): Promise<InboundSolicitationMatch | null> {
  const fingerprint =
    input.messageType === 'text' ? loopFingerprint(input.content) : null;
  if (!fingerprint) return null;
  const recent = await manager.getRepository(InboxMessageEntity).find({
    select: { id: true, content: true },
    where: {
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      conversationId: conversation.id,
      direction: 'inbound',
      // Bounded on both ends: a webhook that arrives late must not count the
      // messages sent after it.
      occurredAt: Between(
        new Date(occurredAt.getTime() - LOOP_WINDOW_MS),
        occurredAt,
      ),
    },
    order: { occurredAt: 'DESC' },
    take: 20,
  });
  // The message being screened is not saved yet.
  const repeats = recent.filter(
    (message) => loopFingerprint(message.content) === fingerprint,
  ).length;
  return repeats + 1 >= LOOP_MIN_MESSAGES
    ? { kind: 'automated', signal: 'repeated_loop' }
    : null;
}

/**
 * A first contact nothing vouches for: the model classifies it (layer 2). Only
 * asked for a new thread.
 */
export async function isInboundScreeningCandidate(
  manager: EntityManager,
  screen: ScreenInput,
): Promise<boolean> {
  return (
    !screen.conversation &&
    SCREENED_CHANNELS.includes(screen.input.channelType) &&
    !(await hasKnownRelationship(manager, screen))
  );
}

/** §8B.3 bypass: any sign that this is a relationship, not a blast. */
async function hasKnownRelationship(
  manager: EntityManager,
  screen: ScreenInput,
): Promise<boolean> {
  const { input, conversation } = screen;
  if (hasAdReferral(input)) return true;
  if (conversation) {
    if (
      ['human_active', 'handoff_requested'].includes(
        conversation.ownershipState,
      )
    ) {
      return true;
    }
    // A person of the company wrote here. The agent's own replies do not
    // count: a loop between two bots is made of them.
    const human = await manager.getRepository(InboxMessageEntity).findOne({
      select: { id: true },
      where: (['user', 'external'] as const).map((senderType) => ({
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        conversationId: conversation.id,
        direction: 'outbound' as const,
        senderType,
      })),
    });
    if (human) return true;
    if (await isCustomer(manager, screen, conversation.contactId)) return true;
  } else if (
    (await hasChannelIdentity(manager, input)) ||
    (await isSavedContact(manager, input))
  ) {
    return true;
  }
  return isTrustedSender(manager, screen);
}

async function isCustomer(
  manager: EntityManager,
  { input, contactRelationshipResolver }: ScreenInput,
  contactId: string | null,
): Promise<boolean> {
  if (!contactId || !contactRelationshipResolver) return false;
  return (
    (await contactRelationshipResolver.resolve(manager, {
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      contactId,
      isInternalUser: false,
      qualificationStatus: 'pending',
    })) === ContactRelationship.Customer
  );
}

/** The sender was already linked to a contact on this channel. */
async function hasChannelIdentity(
  manager: EntityManager,
  input: NormalizedInboundMessage,
): Promise<boolean> {
  let identity: string;
  try {
    identity = resolveCanonicalIdentity(
      input.channelType,
      input.externalThreadId,
    ).identity;
  } catch {
    return false;
  }
  return Boolean(
    await manager.getRepository(InboxChannelContactIdentityEntity).findOneBy({
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      channelId: input.channelId,
      externalIdentityHash: createHash('sha256').update(identity).digest('hex'),
    }),
  );
}

/**
 * A contact the business already had before this message. Only asked for a new
 * thread: later on, a contact may be one this very conversation created.
 * Phones are compared by their last 8 digits, which survive the country code
 * and the Brazilian ninth digit. Messenger only has the channel identity above.
 */
async function isSavedContact(
  manager: EntityManager,
  input: NormalizedInboundMessage,
): Promise<boolean> {
  let condition: string;
  let value: string;
  if (input.channelType === 'whatsapp' || input.channelType === 'sms') {
    const digits = (input.sender.phone ?? input.externalThreadId).replace(
      /\D/g,
      '',
    );
    if (digits.length < 8) return false;
    condition =
      "method.type IN ('phone', 'whatsapp') AND right(regexp_replace(method.value, '\\D', '', 'g'), 8) = :value";
    value = digits.slice(-8);
  } else if (input.channelType === 'instagram' && input.sender.username) {
    value = input.sender.username.trim().replace(/^@/, '').toLowerCase();
    if (!value) return false;
    condition =
      "method.type = 'instagram' AND lower(regexp_replace(method.value, '^@', '')) = :value";
  } else {
    return false;
  }
  const contact = await manager
    .getRepository(ContactEntity)
    .createQueryBuilder('contact')
    .innerJoin(
      ContactMethodEntity,
      'method',
      'method.contact_id = contact.id AND method.tenant_id = contact.tenant_id AND method.workspace_id = contact.workspace_id',
    )
    .where('contact.tenant_id = :tenantId', { tenantId: input.tenantId })
    .andWhere('contact.workspace_id = :workspaceId', {
      workspaceId: input.workspaceId,
    })
    .andWhere(condition, { value })
    .getOne();
  return Boolean(contact);
}

/** Someone already answered "not spam" for this sender in this company. */
async function isTrustedSender(
  manager: EntityManager,
  { input, channel }: ScreenInput,
): Promise<boolean> {
  const trusted = await manager.getRepository(InboxConversationEntity).findOne({
    select: { id: true },
    where: {
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      agencyClientId: channel.agencyClientId ?? IsNull(),
      companyContextId: channel.companyContextId ?? IsNull(),
      scopeKind: channel.scopeKind,
      externalThreadId: input.externalThreadId,
      metadata: Raw(
        (column) => `${column} -> 'inboundFilter' ->> 'trustedAt' IS NOT NULL`,
      ),
    },
  });
  return Boolean(trusted);
}

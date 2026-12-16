import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { ContactEntity } from '../../contacts/entities/contact.entity';
import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import { InboxConversationEventEntity } from '../entities/inbox-conversation-event.entity';
import { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import { resolveInboxCompanyScope } from '../inbox-company-scope';
import { InboxSettingsService } from '../inbox-settings.service';
import { InboxService } from '../inbox.service';
import { identifyIgnoredInboxContact, type IgnoredInboxContact } from './ignored-inbox-contacts';
import {
  CONVERSATION_CONTACT_KEY_SQL,
  inboxContactKey,
  isInboxContactBlocked,
  revealInboxConversation,
} from './inbox-contact-block';
import { cancelPendingInboxBatches } from './inbox-debounce';

/** Ownership reason of the AI pause that unblocking undoes. */
const BLOCK_REASON = 'contact_blocked';
/** Card marker the CRM reads to tag an opportunity of a blocked contact. */
const CARD_KEY = 'contactBlockedAt';

type BlockedContactDetails = IgnoredInboxContact & {
  name: string | null;
  contactId: string | null;
  hasOpportunity: boolean;
};

/** Ocultar and Bloquear (§8B.4). */
@Injectable()
export class InboxContactBlockService {
  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly inboxService: InboxService,
    private readonly settingsService: InboxSettingsService,
  ) {}

  async describe(ctx: RequestContext, id: string) {
    const conversation = await this.inboxService.getConversation(ctx, id);
    return this.view(conversation);
  }

  async listBlockedContacts(ctx: RequestContext): Promise<BlockedContactDetails[]> {
    const ignored = await this.settingsService.listIgnoredContacts(ctx);
    const contacts = new Map<string, BlockedContactDetails>(
      ignored.map((contact) => [contact.key, {
        ...contact, name: null, contactId: null, hasOpportunity: false,
      }]),
    );
    const rows = await this.scopedConversations(this.dataSource.manager, ctx)
      .leftJoin(ContactEntity, 'contact', `contact.id = conversation.contact_id
        AND contact.tenant_id = conversation.tenant_id
        AND contact.workspace_id = conversation.workspace_id
        AND (
          (conversation.scope_kind = 'agency' AND NOT EXISTS (
            SELECT 1 FROM leadflow_contact_companies AS ownership WHERE ownership.contact_id = contact.id
          ))
          OR (conversation.scope_kind = 'company' AND EXISTS (
            SELECT 1 FROM leadflow_contact_companies AS ownership
            WHERE ownership.contact_id = contact.id
              AND ownership.tenant_id = conversation.tenant_id
              AND ownership.workspace_id = conversation.workspace_id
              AND ownership.agency_client_id = conversation.agency_client_id
              AND ownership.company_context_id = conversation.company_context_id
              AND ownership.scope_kind = 'company'
          ))
        )`)
      .select('conversation.source', 'source')
      .addSelect('conversation.external_thread_id', 'externalThreadId')
      .addSelect('conversation.title', 'title')
      .addSelect(`COALESCE(
        NULLIF(btrim(conversation.metadata ->> 'username'), ''),
        NULLIF(btrim(conversation.metadata ->> 'handle'), ''),
        NULLIF(btrim(conversation.metadata ->> 'profileUsername'), ''),
        NULLIF(btrim(conversation.metadata ->> 'instagramUsername'), '')
      )`, 'username')
      .addSelect("NULLIF(btrim(conversation.metadata ->> 'contactName'), '')", 'inboxContactName')
      .addSelect('contact.id', 'contactId')
      .addSelect('contact.display_name', 'contactName')
      .addSelect(`EXISTS (
        SELECT 1 FROM crm_opportunities AS opportunity
        WHERE opportunity.tenant_id = conversation.tenant_id
          AND opportunity.workspace_id = conversation.workspace_id
          AND opportunity.scope_kind = conversation.scope_kind
          AND opportunity.agency_client_id IS NOT DISTINCT FROM conversation.agency_client_id
          AND opportunity.company_context_id IS NOT DISTINCT FROM conversation.company_context_id
          AND opportunity.deleted_at IS NULL
          AND (opportunity.id = conversation.opportunity_id
            OR opportunity.inbox_conversation_id = conversation.id
            OR opportunity.contact_id = contact.id)
      )`, 'hasOpportunity')
      .andWhere(`(${CONVERSATION_CONTACT_KEY_SQL} = ANY(:keys)
        OR conversation.metadata @> '{"blocked": true}'::jsonb)`, {
        keys: ignored.map(({ key }) => key),
      })
      .orderBy('conversation.updated_at', 'DESC')
      .addOrderBy('conversation.id', 'DESC')
      .getRawMany<{
        source: string;
        externalThreadId: string | null;
        title: string | null;
        username: string | null;
        inboxContactName: string | null;
        contactId: string | null;
        contactName: string | null;
        hasOpportunity: boolean;
      }>();

    const ambiguousContacts = new Set<string>();
    for (const row of rows) {
      const handle = row.username?.trim().replace(/^@+/, '');
      const identity = identifyIgnoredInboxContact(
        row.source, row.externalThreadId, handle ? `@${handle}` : null,
      );
      if (!identity) continue;
      const contact = contacts.get(identity.key) ?? {
        ...identity, name: null, contactId: null, hasOpportunity: false,
      };
      if (row.contactId && contact.contactId && contact.contactId !== row.contactId) {
        ambiguousContacts.add(identity.key);
      }
      contact.contactId ??= row.contactId;
      const title = row.title?.trim();
      contact.name ??= row.contactName?.trim() || row.inboxContactName ||
        (title && !/^(?:@|instagram:|facebook_messenger:|\+?[\d(). -]+$)/i.test(title) ? title : null);
      contact.hasOpportunity ||= row.hasOpportunity;
      if (!contact.label.startsWith('@') && identity.label.startsWith('@')) {
        contact.label = identity.label;
      }
      contacts.set(contact.key, contact);
    }
    for (const key of ambiguousContacts) contacts.get(key)!.contactId = null;
    return [...contacts.values()].sort(
      (a, b) => a.channel.localeCompare(b.channel) || (a.name ?? a.label).localeCompare(b.name ?? b.label),
    );
  }

  async block(ctx: RequestContext, id: string) {
    const conversation = await this.load(ctx, id);
    const username = conversation.metadata?.username;
    await this.blockContact(
      ctx,
      conversation.source,
      conversation.externalThreadId,
      typeof username === 'string' && username.trim()
        ? `@${username.trim().replace(/^@/, '')}`
        : conversation.title,
    );
    return this.view(await this.load(ctx, id));
  }

  /** Also the entry of the settings screen, where only a number may be known. */
  async blockContact(
    ctx: RequestContext,
    channel: string,
    externalThreadId: string | null,
    label?: string | null,
  ) {
    const contact = identifyIgnoredInboxContact(
      channel,
      externalThreadId,
      label,
    );
    if (!contact) {
      throw new BadRequestException(
        'Este canal não permite bloquear o contato. Use Ocultar.',
      );
    }
    const contacts = await this.settingsService.ignoreContact(
      ctx,
      channel,
      externalThreadId,
      label,
    );
    await this.forEachConversation(ctx, contact.key, (manager, conversation) =>
      this.silence(manager, ctx, conversation),
    );
    return contacts;
  }

  async unblock(ctx: RequestContext, id: string) {
    const conversation = await this.load(ctx, id);
    const key = inboxContactKey(conversation);
    if (key) await this.unblockContact(ctx, key);
    return this.view(await this.load(ctx, id));
  }

  async unblockContact(ctx: RequestContext, key: string) {
    const contacts = await this.settingsService.removeIgnoredContact(ctx, key);
    await this.forEachConversation(ctx, key, (manager, conversation) =>
      this.restore(manager, ctx, conversation),
    );
    return contacts;
  }

  async hide(ctx: RequestContext, id: string) {
    return this.mutate(ctx, id, 'conversation_hidden', (conversation) => {
      conversation.metadata = {
        ...(conversation.metadata ?? {}),
        hiddenAt: new Date().toISOString(),
        hiddenBy: ctx.userId ?? null,
      };
    });
  }

  async unhide(ctx: RequestContext, id: string) {
    return this.mutate(
      ctx,
      id,
      'conversation_unhidden',
      revealInboxConversation,
    );
  }

  private load(ctx: RequestContext, id: string) {
    return this.inboxService.getConversation(ctx, id, {
      enrichProfile: false,
    });
  }

  private async view(conversation: InboxConversationEntity) {
    return {
      ...conversation,
      blocked: await isInboxContactBlocked(
        this.dataSource.manager,
        conversation,
      ),
    };
  }

  private async mutate(
    ctx: RequestContext,
    id: string,
    eventType: string,
    change: (conversation: InboxConversationEntity) => void,
  ) {
    const scoped = await this.load(ctx, id);
    return this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(InboxConversationEntity);
      const conversation = await repository.findOneOrFail({
        where: {
          id: scoped.id,
          tenantId: scoped.tenantId,
          workspaceId: scoped.workspaceId,
        },
        lock: { mode: 'pessimistic_write' },
      });
      change(conversation);
      const saved = await repository.save(conversation);
      await this.record(manager, ctx, saved, eventType);
      return saved;
    });
  }

  /** Every conversation of the contact in the company of the request. */
  private async forEachConversation(
    ctx: RequestContext,
    key: string,
    apply: (
      manager: EntityManager,
      conversation: InboxConversationEntity,
    ) => Promise<void>,
  ) {
    await this.dataSource.transaction(async (manager) => {
      const conversations = await this.scopedConversations(manager, ctx)
        .andWhere(`${CONVERSATION_CONTACT_KEY_SQL} = :contactKey`, {
          contactKey: key,
        })
        .setLock('pessimistic_write')
        .getMany();
      for (const conversation of conversations) {
        await apply(manager, conversation);
      }
    });
  }

  private scopedConversations(manager: EntityManager, ctx: RequestContext) {
    const scope = resolveInboxCompanyScope(ctx);
    return manager.getRepository(InboxConversationEntity)
      .createQueryBuilder('conversation')
      .where('conversation.tenant_id = :tenantId AND conversation.workspace_id = :workspaceId', scope)
      .andWhere('conversation.scope_kind = :scopeKind', { scopeKind: scope.scopeKind })
      .andWhere('conversation.agency_client_id IS NOT DISTINCT FROM :agencyClientId', {
        agencyClientId: scope.agencyClientId,
      })
      .andWhere('conversation.company_context_id IS NOT DISTINCT FROM :companyContextId', {
        companyContextId: scope.companyContextId,
      });
  }

  private async silence(
    manager: EntityManager,
    ctx: RequestContext,
    conversation: InboxConversationEntity,
  ) {
    await cancelPendingInboxBatches(manager, conversation, BLOCK_REASON);
    const metadata = { ...(conversation.metadata ?? {}) };
    delete metadata.blocked;
    delete metadata.blockedAt;
    delete metadata.blockedBy;
    conversation.metadata = metadata;
    // The version bump makes a decision already in flight stale.
    if (conversation.ownershipState === 'ai_active') {
      conversation.ownershipState = 'paused';
      conversation.ownershipReason = BLOCK_REASON;
      conversation.ownershipVersion += 1;
      conversation.ownershipChangedAt = new Date();
      conversation.aiEnabled = false;
    }
    await manager.getRepository(InboxConversationEntity).save(conversation);
    await this.markCard(manager, conversation, true);
    await this.record(manager, ctx, conversation, 'conversation_blocked');
  }

  private async restore(
    manager: EntityManager,
    ctx: RequestContext,
    conversation: InboxConversationEntity,
  ) {
    const metadata = { ...(conversation.metadata ?? {}) };
    delete metadata.blocked;
    delete metadata.blockedAt;
    delete metadata.blockedBy;
    conversation.metadata = metadata;
    revealInboxConversation(conversation);
    if (
      conversation.ownershipState === 'paused' &&
      conversation.ownershipReason === BLOCK_REASON
    ) {
      conversation.ownershipState = 'ai_active';
      conversation.ownershipReason = 'contact_unblocked';
      conversation.ownershipVersion += 1;
      conversation.ownershipChangedAt = new Date();
      conversation.aiEnabled = true;
    }
    await manager.getRepository(InboxConversationEntity).save(conversation);
    await this.markCard(manager, conversation, false);
    await this.record(manager, ctx, conversation, 'conversation_unblocked');
  }

  /** An update by expression: the card keeps its version and other metadata. */
  private async markCard(
    manager: EntityManager,
    conversation: InboxConversationEntity,
    blocked: boolean,
  ) {
    if (!conversation.opportunityId) return;
    await manager.getRepository(CrmOpportunityEntity).update(
      {
        id: conversation.opportunityId,
        tenantId: conversation.tenantId,
        workspaceId: conversation.workspaceId,
      },
      {
        metadata: () =>
          blocked
            ? `COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('${CARD_KEY}', now())`
            : `metadata - '${CARD_KEY}'`,
      },
    );
  }

  private async record(
    manager: EntityManager,
    ctx: RequestContext,
    conversation: InboxConversationEntity,
    eventType: string,
  ) {
    await manager.getRepository(InboxConversationEventEntity).save({
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      conversationId: conversation.id,
      eventType,
      actorType: ctx.userId ? 'user' : 'system',
      actorUserId: ctx.userId ?? null,
      payload: {},
    });
  }
}

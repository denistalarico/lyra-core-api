import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import type { CompanyAwareScope } from '../../common/context/company-aware-scope';
import {
  NotificationActorType,
  NotificationInterestReason,
  NotificationProductKey,
} from '../notifications/enums';
import { NotificationEventProcessorService } from '../notifications/services';
import type { NotificationClientAudience } from '../notifications/types';
import { type SocialApprovalRequestEntity } from './entities';
import {
  ClientApprovalNotifierRegistry,
  type ClientApprovalNotificationType,
} from './client-approval-notifier.port';
import {
  ClientConversationCardRegistry,
  type ApprovalDecisionRecord,
} from './client-conversation-card.port';
import {
  SocialApprovalSettingsService,
  type EffectiveSocialApprovalSettings,
} from './social-approval-settings.service';
import { TeamChatApprovalCardRegistry } from './team-chat-approval-card.port';

export type ApprovalNotificationAudience = 'agency' | 'client';

/**
 * AR5 entrega 8 — whether a context left an event on for an audience. An
 * absent key means on, so a context with no configuration keeps today's
 * behaviour. This is the agency's switch for the context; each person's own
 * preferences are still applied by the notifications core.
 */
export function approvalNotificationEnabled(
  events: Record<string, unknown> | null | undefined,
  event: string,
  audience: ApprovalNotificationAudience,
): boolean {
  const value = events?.[event];
  if (typeof value === 'boolean') return value;
  if (value && typeof value === 'object') {
    const flag = (value as Record<string, unknown>)[audience];
    if (typeof flag === 'boolean') return flag;
  }
  return true;
}

export type SocialApprovalNotificationType =
  | 'awaiting_client'
  | 'changes_requested'
  | 'approved'
  | 'superseded'
  | 'client_edited';

/**
 * NTF-C1 §10 — the client-facing wording of each event, carried over from
 * AP3's email renderer so migrating the pipeline does not change what the
 * customer reads.
 *
 * Plain text, not HTML: the body now travels through the shared notification
 * row, which feeds the in-app feed, the realtime payload and the push
 * notification as well as the email. AP3's `<strong>` markup belonged to a
 * renderer that was the only consumer. Rich email returns in NTF-C2 (§62).
 *
 * Note what is absent from `agency_reply`: the operator's name and the comment
 * text. AP4 §25/§31 keeps both out of any transport — the notification says
 * that something was said and sends the person to read it in session.
 */
const CLIENT_COPY: Record<
  ClientApprovalNotificationType,
  { title: string; body: (approval: SocialApprovalRequestEntity) => string }
> = {
  awaiting_client: {
    title: 'Uma aprovação aguarda você',
    body: (approval) =>
      `${approval.title} (${approval.subjectVersionLabel}) foi enviado para a sua aprovação.`,
  },
  superseded: {
    title: 'Uma nova versão substituiu esta',
    body: (approval) =>
      `${approval.title} (${approval.subjectVersionLabel}) foi substituído por uma versão mais recente.`,
  },
  cancelled: {
    title: 'Uma aprovação foi cancelada',
    body: (approval) =>
      `${approval.title} (${approval.subjectVersionLabel}) não precisa mais da sua avaliação.`,
  },
  agency_reply: {
    title: 'A agência respondeu',
    body: (approval) =>
      `A agência respondeu sobre ${approval.title} (${approval.subjectVersionLabel}).`,
  },
};

/**
 * The shared notification processor owns catalog validation, delivery and its
 * source-event idempotency for the **Agency** audience.
 *
 * AP3 adds the client audience without duplicating the taxonomy (§48): the
 * same transitions publish here, and this one publisher fans out to the two
 * channels that actually exist — the shared Agency stack for the requester,
 * and the Client Area email channel for eligible memberships. Agency
 * notifications are unchanged; nothing is sent twice to the same person,
 * because the two audiences are disjoint by construction (an Agency operator
 * cannot hold a Client Area membership).
 */
@Injectable()
export class SocialApprovalNotificationPublisher {
  private readonly logger = new Logger(
    SocialApprovalNotificationPublisher.name,
  );

  constructor(
    private readonly notifications: NotificationEventProcessorService,
    /**
     * NTF-C1 §48 — a registry, not an injection token.
     *
     * This parameter was `@Optional() @Inject(CLIENT_APPROVAL_NOTIFIER)` and
     * it silently resolved to `undefined` in production for the whole life of
     * AP3, because the token was bound by a module other than the one
     * declaring this provider. See the port's header and
     * `ap3-client-notifier-wiring.spec.ts`.
     */
    @Optional()
    private readonly clientNotifications?: ClientApprovalNotifierRegistry,
    /**
     * CCOM2 §7 — the conversation timeline, as a third audience of the same
     * single fan-out point (CCOM0 §27).
     *
     * A registry rather than an optional token: a token bound by the join
     * module would not be in this provider's resolution context and would
     * silently inject `undefined` (see the port's note). The registry is
     * provided by this module, so it always resolves; whether it holds an
     * implementation is what says if the surface is wired.
     */
    @Optional()
    private readonly conversationCards?: ClientConversationCardRegistry,
    /** AR5 — optional only for specs that build this publisher by hand. */
    @Optional()
    private readonly teamChatCards?: TeamChatApprovalCardRegistry,
    @Optional()
    private readonly settings?: SocialApprovalSettingsService,
    /** 2026-12-03 — reads the content's planned date for the decision line. */
    @Optional()
    @InjectDataSource('agency')
    private readonly agencyDb?: DataSource,
  ) {}

  /** The planned date of the piece's content item, or null. Never throws. */
  private async plannedDateOf(
    approval: SocialApprovalRequestEntity,
  ): Promise<string | null> {
    if (!this.agencyDb || !approval.stepId) return null;
    try {
      const rows = await this.agencyDb.query<{ planned_date: string | null }[]>(
        `SELECT to_char(item.planned_date, 'YYYY-MM-DD') AS planned_date
           FROM social_approval_steps step
           JOIN social_approval_pieces piece ON piece.id = step.piece_id AND piece.kind = 'content_item'
           JOIN social_content_items item ON item.id = piece.source_id
          WHERE step.id = $1 AND step.tenant_id = $2 AND step.workspace_id = $3`,
        [approval.stepId, approval.tenantId, approval.workspaceId],
      );
      return rows[0]?.planned_date ?? null;
    } catch {
      return null;
    }
  }

  /**
   * AR5 — the context's configuration, or null when it cannot be read. Null
   * behaves as "no row" (everything on): a fan-out failure may never fail the
   * transition that already committed.
   */
  private async settingsFor(
    approval: SocialApprovalRequestEntity,
  ): Promise<EffectiveSocialApprovalSettings | null> {
    if (!this.settings) return null;
    try {
      return await this.settings.get({
        tenantId: approval.tenantId,
        workspaceId: approval.workspaceId,
        agencyClientId: approval.agencyClientId,
        companyContextId: approval.companyContextId,
      } as CompanyAwareScope);
    } catch (error) {
      this.logger.warn(
        `Failed to read approval settings for ${approval.id}: ${
          error instanceof Error ? error.message : 'unknown_error'
        }`,
      );
      return null;
    }
  }

  async publish(
    type: SocialApprovalNotificationType,
    approval: SocialApprovalRequestEntity,
    actorUserId: string | null,
  ): Promise<void> {
    const settings = await this.settingsFor(approval);
    await Promise.all([
      this.publishToAgency(type, approval, actorUserId, settings),
      this.publishToConversation(type, approval, settings),
    ]);
  }

  /**
   * AR5 — a request entered the internal stage: the designated approvers hear
   * about it (D-17) and the configured channel gets the card (D-07, R-20).
   * `sentEventId` keeps a second round of one request from colliding with the
   * first, since the request id alone does not change between them.
   */
  async publishInternalReview(
    approval: SocialApprovalRequestEntity,
    actorUserId: string | null,
    sentEventId: string | null,
  ): Promise<void> {
    const settings = await this.settingsFor(approval);
    const key = approval.batchId
      ? `batch:${approval.batchId}`
      : `${approval.id}:${sentEventId ?? approval.updatedAt?.toISOString()}`;
    const eventId = `social.approval.awaiting_internal_review:${key}`;
    await Promise.all([
      this.notifyInternalApprovers(approval, actorUserId, settings, eventId),
      this.publishToTeamChat(approval, settings, eventId),
    ]);
  }

  private async notifyInternalApprovers(
    approval: SocialApprovalRequestEntity,
    actorUserId: string | null,
    settings: EffectiveSocialApprovalSettings | null,
    eventId: string,
  ): Promise<void> {
    if (!settings || !this.settings) return;
    if (
      !approvalNotificationEnabled(
        settings.notificationEvents,
        'awaiting_internal_review',
        'agency',
      )
    )
      return;
    try {
      const userIds = await this.settings.internalApproverRecipients(
        {
          tenantId: approval.tenantId,
          workspaceId: approval.workspaceId,
        } as CompanyAwareScope,
        settings,
      );
      if (userIds.length === 0) return;
      const title = approval.batchId
        ? 'Lote aguardando aprovação interna'
        : 'Aprovação interna pendente';
      await this.notifications.process({
        eventId,
        eventType: 'social.approval.awaiting_internal_review',
        tenantId: approval.tenantId,
        workspaceId: approval.workspaceId,
        productKey: NotificationProductKey.SOCIAL,
        moduleKey: 'approvals',
        actorType: actorUserId
          ? NotificationActorType.USER
          : NotificationActorType.SYSTEM,
        actorUserId,
        resourceType: 'social_approval_request',
        resourceId: approval.id,
        occurredAt: (approval.updatedAt ?? new Date()).toISOString(),
        recipients: userIds.map((userId) => ({
          userId,
          interestReason: NotificationInterestReason.APPROVER,
        })),
        payload: {
          title,
          body: approval.batchId
            ? 'Um lote de peças aguarda a sua aprovação interna.'
            : `${approval.title} (${approval.subjectVersionLabel}): ${title}.`,
          actionUrl: approval.batchId
            ? '/social/approvals'
            : `/social/approvals?approvalId=${encodeURIComponent(approval.id)}`,
          approvalId: approval.id,
          subjectType: approval.subjectType,
          subjectTitle: approval.title,
          subjectVersionLabel: approval.subjectVersionLabel,
          status: approval.status,
          companyContextId: approval.companyContextId,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to notify internal approvers for ${approval.id}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  private async publishToTeamChat(
    approval: SocialApprovalRequestEntity,
    settings: EffectiveSocialApprovalSettings | null,
    dedupeKey: string,
  ): Promise<void> {
    const channelId = settings?.teamChatChannelId;
    const cards = this.teamChatCards?.get();
    if (!channelId || !cards) return;
    try {
      await cards.publishCard({ approval, channelId, dedupeKey });
    } catch (error) {
      this.logger.error(
        `Failed to post Team Chat card for ${approval.id}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * AR5 entregas 2 e 6 — one decision, written down where people follow it.
   *
   * The conversation only ever hears about what the client may know: a client
   * decision, or the override D-15 shows them as "Aprovado pela agência". An
   * internal decision stays out of it. The Team Chat is the Agency's own room
   * and gets every decision that has a card to answer.
   */
  async publishDecisionRecord(
    approval: SocialApprovalRequestEntity,
    record: ApprovalDecisionRecord,
  ): Promise<void> {
    const settings = await this.settingsFor(approval);
    const conversation = this.conversationCards?.get();
    const teamChat = this.teamChatCards?.get();
    const clientVisible =
      Boolean(approval.companyContextId && approval.sentToClientAt) &&
      (record.stage === 'client' || record.decision === 'agency_override');
    const plannedDate =
      (clientVisible && conversation) || teamChat
        ? await this.plannedDateOf(approval)
        : null;
    await Promise.all([
      conversation &&
      clientVisible &&
      settings?.registerDecisionsInConversation !== false
        ? this.quietly(approval, 'decision line', () =>
            conversation.publishDecisionLine({ approval, record, plannedDate }),
          )
        : Promise.resolve(),
      teamChat
        ? this.quietly(approval, 'Team Chat reply', () =>
            teamChat.publishDecisionReply({ approval, record, plannedDate }),
          )
        : Promise.resolve(),
    ]);
  }

  /** R-21 — every transition, whichever surface it came from. */
  async announceTeamChatCardChanged(
    approval: SocialApprovalRequestEntity,
  ): Promise<void> {
    const teamChat = this.teamChatCards?.get();
    if (!teamChat) return;
    await this.quietly(approval, 'Team Chat broadcast', () =>
      teamChat.announceCardChanged(approval),
    );
  }

  private async quietly(
    approval: SocialApprovalRequestEntity,
    what: string,
    run: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.warn(
        `Failed to publish ${what} for ${approval.id}: ${
          error instanceof Error ? error.message : 'unknown_error'
        }`,
      );
    }
  }

  /**
   * D-02: a client edit reaches the Agency, never the person who just made
   * it. The card follows the request only while it still waits on someone.
   */
  async publishClientEdited(
    approval: SocialApprovalRequestEntity,
    actorUserId: string | null,
  ): Promise<void> {
    const settings = await this.settingsFor(approval);
    await Promise.all([
      this.publishToAgency('client_edited', approval, actorUserId, settings),
      approval.status === 'awaiting_client'
        ? this.publishToConversation('awaiting_client', approval, settings)
        : Promise.resolve(),
    ]);
  }

  /**
   * A transition the Agency catalog has no event for, but the client should
   * still hear about (§49: a cancelled request they were already asked to
   * review; AP4 §24: an Agency operator's explicit client-visible reply, which
   * is a comment, not an approval-status transition, so it has no Agency
   * catalog event either). Kept separate so it cannot be mistaken for a new
   * Agency event.
   */
  async publishClientOnly(
    type: ClientApprovalNotificationType,
    approval: SocialApprovalRequestEntity,
    event?: { id: string; occurredAt: Date },
  ): Promise<void> {
    const settings = await this.settingsFor(approval);
    if (
      !approvalNotificationEnabled(settings?.notificationEvents, type, 'client')
    )
      return;
    const client = this.clientNotifications?.get();
    if (!client) {
      // §48 — a client notification that reaches nobody is now reported. The
      // predecessor of this line was an `?.` on an `undefined` token, which is
      // how AP3's client channel disappeared without a trace.
      this.logger.error(
        `Client approval notifier is not wired; ${type} for ${approval.id} reached no client recipient.`,
      );
      return;
    }
    await client.publish(type, approval, event);
  }

  /**
   * NTF-C1 §3/§27 — the client audience of an approval transition, or null.
   *
   * `awaiting_client` and `superseded` are the two the client hears about;
   * `approved` and `changes_requested` are the client's *own* decisions and
   * mailing someone about what they just did is noise, so they stay
   * Agency-only exactly as AP2/AP3 had them.
   *
   * This is now returned to the single `process()` call rather than sent down
   * a second pipeline: one notification row, two recipient surfaces, one
   * source-event id, one idempotency. That is the whole point of §3 — the
   * client stops being a parallel system and becomes an audience.
   */
  private clientAudienceFor(
    type: SocialApprovalNotificationType,
    approval: SocialApprovalRequestEntity,
  ): NotificationClientAudience | undefined {
    if (type !== 'awaiting_client' && type !== 'superseded') return undefined;
    // Nothing the client was never shown is worth telling them about — AP3's
    // rule, preserved.
    if (!approval.sentToClientAt) return undefined;
    // CS5 Closeout — the tenant's own scope has no client audience at all.
    if (!approval.companyContextId) return undefined;

    return this.clientAudience(type, approval, approval.companyContextId);
  }

  /**
   * The client audience descriptor shared by every client-facing approval
   * event, including the client-only ones (`cancelled`, `agency_reply`).
   *
   * The permission and module are the AP3 rules, unchanged: only a membership
   * whose role preset grants `client_area.approvals.view`, in a company whose
   * `approvals` module is on, is in this audience. The core re-resolves them
   * against live membership and CRM eligibility at processing time (§8/§21).
   */
  private clientAudience(
    type: ClientApprovalNotificationType,
    approval: SocialApprovalRequestEntity,
    companyContextId: string,
  ): NotificationClientAudience {
    return {
      companyContextId,
      requiredPermission: 'client_area.approvals.view',
      requiredModule: 'approvals',
      interestReason: NotificationInterestReason.APPROVER,
      // §16 — a Client Area route, never the Agency one in `payload.actionUrl`.
      actionUrl: this.isBatched(type, approval)
        ? `/client-area/companies/${encodeURIComponent(companyContextId)}/approvals`
        : `/client-area/companies/${encodeURIComponent(
            companyContextId,
          )}/approvals/${encodeURIComponent(approval.id)}`,
      title: this.isBatched(type, approval)
        ? 'Novas aprovações aguardam você'
        : CLIENT_COPY[type].title,
      body: this.isBatched(type, approval)
        ? 'Um lote de peças foi enviado para a sua aprovação.'
        : CLIENT_COPY[type].body(approval),
    };
  }

  /**
   * CCOM2 §7/§8/§9 — the conversation card.
   *
   * ONLY `awaiting_client` PUBLISHES A CARD
   * --------------------------------------
   * The card announces "there is something new for you to review", which is
   * what that one transition means. `approved` and `changes_requested` are the
   * client's own decisions and `superseded` is resolved on read by the card
   * that already exists — §30/§52 require that a decision never create a second
   * card, and the cleanest way to guarantee that is for no other transition to
   * reach this method at all. Each new revision is a *different* approval and
   * therefore its own `awaiting_client` event, which is why a replacement chain
   * still produces one card per revision (§51/§52).
   *
   * THE DEDUPE KEY IS THE EVENT'S OWN IDENTITY
   * ------------------------------------------
   * Byte-for-byte the `eventId` the Agency ledger deduplicates on, built from
   * the same `occurredAt()`. So a retried publication of one event cannot
   * produce a second card (§9/§51), and the card's idempotency cannot drift
   * from the notification's — there is one key, not two derivations of one.
   * A batch shares one key, which is what makes it one card (D-19).
   */
  private async publishToConversation(
    type: SocialApprovalNotificationType,
    approval: SocialApprovalRequestEntity,
    settings: EffectiveSocialApprovalSettings | null,
  ): Promise<void> {
    if (type !== 'awaiting_client') return;
    if (settings && !settings.sendToConversation) return;

    const cards = this.conversationCards?.get();
    if (!cards) return;

    try {
      await cards.publishApprovalCard({
        approval,
        dedupeKey: this.eventIdFor(type, approval),
      });
    } catch (error) {
      // §10 — the transition is the fact and the card is an effect; a failure
      // to post must never fail the approval. The implementation already
      // swallows its own errors, so reaching here means something unexpected.
      this.logger.error(
        `Failed to project approval card for ${approval.id}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * CCOM2 §43/§45 — tells the conversation timeline that an approval changed
   * without a conversation row being written.
   *
   * Called for a client-visible comment and for a decision. Not a notification
   * and not a card: no row is created, nothing is deduplicated, and the only
   * effect is that open timelines re-read.
   */
  async announceConversationActivity(
    approval: SocialApprovalRequestEntity,
    reason: 'comment_created' | 'decision_changed',
  ): Promise<void> {
    const cards = this.conversationCards?.get();
    if (!cards) return;
    try {
      await cards.announceApprovalActivity({ approval, reason });
    } catch (error) {
      this.logger.warn(
        `Failed to announce approval activity for ${approval.id}: ${
          error instanceof Error ? error.message : 'unknown_error'
        }`,
      );
    }
  }

  /** The event's identity, shared by the ledger and the card's dedupe key. */
  private eventIdFor(
    type: SocialApprovalNotificationType,
    approval: SocialApprovalRequestEntity,
  ): string {
    if (this.isBatched(type, approval))
      return `social.approval.${type}:batch:${approval.batchId}`;
    return `social.approval.${type}:${approval.id}:${this.occurredAt(
      type,
      approval,
    ).toISOString()}`;
  }

  /** D-19: only the announcement is grouped; decisions stay per approval. */
  private isBatched(
    type: SocialApprovalNotificationType | ClientApprovalNotificationType,
    approval: SocialApprovalRequestEntity,
  ): boolean {
    return type === 'awaiting_client' && Boolean(approval.batchId);
  }

  private async publishToAgency(
    type: SocialApprovalNotificationType,
    approval: SocialApprovalRequestEntity,
    actorUserId: string | null,
    settings: EffectiveSocialApprovalSettings | null,
  ): Promise<void> {
    const occurredAt = this.occurredAt(type, approval);
    const agencyOn = approvalNotificationEnabled(
      settings?.notificationEvents,
      type,
      'agency',
    );
    const clientAudience = approvalNotificationEnabled(
      settings?.notificationEvents,
      type,
      'client',
    )
      ? this.clientAudienceFor(type, approval)
      : undefined;
    if (!agencyOn && !clientAudience) return;
    const batched = this.isBatched(type, approval);
    // F5: a client who sent a piece is not part of the agency audience.
    const fromClient = agencyOn && (await this.isFromClient(approval));
    const recipients = !agencyOn
      ? []
      : fromClient
        ? await this.agencyApprovers(approval, settings)
        : [
            {
              userId: approval.requestedByUserId,
              interestReason: NotificationInterestReason.REQUESTER,
            },
          ];
    const clientSend = fromClient && type === 'awaiting_client';
    try {
      await this.notifications.process({
        // Shared with the conversation card's dedupe key (§9), so one event
        // cannot produce one notification and two cards.
        eventId: this.eventIdFor(type, approval),
        eventType: `social.approval.${type}`,
        tenantId: approval.tenantId,
        workspaceId: approval.workspaceId,
        productKey: NotificationProductKey.SOCIAL,
        moduleKey: 'approvals',
        actorType: actorUserId
          ? NotificationActorType.USER
          : NotificationActorType.SYSTEM,
        actorUserId,
        resourceType: 'social_approval_request',
        resourceId: approval.id,
        occurredAt: occurredAt.toISOString(),
        recipients,
        /**
         * NTF-C1 §27 — the second audience of the same event, on the same
         * notification. The core resolves who that is; this only says which
         * company, which permission and which module define the audience.
         */
        clientAudience,
        payload: {
          title: batched
            ? 'Lote aguardando cliente'
            : clientSend
              ? 'Cliente enviou uma peça para aprovação'
              : this.titleFor(type, approval),
          body: batched
            ? 'Um lote de peças foi enviado para aprovação do cliente.'
            : clientSend
              ? `${approval.title} (${approval.subjectVersionLabel}): criada pelo cliente, aguarda o aprovador da empresa.`
              : this.bodyFor(type, approval),
          actionUrl: batched
            ? '/social/approvals'
            : `/social/approvals?approvalId=${encodeURIComponent(approval.id)}`,
          approvalId: approval.id,
          subjectType: approval.subjectType,
          subjectTitle: approval.title,
          subjectVersionLabel: approval.subjectVersionLabel,
          status: approval.status,
          companyContextId: approval.companyContextId,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to publish social.approval.${type} for ${approval.id}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /** Never throws: unknown means the usual requester notification. */
  private async isFromClient(
    approval: SocialApprovalRequestEntity,
  ): Promise<boolean> {
    if (!this.agencyDb || !approval.companyContextId) return false;
    try {
      const rows = await this.agencyDb.query<unknown[]>(
        `SELECT 1 FROM client_area_memberships
          WHERE tenant_id = $1 AND company_context_id = $2 AND user_id = $3
          LIMIT 1`,
        [
          approval.tenantId,
          approval.companyContextId,
          approval.requestedByUserId,
        ],
      );
      return rows.length > 0;
    } catch {
      return false;
    }
  }

  /** The agency side of a piece the client sent: its internal approvers. */
  private async agencyApprovers(
    approval: SocialApprovalRequestEntity,
    settings: EffectiveSocialApprovalSettings | null,
  ) {
    if (!this.settings) return [];
    try {
      const userIds = await this.settings.internalApproverRecipients(
        {
          tenantId: approval.tenantId,
          workspaceId: approval.workspaceId,
        } as CompanyAwareScope,
        { internalApproverUserIds: settings?.internalApproverUserIds ?? [] },
      );
      return userIds.map((userId) => ({
        userId,
        interestReason: NotificationInterestReason.APPROVER,
      }));
    } catch (error) {
      this.logger.warn(
        `Failed to resolve agency approvers for ${approval.id}: ${
          error instanceof Error ? error.message : 'unknown_error'
        }`,
      );
      return [];
    }
  }

  private occurredAt(
    type: SocialApprovalNotificationType,
    approval: SocialApprovalRequestEntity,
  ) {
    return (
      (type === 'awaiting_client' && approval.sentToClientAt) ||
      (type === 'approved' && approval.approvedAt) ||
      (type === 'superseded' && approval.supersededAt) ||
      approval.updatedAt ||
      new Date()
    );
  }

  private titleFor(
    type: SocialApprovalNotificationType,
    approval: SocialApprovalRequestEntity,
  ) {
    const titles: Record<SocialApprovalNotificationType, string> = {
      awaiting_client: 'Aprovação aguardando cliente',
      changes_requested: 'Alterações solicitadas na aprovação',
      approved: 'Aprovação concluída',
      superseded: 'Aprovação substituída por nova revisão',
      client_edited: 'Cliente editou o texto da aprovação',
    };
    return titles[type];
  }

  private bodyFor(
    type: SocialApprovalNotificationType,
    approval: SocialApprovalRequestEntity,
  ) {
    return `${approval.title} (${approval.subjectVersionLabel}): ${this.titleFor(type, approval)}.`;
  }
}

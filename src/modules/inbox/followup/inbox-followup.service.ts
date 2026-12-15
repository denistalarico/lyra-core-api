import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import {
  AgencyUserProfileEntity,
  AgencyWorkspaceCompanySettingsEntity,
} from '../../agency/entities/agency-settings.entities';
import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import {
  readOpportunityFollowUp,
  writeOpportunityFollowUp,
  type CrmOpportunityFollowUpAttempt,
} from '../../crm/services/crm-opportunity-follow-up';
import { LeadFlowAgentEntity } from '../../leadflow-agents/entities/leadflow-agent.entity';
import { isAttendedBySupport } from '../../leadflow-automations/services/leadflow-followup-role-gate';
import { FacebookMessengerOutboundService } from '../channels/facebook-messenger/services/facebook-messenger-outbound.service';
import { InstagramOutboundService } from '../channels/instagram/services/instagram-outbound.service';
import {
  loadMetaMessagingWindow,
  type MetaMessagingWindowSource,
} from '../channels/meta/meta-messaging-window';
import { SendInboxFollowupDto } from '../dto/inbox-followup.dto';
import { InboxChannelEntity } from '../entities/inbox-channel.entity';
import { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import { InboxMessageEntity } from '../entities/inbox-message.entity';
import { inboxEntityMatchesScope } from '../inbox-company-scope';
import {
  isLeadFlowOutreachBlocked,
  LEADFLOW_OUTREACH_BLOCKED,
} from '../services/leadflow-outreach-dispatch';
import { InboxFollowupTemplatesService } from './inbox-followup-templates.service';
import {
  firstName,
  renderFollowupTemplate,
  type FollowupTemplateValues,
} from './inbox-followup-variables';

/** The pending manual step a person can send with one click. */
export type InboxPendingFollowUp = {
  stepKey: string;
  channel: string;
  expiresAt: string;
  proposedText: string | null;
};

export type InboxConversationMessagingWindow = {
  channelType: string | null;
  /** Only Instagram/Messenger: the shared window (D-IX-4). */
  standardExpiresAt: string | null;
  /** Null when the `HUMAN_AGENT` extension is switched off or does not apply. */
  humanAgentExpiresAt: string | null;
  source: MetaMessagingWindowSource | null;
  pendingFollowUp: InboxPendingFollowUp | null;
};

const MANUAL_FOLLOWUP_CHANNEL_TYPES = ['instagram', 'facebook_messenger'];

/**
 * The person's half of the assisted follow-up (IX2, D-IX-3/D-IX-9).
 *
 * Reads the window the composer shows, and sends a follow-up as a person
 * through the channel service — which is what applies ownership, the window
 * and the `HUMAN_AGENT` tag. Nothing here talks to Meta, and the UI is never
 * the barrier.
 */
@Injectable()
export class InboxFollowupService {
  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly instagram: InstagramOutboundService,
    private readonly messenger: FacebookMessengerOutboundService,
    private readonly templates: InboxFollowupTemplatesService,
  ) {}

  async getMessagingWindow(
    ctx: RequestContext,
    conversationId: string,
  ): Promise<InboxConversationMessagingWindow> {
    const conversation = await this.findConversation(ctx, conversationId);
    const channelType = await this.channelType(conversation);
    if (!channelType || !MANUAL_FOLLOWUP_CHANNEL_TYPES.includes(channelType)) {
      return {
        channelType,
        standardExpiresAt: null,
        humanAgentExpiresAt: null,
        source: null,
        pendingFollowUp: null,
      };
    }
    const window = await loadMetaMessagingWindow({
      messages: this.dataSource.getRepository(InboxMessageEntity),
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      conversationId: conversation.id,
    });
    const opportunity = await this.findOpportunity(conversation);
    const step =
      opportunity && !(await this.cadenceBlocked(conversation, opportunity))
        ? pendingAttempt(opportunity)
        : null;
    // Someone is sending it right now.
    const pending = step?.claimKey ? null : step;
    return {
      channelType,
      standardExpiresAt: window.standardExpiresAt?.toISOString() ?? null,
      humanAgentExpiresAt: window.humanAgentExpiresAt?.toISOString() ?? null,
      source: window.source,
      pendingFollowUp: pending
        ? {
            stepKey: pending.stepKey,
            channel: pending.channel,
            expiresAt: pending.expiresAt!,
            proposedText: pending.proposedText ?? null,
          }
        : null,
    };
  }

  async send(
    ctx: RequestContext,
    conversationId: string,
    dto: SendInboxFollowupDto,
  ) {
    const conversation = await this.findConversation(ctx, conversationId);
    const channelType = await this.channelType(conversation);
    const service =
      channelType === 'instagram'
        ? this.instagram
        : channelType === 'facebook_messenger'
          ? this.messenger
          : null;
    if (!service) {
      throw new BadRequestException('followup_channel_unsupported');
    }

    const source = dto.templateId
      ? (await this.templates.findUsable(ctx, dto.templateId, channelType!))
          .body
      : (dto.text ?? '');
    const opportunity = await this.findOpportunity(conversation);
    const text = renderFollowupTemplate(
      source,
      await this.variableValues(ctx, conversation, opportunity),
    );
    if (!text) throw new BadRequestException('followup_text_required');

    let pending = opportunity ? pendingAttempt(opportunity, dto.stepKey) : null;
    let claimed = false;
    // A retry of a send already recorded is replayed below without sending
    // again. A new one needs a pending step that the cadence still allows.
    const replay = await this.dataSource
      .getRepository(InboxMessageEntity)
      .findOne({
        select: { id: true },
        where: {
          tenantId: conversation.tenantId,
          workspaceId: conversation.workspaceId,
          conversationId: conversation.id,
          idempotencyKey: dto.idempotencyKey,
        },
      });
    if (!replay) {
      if (
        opportunity &&
        (await this.cadenceBlocked(conversation, opportunity))
      ) {
        throw new ConflictException(LEADFLOW_OUTREACH_BLOCKED);
      }
      if (!opportunity || !pending) {
        throw new ConflictException('followup_not_pending');
      }
      ({ pending, claimed } = await this.claimStep(
        opportunity,
        pending.stepKey,
        dto.idempotencyKey,
      ));
    }
    let result: Awaited<ReturnType<typeof service.sendFollowUpText>>;
    try {
      result = await service.sendFollowUpText({
        ctx,
        conversationId: conversation.id,
        text,
        idempotencyKey: dto.idempotencyKey,
        stepKey: dto.stepKey,
        automationId: pending?.automationId ?? null,
      });
    } catch (error) {
      if (claimed) {
        await this.releaseStep(conversation, opportunity!, dto.idempotencyKey);
      }
      throw error;
    }

    // The card is the board's state. A retry with the same key replays the
    // message without sending it again and lands here once more, so a failure
    // of this write surfaces instead of being swallowed.
    // A replay may return a send that failed: the step is still waiting then.
    if (
      opportunity &&
      pending &&
      ['sent', 'delivered', 'read'].includes(result.message.status)
    ) {
      await this.markSent(opportunity, pending);
    } else if (claimed && result.message.status === 'failed') {
      await this.releaseStep(conversation, opportunity!, dto.idempotencyKey);
    }
    return { message: result.message };
  }

  /**
   * Takes the pending step for one send, under the card's row lock, so a second
   * tab or a second person cannot send it again with another key. The card's
   * switches are read again here, right before the send.
   *
   * `claimed` is false for a concurrent request with the same key: only the one
   * that took the step may give it back.
   */
  private claimStep(
    opportunity: CrmOpportunityEntity,
    stepKey: string,
    claimKey: string,
  ): Promise<{ pending: CrmOpportunityFollowUpAttempt; claimed: boolean }> {
    return this.withLockedOpportunity(opportunity, async (card, save) => {
      if (
        card.status !== 'open' ||
        card.autonomyMode === 'manual' ||
        readOpportunityFollowUp(card).mode === 'disabled'
      ) {
        throw new ConflictException(LEADFLOW_OUTREACH_BLOCKED);
      }
      const pending = pendingAttempt(card, stepKey);
      if (!pending || (pending.claimKey && pending.claimKey !== claimKey)) {
        throw new ConflictException('followup_not_pending');
      }
      if (pending.claimKey) return { pending, claimed: false };
      await save({ ...pending, claimKey });
      return { pending, claimed: true };
    });
  }

  /**
   * Gives the step back after a send that did not happen. A message left in any
   * state but `failed` may have reached the lead, so the step stays taken.
   */
  private async releaseStep(
    conversation: InboxConversationEntity,
    opportunity: CrmOpportunityEntity,
    claimKey: string,
  ): Promise<void> {
    const message = await this.dataSource
      .getRepository(InboxMessageEntity)
      .findOne({
        select: { id: true, status: true },
        where: {
          tenantId: conversation.tenantId,
          workspaceId: conversation.workspaceId,
          conversationId: conversation.id,
          idempotencyKey: claimKey,
        },
      });
    if (message && message.status !== 'failed') return;
    await this.withLockedOpportunity(opportunity, async (card, save) => {
      const taken = readOpportunityFollowUp(card).attempts.find(
        (attempt) => attempt.claimKey === claimKey,
      );
      if (taken) await save({ ...taken, claimKey: null });
    });
  }

  private withLockedOpportunity<T>(
    opportunity: CrmOpportunityEntity,
    work: (
      card: CrmOpportunityEntity,
      save: (attempt: CrmOpportunityFollowUpAttempt) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T> {
    const scope = {
      id: opportunity.id,
      tenantId: opportunity.tenantId,
      workspaceId: opportunity.workspaceId,
    };
    return this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(CrmOpportunityEntity);
      const card = await repository.findOne({
        where: scope,
        lock: { mode: 'pessimistic_write' },
      });
      if (!card) throw new ConflictException('followup_not_pending');
      return work(card, async (attempt) => {
        writeOpportunityFollowUp(card, { attempt });
        await repository.update(scope, { metadata: card.metadata as never });
      });
    });
  }

  /** The cadence's own stops, applied to the step a person would send. */
  private async cadenceBlocked(
    conversation: InboxConversationEntity,
    opportunity: CrmOpportunityEntity,
  ): Promise<boolean> {
    return (
      isLeadFlowOutreachBlocked(conversation) ||
      opportunity.status !== 'open' ||
      opportunity.autonomyMode === 'manual' ||
      readOpportunityFollowUp(opportunity).mode === 'disabled' ||
      (await isAttendedBySupport(
        {
          agents: this.dataSource.getRepository(LeadFlowAgentEntity),
          messages: this.dataSource.getRepository(InboxMessageEntity),
        },
        conversation,
      ))
    );
  }

  private async markSent(
    opportunity: CrmOpportunityEntity,
    pending: CrmOpportunityFollowUpAttempt,
  ) {
    const repository = this.dataSource.getRepository(CrmOpportunityEntity);
    const fresh = await repository.findOne({
      where: {
        id: opportunity.id,
        tenantId: opportunity.tenantId,
        workspaceId: opportunity.workspaceId,
      },
    });
    if (!fresh) return;
    writeOpportunityFollowUp(fresh, {
      attempt: {
        stepKey: pending.stepKey,
        result: 'sent',
        channel: pending.channel,
        at: new Date().toISOString(),
        runId: pending.runId,
      },
    });
    await repository.update(
      {
        id: fresh.id,
        tenantId: fresh.tenantId,
        workspaceId: fresh.workspaceId,
      },
      { metadata: fresh.metadata as never },
    );
  }

  private async variableValues(
    ctx: RequestContext,
    conversation: InboxConversationEntity,
    opportunity: CrmOpportunityEntity | null,
  ): Promise<FollowupTemplateValues> {
    const metadata = conversation.metadata ?? {};
    const username = readString(metadata.username);
    // A name or an @ — never the scoped id (D-IX-1).
    const contactName =
      readString(opportunity?.contactName) ??
      readString(metadata.contactName) ??
      readString(metadata.senderName) ??
      (username ? `@${username.replace(/^@/, '')}` : null);
    const [profile, company] = await Promise.all([
      ctx.userId
        ? this.dataSource.getRepository(AgencyUserProfileEntity).findOne({
            where: { tenantId: conversation.tenantId, userId: ctx.userId },
            select: { userId: true, displayName: true },
          })
        : null,
      this.dataSource
        .getRepository(AgencyWorkspaceCompanySettingsEntity)
        .findOne({
          where: {
            tenantId: conversation.tenantId,
            workspaceId: conversation.workspaceId,
          },
          select: { workspaceName: true, tradeName: true, legalName: true },
        })
        .catch(() => null),
    ]);
    return {
      'contact.name': contactName,
      'contact.firstName': firstName(contactName),
      'user.firstName': firstName(profile?.displayName),
      'business.name':
        readString(company?.tradeName) ??
        readString(company?.workspaceName) ??
        readString(company?.legalName),
    };
  }

  private async findConversation(
    ctx: RequestContext,
    conversationId: string,
  ): Promise<InboxConversationEntity> {
    if (!ctx.workspaceId) {
      throw new BadRequestException('Workspace context is required.');
    }
    const conversation = await this.dataSource
      .getRepository(InboxConversationEntity)
      .findOne({
        where: {
          id: conversationId,
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      });
    if (!conversation || !inboxEntityMatchesScope(ctx, conversation)) {
      throw new NotFoundException('Inbox conversation not found.');
    }
    return conversation;
  }

  private async channelType(
    conversation: InboxConversationEntity,
  ): Promise<string | null> {
    if (!conversation.channelId) return null;
    const channel = await this.dataSource
      .getRepository(InboxChannelEntity)
      .findOne({
        where: {
          id: conversation.channelId,
          tenantId: conversation.tenantId,
          workspaceId: conversation.workspaceId,
        },
        select: { id: true, type: true },
      });
    return channel?.type ?? null;
  }

  private async findOpportunity(
    conversation: InboxConversationEntity,
  ): Promise<CrmOpportunityEntity | null> {
    const repository = this.dataSource.getRepository(CrmOpportunityEntity);
    const scope = {
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
    };
    return (
      (conversation.opportunityId
        ? await repository.findOne({
            where: { id: conversation.opportunityId, ...scope },
          })
        : null) ??
      (await repository.findOne({
        where: { inboxConversationId: conversation.id, ...scope },
        order: { createdAt: 'DESC' },
      }))
    );
  }
}

/**
 * The step a person is being asked to send: `manual_pending`, still inside its
 * window. With `stepKey`, only that step; otherwise the most recent one.
 */
function pendingAttempt(
  opportunity: CrmOpportunityEntity,
  stepKey?: string,
): CrmOpportunityFollowUpAttempt | null {
  const now = Date.now();
  const candidates = readOpportunityFollowUp(opportunity).attempts.filter(
    (attempt) =>
      attempt.result === 'manual_pending' &&
      (!stepKey || attempt.stepKey === stepKey) &&
      typeof attempt.expiresAt === 'string' &&
      new Date(attempt.expiresAt).getTime() > now,
  );
  return (
    candidates.sort(
      (a, b) => new Date(b.at).getTime() - new Date(a.at).getTime(),
    )[0] ?? null
  );
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Like } from 'typeorm';
import type { RequestContext } from '../../common/context/request-context.interface';
import { CrmOpportunityEntity } from '../crm/entities/crm-opportunity.entity';
import { CrmOpportunityCommandService } from '../crm/services/crm-opportunity-command.service';
import { writeOpportunityFollowUp } from '../crm/services/crm-opportunity-follow-up';
import { FormSubmissionEntity } from '../forms/entities/form-submission.entity';
import { FormEntity } from '../forms/entities/form.entity';
import {
  WhatsAppAutomationTemplateError,
  WhatsAppOutboundService,
} from '../inbox/channels/whatsapp/services/whatsapp-outbound.service';
import { InboxChannelEntity } from '../inbox/entities/inbox-channel.entity';
import { InboxConversationEventEntity } from '../inbox/entities/inbox-conversation-event.entity';
import { InboxConversationEntity } from '../inbox/entities/inbox-conversation.entity';
import { InboxMessageEntity } from '../inbox/entities/inbox-message.entity';
import { isInboxContactBlocked } from '../inbox/services/inbox-contact-block';
import { hasLeadFlowOutboundOptOut } from '../inbox/services/leadflow-contact-opt-out';
import { hasLeadFlowOutreachStopped } from '../inbox/services/leadflow-outreach-stop';
import { recordQualificationTransition } from '../inbox/services/qualification-transition.recorder';
import {
  FIRST_CONTACT_RECIPE_KEY,
  FIRST_CONTACT_TEMPLATE_BUTTONS,
  FIRST_CONTACT_TEMPLATE_FOOTER,
  FIRST_CONTACT_TEMPLATE_LANGUAGE,
  FIRST_CONTACT_TEMPLATE_NAME,
  firstContactParameters,
  firstContactPhone,
  phoneVariants,
  renderFirstContact,
} from '../leadflow-automations/catalog/first-contact.catalog';
import { LeadFlowAutomationEntity } from '../leadflow-automations/entities/leadflow-automation.entity';
import { LeadFlowAutomationStatus } from '../leadflow-automations/enums/leadflow-automation-status.enum';

export type FirstContactStatus = {
  /**
   * `hidden`: the card has no template option at all (not from a form, or the
   * automation is off). The others are shown beside the quick contact.
   */
  state: 'hidden' | 'ready' | 'blocked' | 'sent' | 'conversation';
  reason: string | null;
  conversationId: string | null;
  sentAt: string | null;
  /** A previous attempt that did not go through. */
  lastError: string | null;
  preview: {
    body: string;
    footer: string;
    buttons: string[];
    to: string;
    channels: Array<{ id: string; label: string }>;
  } | null;
};

const SENT = ['sent', 'delivered', 'read'];
const DAY_MS = 24 * 60 * 60 * 1_000;

type Evaluation = {
  status: FirstContactStatus;
  attempts: number;
  automationId: string | null;
  channels: InboxChannelEntity[];
  parameters: [string, string] | null;
  phone: string | null;
  conversation: InboxConversationEntity | null;
  formSubmissionId: string | null;
};

/** The key of attempt `n` for one card; its messages are the send history. */
const attemptKey = (opportunityId: string, attempt: number) =>
  `first-contact:${opportunityId}:${attempt}`;

/**
 * The first WhatsApp message to a lead who filled a form, sent by a person from
 * the card: the company's approved template, from the company's own number,
 * opening an Inbox conversation the agent takes over when the lead answers.
 *
 * The card is always loaded through the CRM with the caller's scope before it
 * reaches this service.
 */
@Injectable()
export class LeadFlowFirstContactService {
  private readonly logger = new Logger(LeadFlowFirstContactService.name);

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly whatsapp: WhatsAppOutboundService,
    private readonly crmCommands: CrmOpportunityCommandService,
  ) {}

  async status(opportunity: CrmOpportunityEntity): Promise<FirstContactStatus> {
    return (await this.evaluate(opportunity)).status;
  }

  async send(
    ctx: RequestContext,
    opportunity: CrmOpportunityEntity,
    channelId: string | undefined,
  ): Promise<FirstContactStatus> {
    const evaluation = await this.evaluate(opportunity);
    const { status, channels, parameters, phone, automationId } = evaluation;
    if (status.state !== 'ready' || !parameters || !phone || !automationId) {
      throw new ConflictException(
        status.reason ?? 'O primeiro contato já não está disponível.',
      );
    }
    const channel = channelId
      ? channels.find((item) => item.id === channelId)
      : channels.length === 1
        ? channels[0]
        : undefined;
    if (!channel) {
      throw new BadRequestException('Escolha o número de origem.');
    }

    const conversation = await this.openConversation(
      ctx,
      opportunity,
      channel,
      phone,
      evaluation.conversation,
    );
    const content = renderFirstContact(parameters);
    let waId: string | null;
    try {
      ({ waId } = await this.whatsapp.sendFirstContactTemplate({
        conversation,
        templateRef: FIRST_CONTACT_TEMPLATE_NAME,
        language: FIRST_CONTACT_TEMPLATE_LANGUAGE,
        parameters,
        content,
        automationId,
        idempotencyKey: attemptKey(opportunity.id, evaluation.attempts + 1),
      }));
    } catch (error) {
      throw new BadRequestException(sendErrorText(error));
    }

    // The message is out: from here nothing may report the send as failed.
    try {
      await this.afterSend(ctx, opportunity, conversation, waId, evaluation);
    } catch (error) {
      this.logger.error(
        `First contact of opportunity ${opportunity.id} sent but not recorded: ${(error as Error).message}`,
      );
    }
    return {
      ...status,
      state: 'sent',
      preview: null,
      lastError: null,
      conversationId: conversation.id,
      sentAt: new Date().toISOString(),
    };
  }

  private async evaluate(
    opportunity: CrmOpportunityEntity,
  ): Promise<Evaluation> {
    const result: Evaluation = {
      status: {
        state: 'hidden',
        reason: null,
        conversationId: opportunity.inboxConversationId ?? null,
        sentAt: null,
        lastError: null,
        preview: null,
      },
      attempts: 0,
      automationId: null,
      channels: [],
      parameters: null,
      phone: null,
      conversation: null,
      formSubmissionId: null,
    };
    const { status } = result;
    const block = (reason: string) => {
      status.state = 'blocked';
      status.reason = reason;
      return result;
    };

    const messages = await this.dataSource
      .getRepository(InboxMessageEntity)
      .find({
        where: {
          tenantId: opportunity.tenantId,
          workspaceId: opportunity.workspaceId,
          idempotencyKey: Like(`first-contact:${opportunity.id}:%`),
        },
        order: { occurredAt: 'DESC' },
      });
    result.attempts = messages.length;
    const sent = messages.find((message) => SENT.includes(message.status));
    if (sent) {
      status.state = 'sent';
      status.conversationId = sent.conversationId;
      status.sentAt = (sent.sentAt ?? sent.occurredAt).toISOString();
      return result;
    }
    if (messages.length)
      status.lastError =
        messages[0].status === 'failed'
          ? 'A última tentativa não foi enviada.'
          : 'A última tentativa não teve confirmação. Confira no Inbox antes de reenviar.';

    const formId = opportunity.metadata?.formId;
    if (typeof formId !== 'string') return result;

    const clientId = opportunity.agencyClientId ?? null;
    const companyId = opportunity.companyContextId ?? null;
    const scope = {
      tenantId: opportunity.tenantId,
      workspaceId: opportunity.workspaceId,
      agencyClientId: clientId ?? IsNull(),
      companyContextId: companyId ?? IsNull(),
    };
    const automation = await this.dataSource
      .getRepository(LeadFlowAutomationEntity)
      .findOne({
        where: {
          ...scope,
          recipeKey: FIRST_CONTACT_RECIPE_KEY,
          status: LeadFlowAutomationStatus.Active,
        },
      });
    if (!automation) return result;
    result.automationId = automation.id;

    if (opportunity.inboxConversationId) {
      status.state = 'conversation';
      return result;
    }
    if (opportunity.status !== 'open')
      return block('A oportunidade não está aberta.');
    if (Boolean(clientId) !== Boolean(companyId))
      return block('Esta oportunidade não está ligada a uma empresa.');

    const form = await this.dataSource.getRepository(FormEntity).findOne({
      where: {
        id: formId,
        tenantId: opportunity.tenantId,
        workspaceId: opportunity.workspaceId,
        agencyClientId: clientId ?? IsNull(),
      },
    });
    if (!form?.destination.whatsappConsent) {
      return block(
        'Marque em Formulários que este formulário avisa sobre o contato por WhatsApp.',
      );
    }

    const phone = firstContactPhone(opportunity.contactPhone);
    if (!phone) return block('A oportunidade não tem um telefone válido.');
    result.phone = phone;

    const companyName = await this.companyName(opportunity);
    if (!companyName) {
      return block(
        'Preencha o nome público da empresa nas configurações do LeadFlow.',
      );
    }

    result.channels = await this.dataSource
      .getRepository(InboxChannelEntity)
      .find({
        where: {
          ...scope,
          scopeKind: companyId ? 'company' : 'agency',
          type: 'whatsapp',
          provider: 'meta',
          status: 'active',
          connectionStatus: 'connected',
          deletedAt: IsNull(),
        },
        order: { name: 'ASC' },
      });
    if (result.channels.length === 0)
      return block('Conecte um número de WhatsApp desta empresa no LeadFlow.');

    const variants = phoneVariants(phone);
    const conversation = await this.dataSource
      .getRepository(InboxConversationEntity)
      .findOne({
        where: {
          tenantId: opportunity.tenantId,
          workspaceId: opportunity.workspaceId,
          channelId: In(result.channels.map((channel) => channel.id)),
          externalThreadId: In(variants),
        },
        order: { lastMessageAt: 'DESC' },
      });
    result.conversation = conversation;
    if (
      conversation &&
      (hasLeadFlowOutboundOptOut(conversation) ||
        hasLeadFlowOutreachStopped(conversation))
    )
      return block('Este contato pediu para não receber mensagens.');
    if (
      await isInboxContactBlocked(this.dataSource.manager, {
        ...scopeColumns(opportunity),
        source: 'whatsapp',
        externalThreadId: conversation?.externalThreadId ?? phone,
        metadata: conversation?.metadata ?? {},
      })
    )
      return block('Este contato está bloqueado.');
    if (conversation) {
      // The lead wrote in the last day: answer there, no template.
      const recent = await this.dataSource
        .getRepository(InboxMessageEntity)
        .findOne({
          where: {
            tenantId: opportunity.tenantId,
            workspaceId: opportunity.workspaceId,
            conversationId: conversation.id,
            direction: 'inbound',
          },
          order: { occurredAt: 'DESC' },
        });
      if (recent && Date.now() - recent.occurredAt.getTime() < DAY_MS) {
        status.state = 'conversation';
        status.conversationId = conversation.id;
        return result;
      }
    }

    result.parameters = firstContactParameters(
      opportunity.contactName,
      companyName,
    );
    result.formSubmissionId =
      typeof opportunity.metadata?.formSubmissionId === 'string'
        ? opportunity.metadata.formSubmissionId
        : null;
    status.state = 'ready';
    status.preview = {
      body: renderFirstContact(result.parameters),
      footer: FIRST_CONTACT_TEMPLATE_FOOTER,
      buttons: [...FIRST_CONTACT_TEMPLATE_BUTTONS],
      to: `+${phone}`,
      channels: result.channels.map((channel) => ({
        id: channel.id,
        label: channel.name,
      })),
    };
    return result;
  }

  /** The public name the company published (or drafted) in LeadFlow Settings. */
  private async companyName(
    opportunity: CrmOpportunityEntity,
  ): Promise<string | null> {
    const [row] = await this.dataSource.query<Array<{ name: string | null }>>(
      `SELECT NULLIF(btrim(
                COALESCE(company_context_published, company_context_draft)
                  -> 'identity' ->> 'publicName'), '') AS name
         FROM leadflow_client_settings
        WHERE tenant_id = $1 AND workspace_id = $2
          AND CASE WHEN $3::uuid IS NULL THEN context_type = 'agency'
                   ELSE agency_client_id = $3 AND company_context_id = $4 END
        LIMIT 1`,
      [
        opportunity.tenantId,
        opportunity.workspaceId,
        opportunity.agencyClientId ?? null,
        opportunity.companyContextId ?? null,
      ],
    );
    return row?.name ?? null;
  }

  /**
   * The thread the template goes into, born qualified and with the channel's
   * agent on, so the lead's answer is attended. Locking the card keeps two
   * clicks from opening two threads.
   */
  private openConversation(
    ctx: RequestContext,
    opportunity: CrmOpportunityEntity,
    channel: InboxChannelEntity,
    phone: string,
    known: InboxConversationEntity | null,
  ): Promise<InboxConversationEntity> {
    if (known && known.channelId === channel.id) return Promise.resolve(known);
    return this.dataSource.transaction(async (manager) => {
      await manager.getRepository(CrmOpportunityEntity).findOne({
        where: { id: opportunity.id, tenantId: opportunity.tenantId },
        lock: { mode: 'pessimistic_write' },
      });
      const repository = manager.getRepository(InboxConversationEntity);
      const existing = await repository.findOne({
        where: {
          tenantId: opportunity.tenantId,
          workspaceId: opportunity.workspaceId,
          channelId: channel.id,
          externalThreadId: In(phoneVariants(phone)),
        },
      });
      if (existing) return existing;

      const now = new Date();
      const aiActive = Boolean(channel.aiEnabled && channel.defaultAgentId);
      const conversation = await repository.save(
        repository.create({
          ...scopeColumns(opportunity),
          channelId: channel.id,
          contactId: opportunity.contactId ?? null,
          opportunityId: opportunity.id,
          externalThreadId: phone,
          title: opportunity.contactName?.trim() || phone,
          status: 'new',
          priority: 'normal',
          assignedUserId: opportunity.assignedUserId ?? null,
          assignedAgentId: aiActive ? channel.defaultAgentId : null,
          source: 'whatsapp',
          businessMode: opportunity.businessMode ?? 'general',
          unreadCount: 0,
          aiEnabled: aiActive,
          ownershipState: aiActive ? 'ai_active' : 'paused',
          ownershipVersion: 1,
          ownershipReason: 'form_first_contact',
          ownershipChangedAt: now,
          qualificationStatus: 'qualified',
          qualificationReason: 'form_first_contact',
          metadata: { provider: 'meta', channelType: 'whatsapp' },
        }),
      );
      await manager.getRepository(InboxConversationEventEntity).save({
        tenantId: conversation.tenantId,
        workspaceId: conversation.workspaceId,
        conversationId: conversation.id,
        eventType: 'conversation_created',
        actorType: 'user',
        actorUserId: ctx.userId ?? null,
        payload: { reason: 'form_first_contact' },
      });
      await recordQualificationTransition(manager, {
        conversation,
        previousStatus: 'pending',
        newStatus: 'qualified',
        reason: 'form_first_contact',
        actor: { type: 'user', userId: ctx.userId ?? null },
        occurredAt: now,
      });
      return conversation;
    });
  }

  private async afterSend(
    ctx: RequestContext,
    opportunity: CrmOpportunityEntity,
    conversation: InboxConversationEntity,
    waId: string | null,
    evaluation: Evaluation,
  ): Promise<void> {
    const conversations = this.dataSource.getRepository(
      InboxConversationEntity,
    );
    // WhatsApp may know the number without the ninth digit: the reply arrives
    // under `waId`, and has to land in this thread.
    if (waId && waId !== conversation.externalThreadId) {
      await conversations.update(
        { id: conversation.id, tenantId: conversation.tenantId },
        { externalThreadId: waId },
      );
    }
    if (!conversation.opportunityId) {
      await conversations.update(
        { id: conversation.id, tenantId: conversation.tenantId },
        { opportunityId: opportunity.id },
      );
    }

    const formAnswers = await this.formAnswers(
      opportunity,
      evaluation.formSubmissionId,
    );
    await this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(CrmOpportunityEntity);
      const card = await repository.findOne({
        where: { id: opportunity.id, tenantId: opportunity.tenantId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!card) return;
      // From the lead's answer on, the card follows the automatic cadence.
      writeOpportunityFollowUp(card, { mode: 'automatic' });
      await repository.update(card.id, {
        inboxConversationId: conversation.id,
        followMode: card.followMode,
        metadata: card.metadata as never,
        // What the lead already answered, so the agent does not ask again.
        ...(formAnswers
          ? {
              businessContext: {
                ...(card.businessContext ?? {}),
                formAnswers,
              } as never,
            }
          : {}),
        rowVersion: () => 'row_version + 1',
      });
    });
    await this.crmCommands.recordEvent(ctx, opportunity.id, {
      eventType: 'first_contact_sent',
      title: 'Primeiro contato enviado pelo WhatsApp',
      description: renderFirstContact(evaluation.parameters!),
      actor: { type: 'user', userId: ctx.userId ?? null },
      idempotencyKey: attemptKey(opportunity.id, evaluation.attempts + 1),
      metadata: { conversationId: conversation.id },
    });
  }

  private async formAnswers(
    opportunity: CrmOpportunityEntity,
    submissionId: string | null,
  ): Promise<string | null> {
    if (!submissionId) return null;
    const submission = await this.dataSource
      .getRepository(FormSubmissionEntity)
      .findOne({
        where: {
          id: submissionId,
          tenantId: opportunity.tenantId,
          workspaceId: opportunity.workspaceId,
        },
      });
    const text = submission?.normalized?.summaryLines?.join('\n').trim();
    return text ? text.slice(0, 1_000) : null;
  }
}

function scopeColumns(opportunity: CrmOpportunityEntity) {
  return {
    tenantId: opportunity.tenantId,
    workspaceId: opportunity.workspaceId,
    agencyClientId: opportunity.agencyClientId ?? null,
    companyContextId: opportunity.companyContextId ?? null,
    scopeKind: opportunity.companyContextId
      ? ('company' as const)
      : ('agency' as const),
  };
}

function sendErrorText(error: unknown): string {
  if (error instanceof WhatsAppAutomationTemplateError) {
    if (error.reason === 'language_mismatch')
      return `O modelo ${FIRST_CONTACT_TEMPLATE_NAME} precisa estar em Português (BR).`;
    if (error.reason === 'components_unsupported')
      return 'O modelo na Meta está diferente do padrão. Confira as variáveis no tutorial.';
    return `A Meta recusou o envio. Confira se o modelo ${FIRST_CONTACT_TEMPLATE_NAME} foi criado e aprovado nesta conta do WhatsApp.`;
  }
  return 'Não foi possível confirmar o envio. Confira no Inbox antes de tentar de novo.';
}

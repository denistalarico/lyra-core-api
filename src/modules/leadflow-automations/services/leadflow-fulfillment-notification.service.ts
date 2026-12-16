import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  fulfillmentStatusLabel,
  hasUncertainNotification,
  readFulfillment,
  readFulfillmentTracking,
} from '../../crm/catalog/fulfillment-status.catalog';
import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import { CrmPipelineEntity } from '../../crm/entities/crm-pipeline.entity';
import { CrmOpportunityCommandService } from '../../crm/services/crm-opportunity-command.service';
import { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import { isAutomatedContactSuppressed } from '../../inbox/services/inbound-solicitation.state';
import { isInboxContactBlocked } from '../../inbox/services/inbox-contact-block';
import { hasLeadFlowOutboundOptOut } from '../../inbox/services/leadflow-contact-opt-out';
import {
  literalOpportunityMessage,
  opportunityMessageValues,
  opportunityTemplateParameters,
  renderOpportunityMessage,
} from '../catalog/opportunity-message-variables.catalog';
import { LeadFlowAutomationEntity } from '../entities/leadflow-automation.entity';
import { LeadFlowAutomationErrorClass } from '../enums/leadflow-automation-run.enums';
import type {
  AutomationEffectRequest,
  AutomationEffectResult,
} from '../executors/automation-executor.types';
import { SendMessageExecutor } from '../executors/send-message.executor';
import { LeadFlowAutomationNotificationPublisher } from './leadflow-automation-notification.publisher';

/** Manual confirmations have no automation behind them. */
const NO_AUTOMATION_ID = '00000000-0000-0000-0000-000000000000';

const CHANNELS: Record<string, string> = {
  whatsapp: 'whatsapp',
  instagram: 'instagram_direct',
  facebook_messenger: 'facebook_messenger',
  sms: 'sms',
};

/** Longest text each channel takes. */
const TEXT_LIMITS: Record<string, number> = {
  whatsapp: 4096,
  instagram_direct: 1000,
  facebook_messenger: 2000,
  sms: 1600,
};

/** Why a message did not leave, in the words the team reads. */
const REASONS: Record<string, string> = {
  tracking_off: 'O acompanhamento está desligado neste funil.',
  status_disabled: 'Este status está desativado neste funil.',
  status_superseded: 'O status do card já mudou.',
  conversation_missing: 'O card não tem uma conversa vinculada.',
  channel_unsupported: 'O canal desta conversa não envia este aviso.',
  contact_blocked: 'O contato está bloqueado.',
  contact_opt_out: 'O contato pediu para não receber mensagens.',
  contact_spam: 'A conversa está marcada como spam.',
  variables_missing: 'Faltam dados no card para completar a mensagem.',
  already_notified: 'O cliente já foi avisado sobre este status.',
  notification_in_progress: 'O aviso deste status está sendo enviado.',
  previous_attempt_failed:
    'A tentativa anterior não foi confirmada. Confira a conversa antes de reenviar.',
  eta_missing: 'Informe o prazo previsto no card antes de avisar.',
  message_too_long: 'A mensagem passa do limite deste canal.',
  message_send_blocked: 'O estado atual da conversa bloqueou o envio.',
  message_outside_messaging_window:
    'A janela de 24 horas do canal está fechada.',
  whatsapp_template_required:
    'Fora da janela de 24 horas o WhatsApp só envia o template aprovado, com o texto configurado.',
  whatsapp_template_invalid: 'O template configurado não foi aceito.',
  whatsapp_template_language_mismatch:
    'O idioma do template não é o esperado (pt_BR).',
  whatsapp_template_components_unsupported:
    'O template tem componentes não suportados.',
  message_contact_opt_out: 'O contato pediu para não receber mensagens.',
  execution_disabled: 'O envio automático ainda não está liberado.',
  tenant_not_in_canary: 'O envio automático ainda não está liberado.',
  action_not_allowed: 'O envio automático ainda não está liberado.',
  rate_limit_reached: 'O limite de envios automáticos por hora foi atingido.',
};

const reasonLabel = (reason: string) =>
  REASONS[reason] ?? 'O envio da mensagem falhou.';

export interface FulfillmentNotificationDraft {
  status: string;
  statusLabel: string;
  /** The transition the text was written for; a newer one refuses the send. */
  statusUpdatedAt: string;
  /** An uncertain attempt exists: the person must say they checked. */
  needsConfirmation: boolean;
  /** WhatsApp past 24h sends the approved template instead of the text. */
  usesTemplateOutsideWindow: boolean;
  /** Rendered; a variable without a value stays visible as `{{…}}`. */
  text: string;
  missing: string[];
  /** Nothing the person can type gets around this one. */
  blockedReason: string | null;
  blockedMessage: string | null;
  /** Why the last attempt for this status did not leave. */
  lastFailure: string | null;
}

export interface FulfillmentNotificationOutcome {
  result: 'sent' | 'skipped' | 'failed';
  reason: string | null;
  message: string | null;
}

type Loaded = Omit<
  FulfillmentNotificationDraft,
  'lastFailure' | 'needsConfirmation' | 'usesTemplateOutsideWindow'
> & {
  channel: string | null;
  conversationId: string | null;
  templateRef: string | null;
  templateParameters: string[];
};

type Scope = {
  tenantId: string;
  workspaceId: string;
  opportunityId: string;
};

/**
 * F4B (§6.2.3): the one way an order or reservation status reaches the customer,
 * shared by the automatic path and by the "Avisar o cliente?" dialog.
 *
 * It is transactional: unlike a follow-up it may leave while a person attends
 * the conversation, but never to a blocked, opted-out or spam contact.
 */
@Injectable()
export class LeadFlowFulfillmentNotificationService {
  private readonly logger = new Logger(
    LeadFlowFulfillmentNotificationService.name,
  );

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly commands: CrmOpportunityCommandService,
    private readonly sendMessage: SendMessageExecutor,
    private readonly notifications: LeadFlowAutomationNotificationPublisher,
  ) {}

  /** What the dialog shows. No draft when the card has no status to tell. */
  async preview(
    opportunity: CrmOpportunityEntity,
  ): Promise<{ draft: FulfillmentNotificationDraft | null }> {
    const loaded = await this.load(opportunity);
    if (!loaded) return { draft: null };
    const { status, statusLabel, statusUpdatedAt, text, missing } = loaded;
    const notifications = readFulfillment(
      opportunity.businessContext,
    )?.notifications;
    const attempts =
      notifications?.filter((item) => item.status === status) ?? [];
    const blockedReason =
      loaded.blockedReason ??
      (attempts.some((item) => item.result === 'sent')
        ? 'already_notified'
        : null);
    const last = attempts.at(-1);
    const needsConfirmation =
      !blockedReason && hasUncertainNotification(notifications, status);
    return {
      draft: {
        status,
        statusLabel,
        statusUpdatedAt,
        needsConfirmation,
        usesTemplateOutsideWindow:
          loaded.channel === 'whatsapp' && Boolean(loaded.templateRef),
        text,
        missing,
        blockedReason,
        blockedMessage: blockedReason ? reasonLabel(blockedReason) : null,
        lastFailure: needsConfirmation
          ? reasonLabel('previous_attempt_failed')
          : last && last.result !== 'sent' && last.reason
            ? reasonLabel(last.reason)
            : null,
      },
    };
  }

  /** A person confirmed the message; `opportunity` was read within their scope. */
  async sendManual(
    opportunity: CrmOpportunityEntity,
    input: {
      status: string;
      statusUpdatedAt: string;
      text?: string;
      confirmRetry?: boolean;
      actorUserId: string | null;
    },
  ): Promise<FulfillmentNotificationOutcome> {
    const loaded = await this.load(opportunity, input.text);
    if (!loaded) return outcome('skipped', 'tracking_off');
    if (
      loaded.status !== input.status ||
      loaded.statusUpdatedAt !== input.statusUpdatedAt
    ) {
      return outcome('skipped', 'status_superseded');
    }
    const reason = problemOf(loaded);
    if (reason) return outcome('skipped', reason);
    return this.claimAndSend(scopeOf(opportunity), loaded, {
      origin: 'manual',
      automationId: NO_AUTOMATION_ID,
      actorUserId: input.actorUserId,
      text: input.text,
      confirmRetry: input.confirmRetry,
    });
  }

  /** The automation effect: `send_message` of the two tracking recipes. */
  async execute(
    request: AutomationEffectRequest,
  ): Promise<AutomationEffectResult> {
    const scope = requestScope(request);
    const { status, statusUpdatedAt } = request.payload;
    const opportunity = await this.find(scope);
    const loaded = opportunity ? await this.load(opportunity) : null;
    if (!loaded) return refused('tracking_off');
    // An event from an earlier visit to this status says nothing about now.
    if (
      loaded.status !== status ||
      loaded.statusUpdatedAt !== statusUpdatedAt
    ) {
      return refused('status_superseded');
    }

    const result = await this.claimAndSend(scope, loaded, {
      origin: 'auto',
      automationId: request.automationId,
      actorUserId: null,
      request,
    });
    if (result.result === 'sent') {
      return { status: 'confirmed', effectConfirmed: true, reference: null };
    }
    return result.result === 'failed'
      ? {
          status: 'failed',
          effectConfirmed: false,
          errorClass: LeadFlowAutomationErrorClass.Transient,
          errorCode: result.reason ?? 'message_send_failed',
          errorMessage: result.message ?? undefined,
          reference: null,
        }
      : refused(result.reason ?? 'message_send_blocked');
  }

  /** The gate kept an automatic message from leaving: say so on the card. */
  async recordNotSent(
    request: AutomationEffectRequest,
    reason: string,
  ): Promise<void> {
    const scope = requestScope(request);
    const { status, statusUpdatedAt } = request.payload;
    if (typeof status !== 'string' || typeof statusUpdatedAt !== 'string') {
      return;
    }
    const claim = await this.commands.claimFulfillmentNotification(scope, {
      status,
      statusUpdatedAt,
      origin: 'auto',
    });
    if ('refused' in claim) return;
    await this.commands.settleFulfillmentNotification(
      scope,
      claim.claimId,
      { result: 'skipped', reason },
      null,
    );
    // A closed gate is the expected shadow mode; a full hour is not.
    if (reason === 'rate_limit_reached') {
      await this.alertTeam(
        scope,
        claim.claimId,
        reason,
        request.automationId,
        null,
      );
    }
  }

  private async claimAndSend(
    scope: Scope,
    seen: Loaded,
    attempt: {
      origin: 'manual' | 'auto';
      automationId: string;
      actorUserId: string | null;
      request?: AutomationEffectRequest;
      text?: string;
      confirmRetry?: boolean;
    },
  ): Promise<FulfillmentNotificationOutcome> {
    const { origin, automationId, actorUserId, request } = attempt;
    const claim = await this.commands.claimFulfillmentNotification(scope, {
      status: seen.status,
      statusUpdatedAt: seen.statusUpdatedAt,
      origin,
      confirmRetry: attempt.confirmRetry,
    });
    if ('refused' in claim) return outcome('skipped', claim.refused);

    // Read again right before dispatching: the card, the funnel and the
    // contact may have changed while the claim was being taken.
    const opportunity = await this.find(scope);
    const loaded = opportunity
      ? await this.load(opportunity, attempt.text)
      : null;
    const blocked = !loaded
      ? 'tracking_off'
      : loaded.statusUpdatedAt !== seen.statusUpdatedAt
        ? 'status_superseded'
        : problemOf(loaded);
    let sent: AutomationEffectResult | null = null;
    if (loaded && !blocked) {
      try {
        sent = await this.sendMessage.execute({
          tenantId: scope.tenantId,
          workspaceId: scope.workspaceId,
          automationId,
          runId: request?.runId ?? claim.claimId,
          attemptNumber: 1,
          actionKey: 'send_message',
          correlationId: request?.correlationId ?? claim.claimId,
          idempotencyKey: `fulfillment:${claim.claimId}`,
          actorRef: actorUserId
            ? `user:${actorUserId}`
            : `automation:${automationId}`,
          policyRef: request?.policyRef ?? 'fulfillment:manual',
          payload: {
            conversationId: loaded.conversationId,
            channel: loaded.channel,
            text: loaded.text,
            templateRef: loaded.templateRef,
            templateLanguage: 'pt_BR',
            templateParameters: loaded.templateParameters,
            transactional: true,
          },
          revalidation: request?.revalidation ?? {
            contextSchemaVersion: 1,
            capturedAt: new Date().toISOString(),
            subjects: { crm_opportunity: scope.opportunityId },
            expectedVersion: null,
          },
        });
      } catch (error) {
        this.logger.error(
          `fulfillment_send_threw: ${error instanceof Error ? error.name : 'unknown'}`,
        );
      }
    }

    const result: FulfillmentNotificationOutcome['result'] = blocked
      ? 'skipped'
      : sent?.status === 'confirmed'
        ? 'sent'
        : sent?.status === 'refused'
          ? 'skipped'
          : 'failed';
    const reason =
      result === 'sent'
        ? null
        : (blocked ?? sent?.errorCode ?? 'message_send_failed');
    await this.commands.settleFulfillmentNotification(
      scope,
      claim.claimId,
      {
        result,
        reason,
        channel: loaded?.channel ?? null,
        messageId: sent?.reference ?? null,
      },
      actorUserId,
    );
    // The person sees a refusal in the dialog; a transport failure is the
    // team's to follow up either way.
    if (result === 'failed' || (result === 'skipped' && origin === 'auto')) {
      await this.alertTeam(
        scope,
        claim.claimId,
        reason ?? 'message_send_failed',
        automationId,
        actorUserId,
      );
    }
    return outcome(result, reason);
  }

  /**
   * The card and funnel owners; with neither, whoever tried to send or, on the
   * automatic path, whoever turned the automation on.
   */
  private async alertTeam(
    scope: Scope,
    claimId: string,
    reason: string,
    automationId: string,
    actorUserId: string | null,
  ): Promise<void> {
    try {
      const opportunity = await this.find(scope);
      if (!opportunity) return;
      const publish = (specificRecipientUserIds: string[]) =>
        this.notifications.publish({
          ...scope,
          idempotencyKey: `fulfillment.notice_failed:${claimId}`,
          targetUserId: null,
          notifyOpportunityOwner: true,
          notifyPipelineOwner: true,
          notifyPipelineParticipants: false,
          specificRecipientUserIds,
          channels: ['in_app', 'push'],
          cycleId: claimId,
          policyVersion: 'fulfillment-notice-v1',
          currentScore: null,
          title: 'Aviso ao cliente não enviado',
          body: '',
          actionUrl: opportunity.inboxConversationId
            ? `/leadflow/inbox?conversationId=${opportunity.inboxConversationId}`
            : '/leadflow/crm',
          alert: 'fulfillment_notice_failed',
          detail: reasonLabel(reason),
        });
      if ((await publish([]))?.status !== 'no_recipient') return;
      const fallback =
        actorUserId ??
        (
          await this.dataSource
            .getRepository(LeadFlowAutomationEntity)
            .findOne({
              where: {
                id: automationId,
                tenantId: scope.tenantId,
                workspaceId: scope.workspaceId,
              },
              select: { id: true, createdById: true },
            })
        )?.createdById;
      if (!fallback || (await publish([fallback]))?.status === 'no_recipient') {
        this.logger.warn(`fulfillment_alert_without_recipient: ${claimId}`);
      }
    } catch (error) {
      // The card already says it was not sent; the alert must not undo that.
      this.logger.warn(
        `fulfillment_alert_failed: ${error instanceof Error ? error.name : 'unknown'}`,
      );
    }
  }

  private find(scope: Scope): Promise<CrmOpportunityEntity | null> {
    return this.dataSource.getRepository(CrmOpportunityEntity).findOne({
      where: {
        id: scope.opportunityId,
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
      },
    });
  }

  private async load(
    opportunity: CrmOpportunityEntity,
    customText?: string,
  ): Promise<Loaded | null> {
    const fulfillment = readFulfillment(opportunity.businessContext);
    if (!fulfillment) return null;
    const pipeline = await this.dataSource
      .getRepository(CrmPipelineEntity)
      .findOne({
        where: {
          id: opportunity.pipelineId,
          tenantId: opportunity.tenantId,
          workspaceId: opportunity.workspaceId,
        },
      });
    const tracking = readFulfillmentTracking(pipeline?.settings);
    if (!tracking || tracking.kind !== fulfillment.kind) return null;
    const config = tracking.statuses.find(
      (item) => item.key === fulfillment.status,
    );
    if (!config) return null;

    const conversation = await this.conversation(opportunity);
    const channel = conversation
      ? (CHANNELS[conversation.source] ?? null)
      : null;
    const blockedReason = !config.enabled
      ? 'status_disabled'
      : // Required whether or not the text quotes it.
        config.requireEta && fulfillment.etaMinutes === null
        ? 'eta_missing'
        : !conversation
          ? 'conversation_missing'
          : !channel
            ? 'channel_unsupported'
            : (await isInboxContactBlocked(
                  this.dataSource.manager,
                  conversation,
                ))
              ? 'contact_blocked'
              : hasLeadFlowOutboundOptOut(conversation)
                ? 'contact_opt_out'
                : isAutomatedContactSuppressed(conversation)
                  ? 'contact_spam'
                  : null;

    const values = opportunityMessageValues({
      fulfillment,
      card: opportunity.businessContext,
      ...(await this.facts(opportunity)),
    });
    const configured = renderOpportunityMessage(config.messageTemplate, values);
    const custom = customText?.trim();
    // An edited text is no longer the approved template.
    const edited = Boolean(custom && custom !== configured.text);
    const rendered = edited ? literalOpportunityMessage(custom!) : configured;

    return {
      status: fulfillment.status,
      statusLabel: fulfillmentStatusLabel(fulfillment.kind, fulfillment.status),
      statusUpdatedAt: fulfillment.statusUpdatedAt,
      text: rendered.text,
      missing: rendered.missing,
      blockedReason,
      blockedMessage: blockedReason ? reasonLabel(blockedReason) : null,
      channel,
      conversationId: conversation?.id ?? null,
      templateRef: edited ? null : config.templateRef,
      templateParameters: edited
        ? []
        : opportunityTemplateParameters(config.messageTemplate, values),
    };
  }

  /** The card's own conversation, in the same company as the card. */
  private async conversation(
    opportunity: CrmOpportunityEntity,
  ): Promise<InboxConversationEntity | null> {
    if (!opportunity.inboxConversationId) return null;
    const conversation = await this.dataSource
      .getRepository(InboxConversationEntity)
      .findOne({
        where: {
          id: opportunity.inboxConversationId,
          tenantId: opportunity.tenantId,
          workspaceId: opportunity.workspaceId,
        },
      });
    return conversation &&
      (conversation.agencyClientId ?? null) ===
        (opportunity.agencyClientId ?? null) &&
      (conversation.companyContextId ?? null) ===
        (opportunity.companyContextId ?? null)
      ? conversation
      : null;
  }

  private async facts(opportunity: CrmOpportunityEntity) {
    const [row] = await this.dataSource.query<
      Array<{
        contact_name: string | null;
        company_name: string | null;
        company_phone: string | null;
        time_zone: string | null;
      }>
    >(
      `WITH company AS (
         SELECT COALESCE(company_context_published, company_context_draft) AS data
           FROM leadflow_client_settings
          WHERE tenant_id = $1 AND workspace_id = $2
            AND CASE WHEN $3::uuid IS NULL THEN context_type = 'agency'
                     ELSE agency_client_id = $3 AND company_context_id = $4 END
          LIMIT 1
       )
       SELECT (SELECT COALESCE(NULLIF(btrim(first_name), ''), display_name)
                 FROM contacts
                WHERE id = $5 AND tenant_id = $1) AS contact_name,
              (SELECT data -> 'identity' ->> 'publicName' FROM company) AS company_name,
              (SELECT COALESCE(NULLIF(data -> 'contact' ->> 'phone', ''),
                               data -> 'contact' ->> 'whatsapp') FROM company) AS company_phone,
              (SELECT data -> 'identity' ->> 'timezone' FROM company) AS time_zone`,
      [
        opportunity.tenantId,
        opportunity.workspaceId,
        opportunity.agencyClientId ?? null,
        opportunity.companyContextId ?? null,
        opportunity.contactId,
      ],
    );
    return {
      contactName: row?.contact_name ?? opportunity.contactName,
      companyName: row?.company_name ?? null,
      companyPhone: row?.company_phone ?? null,
      timeZone: row?.time_zone ?? null,
    };
  }
}

/** Why this text cannot leave as it is, or null. */
function problemOf(loaded: Loaded): string | null {
  if (loaded.blockedReason) return loaded.blockedReason;
  if (loaded.missing.length) return 'variables_missing';
  return loaded.text.length > (TEXT_LIMITS[loaded.channel ?? ''] ?? 1000)
    ? 'message_too_long'
    : null;
}

function scopeOf(opportunity: CrmOpportunityEntity): Scope {
  return {
    tenantId: opportunity.tenantId,
    workspaceId: opportunity.workspaceId,
    opportunityId: opportunity.id,
  };
}

function requestScope(request: AutomationEffectRequest): Scope {
  return {
    tenantId: request.tenantId,
    workspaceId: request.workspaceId,
    opportunityId: request.payload.opportunityId as string,
  };
}

function outcome(
  result: FulfillmentNotificationOutcome['result'],
  reason: string | null,
): FulfillmentNotificationOutcome {
  return { result, reason, message: reason ? reasonLabel(reason) : null };
}

function refused(errorCode: string): AutomationEffectResult {
  return {
    status: 'refused',
    effectConfirmed: false,
    errorClass: LeadFlowAutomationErrorClass.Permanent,
    errorCode,
    errorMessage: reasonLabel(errorCode),
    reference: null,
  };
}

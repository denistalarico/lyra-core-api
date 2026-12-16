import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { WhatsAppOutboundService } from '../../inbox/channels/whatsapp/services/whatsapp-outbound.service';
import { WhatsAppAutomationTemplateError } from '../../inbox/channels/whatsapp/services/whatsapp-outbound.service';
import {
  INSTAGRAM_MESSAGING_WINDOW_CLOSED,
  InstagramOutboundService,
} from '../../inbox/channels/instagram/services/instagram-outbound.service';
import {
  FACEBOOK_MESSENGER_WINDOW_CLOSED,
  FacebookMessengerOutboundService,
} from '../../inbox/channels/facebook-messenger/services/facebook-messenger-outbound.service';
import { HUMAN_AGENT_TAG_REQUIRES_HUMAN } from '../../inbox/channels/meta/meta-messaging-window';
import {
  SMS_CONTACT_OPTED_OUT,
  SmsOutboundService,
} from '../../inbox/channels/sms/sms-outbound.service';
import { LeadFlowAutomationErrorClass } from '../enums/leadflow-automation-run.enums';
import {
  LeadFlowAppointmentMessageService,
  type RenderedAppointmentMessage,
} from '../services/leadflow-appointment-message.service';
import { executorAvailability } from './automation-executors.registry';
import type {
  AutomationEffectRequest,
  AutomationEffectResult,
  AutomationExecutor,
  AutomationExecutorAvailability,
} from './automation-executor.types';

/**
 * Governed adapter from Automations to the Inbox's canonical outbound command.
 *
 * All three agenda paths converge here — the reminder timer, the confirmation
 * event and the no-show follow-up — which is why the message variables are
 * resolved at this point and nowhere else. Resolving here also means resolving
 * at send time: a reminder scheduled days in advance quotes the commitment as it
 * is when the message leaves, not as it was when it was booked.
 *
 * Dispatch is explicit per channel. Instagram and Messenger carry text only and
 * only inside their window — past it the extension is for people (D-IX-3), so
 * the refusal says "outside the window" and the follow-up records exactly that.
 * SMS (IX4) carries text with no window; it may leave from another channel's
 * conversation, through the contact's phone.
 */
@Injectable()
export class SendMessageExecutor implements AutomationExecutor {
  readonly actionKey = 'send_message';

  constructor(
    private readonly outbound: WhatsAppOutboundService,
    private readonly appointmentMessage: LeadFlowAppointmentMessageService,
    private readonly instagram: InstagramOutboundService,
    private readonly messenger: FacebookMessengerOutboundService,
    @Optional() private readonly sms?: SmsOutboundService,
  ) {}

  availability(): AutomationExecutorAvailability {
    return executorAvailability(this.actionKey);
  }

  async execute(
    request: AutomationEffectRequest,
  ): Promise<AutomationEffectResult> {
    const conversationId = stringField(request.payload.conversationId);
    if (!conversationId) return refused('message_conversation_required');
    const configuredText = nullableString(request.payload.text);
    const templateRef = nullableString(request.payload.templateRef);
    if (!configuredText && !templateRef) {
      return refused('message_content_required');
    }
    const channel = nullableString(request.payload.channel) ?? 'whatsapp';
    // Set by the follow-up cadence only; appointment messages are not chasing.
    const outreach = request.payload.outreach === true || undefined;
    // Order and reservation notices (F4B): not tied to who holds the thread.
    const transactional = request.payload.transactional === true || undefined;
    if (channel === 'instagram_direct' || channel === 'facebook_messenger') {
      return this.executeMetaSocial(request, channel, conversationId);
    }
    if (channel === 'sms') return this.executeSms(request, conversationId);
    if (channel !== 'whatsapp') {
      return refused('followup_channel_transport_unavailable');
    }

    const appointmentId = stringField(request.payload.appointmentId);
    let rendered: RenderedAppointmentMessage | null = null;
    if (appointmentId) {
      try {
        rendered = await this.appointmentMessage.render(
          {
            tenantId: request.tenantId,
            workspaceId: request.workspaceId,
            appointmentId,
            automationId: request.automationId,
          },
          configuredText,
        );
      } catch {
        // Sending the text with its variables collapsed would put a mangled
        // sentence in front of the lead, and no retry can take it back. A read
        // that failed is transient by nature, so the timer tries again.
        return {
          status: 'failed',
          effectConfirmed: false,
          errorClass: LeadFlowAutomationErrorClass.Transient,
          errorCode: 'message_variables_unavailable',
          errorMessage:
            'Os dados do compromisso não puderam ser lidos para montar a mensagem.',
          reference: null,
        };
      }
    }
    const text = rendered ? rendered.text : configuredText;

    try {
      const result = await this.outbound.sendAutomationMessage({
        tenantId: request.tenantId,
        workspaceId: request.workspaceId,
        conversationId,
        automationId: request.automationId,
        idempotencyKey: request.idempotencyKey,
        text,
        templateRef,
        templateLanguage:
          nullableString(request.payload.templateLanguage) ?? 'pt_BR',
        // The order the variables appear in the operator's own text is the
        // order the template was built in — that is what the guide on the
        // configuration screen tells them to do.
        templateParameters:
          rendered?.templateParameters ??
          stringList(request.payload.templateParameters),
        transactional,
        connectionRef: nullableString(request.payload.connectionRef),
        outreach,
      });
      return {
        status: 'confirmed',
        effectConfirmed: true,
        reference: result.message.id,
      };
    } catch (error) {
      if (error instanceof WhatsAppAutomationTemplateError) {
        return refused(
          error.reason === 'language_mismatch'
            ? 'whatsapp_template_language_mismatch'
            : error.reason === 'components_unsupported'
              ? 'whatsapp_template_components_unsupported'
              : 'whatsapp_template_invalid',
        );
      }
      if (
        error instanceof ConflictException ||
        error instanceof NotFoundException ||
        error instanceof BadRequestException
      ) {
        return refused(
          error instanceof NotFoundException
            ? 'message_conversation_not_found'
            : error instanceof ConflictException
              ? conflictCode(error)
              : 'message_channel_unavailable',
        );
      }
      return {
        status: 'failed',
        effectConfirmed: false,
        errorClass: LeadFlowAutomationErrorClass.Transient,
        errorCode: 'message_send_failed',
        errorMessage: 'O envio falhou por um erro transitório.',
        reference: null,
      };
    }
  }

  /**
   * Instagram/Messenger: free text inside the conversation the lead opened.
   * No templates exist on these channels, and an appointment message (the
   * only one with variables) is a WhatsApp recipe, so neither is attempted.
   */
  private async executeMetaSocial(
    request: AutomationEffectRequest,
    channel: 'instagram_direct' | 'facebook_messenger',
    conversationId: string,
  ): Promise<AutomationEffectResult> {
    const text = nullableString(request.payload.text);
    if (!text) return refused('message_content_required');
    const service =
      channel === 'instagram_direct' ? this.instagram : this.messenger;
    try {
      const result = await service.sendAutomationMessage({
        tenantId: request.tenantId,
        workspaceId: request.workspaceId,
        conversationId,
        automationId: request.automationId,
        idempotencyKey: request.idempotencyKey,
        text,
        connectionRef: nullableString(request.payload.connectionRef),
        outreach: request.payload.outreach === true || undefined,
        transactional: request.payload.transactional === true || undefined,
      });
      return {
        status: 'confirmed',
        effectConfirmed: true,
        reference: result.message.id,
      };
    } catch (error) {
      if (error instanceof NotFoundException) {
        return refused('message_conversation_not_found');
      }
      if (error instanceof ConflictException)
        return refused(conflictCode(error));
      if (error instanceof BadRequestException) {
        return refused('message_channel_unavailable');
      }
      return {
        status: 'failed',
        effectConfirmed: false,
        errorClass: LeadFlowAutomationErrorClass.Transient,
        errorCode: 'message_send_failed',
        errorMessage: 'O envio falhou por um erro transitório.',
        reference: null,
      };
    }
  }

  /**
   * SMS: free text, no templates and no window. The service picks the SMS
   * conversation (this one, or the contact's phone on the scope's SMS
   * channel) and refuses a contact who sent STOP.
   */
  private async executeSms(
    request: AutomationEffectRequest,
    conversationId: string,
  ): Promise<AutomationEffectResult> {
    if (!this.sms) return refused('followup_channel_transport_unavailable');
    const text = nullableString(request.payload.text);
    if (!text) return refused('message_content_required');
    try {
      const result = await this.sms.sendAutomationMessage({
        tenantId: request.tenantId,
        workspaceId: request.workspaceId,
        conversationId,
        automationId: request.automationId,
        idempotencyKey: request.idempotencyKey,
        text,
        connectionRef: nullableString(request.payload.connectionRef),
        outreach: request.payload.outreach === true || undefined,
        transactional: request.payload.transactional === true || undefined,
      });
      return {
        status: 'confirmed',
        effectConfirmed: true,
        reference: result.message.id,
      };
    } catch (error) {
      if (error instanceof NotFoundException) {
        return refused('message_conversation_not_found');
      }
      if (error instanceof ConflictException) {
        return refused(
          error.message === SMS_CONTACT_OPTED_OUT
            ? 'message_contact_opt_out'
            : conflictCode(error),
        );
      }
      if (error instanceof BadRequestException) {
        return refused('message_channel_unavailable');
      }
      return transientFailure();
    }
  }
}

function transientFailure(): AutomationEffectResult {
  return {
    status: 'failed',
    effectConfirmed: false,
    errorClass: LeadFlowAutomationErrorClass.Transient,
    errorCode: 'message_send_failed',
    errorMessage: 'O envio falhou por um erro transitório.',
    reference: null,
  };
}

function refused(errorCode: string): AutomationEffectResult {
  return {
    status: 'refused',
    effectConfirmed: false,
    errorClass: LeadFlowAutomationErrorClass.Permanent,
    errorCode,
    errorMessage: 'A mensagem automática não foi permitida no estado atual.',
    reference: null,
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function stringField(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function conflictCode(error: ConflictException): string {
  const response = error.getResponse();
  const message =
    typeof response === 'string'
      ? response
      : typeof response === 'object' && response !== null
        ? (response as Record<string, unknown>).message
        : null;
  if (
    message === 'whatsapp_template_required_outside_customer_service_window'
  ) {
    return 'whatsapp_template_required';
  }
  return message === INSTAGRAM_MESSAGING_WINDOW_CLOSED ||
    message === FACEBOOK_MESSENGER_WINDOW_CLOSED ||
    message === HUMAN_AGENT_TAG_REQUIRES_HUMAN
    ? 'message_outside_messaging_window'
    : 'message_send_blocked';
}

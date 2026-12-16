import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, MoreThan } from 'typeorm';
import { CrmOpportunityCommandService } from '../../crm/services/crm-opportunity-command.service';
import { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import { InboxMessageEntity } from '../../inbox/entities/inbox-message.entity';
import { closeConversationRecord } from '../../inbox/services/close-conversation-record';
import { hasLeadFlowOutreachStopped } from '../../inbox/services/leadflow-outreach-stop';
import { LeadFlowAutomationErrorClass } from '../enums/leadflow-automation-run.enums';
import { executorAvailability } from './automation-executors.registry';
import type {
  AutomationEffectRequest,
  AutomationEffectResult,
  AutomationExecutor,
  AutomationExecutorAvailability,
} from './automation-executor.types';

/** Somebody is on the conversation, or it has already ended. */
const NOT_WAITING_OWNERSHIP = [
  'handoff_requested',
  'human_active',
  'paused',
  'closed',
];

/**
 * Ends an unanswered follow-up cadence (§8A.5): the card goes to lost with
 * "Parou de responder" and the conversation closes, so that a lead who comes
 * back starts a clean service cycle (§8A.6).
 *
 * The silence is confirmed again under the conversation lock, and the card's
 * guards belong to the CRM command. With `dryRun` everything is checked and
 * nothing is written: `confirmed` with `effectConfirmed: false`.
 */
@Injectable()
export class MarkOpportunityLostExecutor implements AutomationExecutor {
  readonly actionKey = 'mark_opportunity_lost';

  constructor(
    @InjectDataSource('agency')
    private readonly dataSource: DataSource,
    private readonly crmCommand: CrmOpportunityCommandService,
  ) {}

  availability(): AutomationExecutorAvailability {
    return executorAvailability(this.actionKey);
  }

  async execute(
    request: AutomationEffectRequest,
  ): Promise<AutomationEffectResult> {
    const { conversationId, opportunityId, baselineAt, sentAttempts } =
      request.payload;
    const expectedVersion = request.revalidation.expectedVersion;
    if (
      typeof conversationId !== 'string' ||
      typeof opportunityId !== 'string' ||
      typeof baselineAt !== 'string' ||
      typeof sentAttempts !== 'number' ||
      expectedVersion === null
    ) {
      return refused('exhaustion_payload_invalid');
    }
    const dryRun = request.payload.dryRun === true;
    const scope = {
      tenantId: request.tenantId,
      workspaceId: request.workspaceId,
    };

    try {
      return await this.dataSource.transaction(async (manager) => {
        const conversations = manager.getRepository(InboxConversationEntity);
        const conversation = await conversations.findOne({
          where: { ...scope, id: conversationId },
          lock: { mode: 'pessimistic_write' },
        });
        if (
          !conversation ||
          NOT_WAITING_OWNERSHIP.includes(conversation.ownershipState) ||
          ['resolved', 'closed', 'archived'].includes(conversation.status) ||
          hasLeadFlowOutreachStopped(conversation)
        ) {
          return refused('conversation_not_waiting');
        }
        const replied = await manager.getRepository(InboxMessageEntity).exists({
          where: {
            ...scope,
            conversationId,
            direction: 'inbound',
            occurredAt: MoreThan(new Date(baselineAt)),
          },
        });
        if (replied) return refused('lead_replied');

        const outcome =
          await this.crmCommand.recordNoResponseLossWithinTransaction(
            manager,
            conversation,
            {
              opportunityId,
              expectedVersion,
              automationId: request.automationId,
              note: `Sem resposta após ${sentAttempts} ${
                sentAttempts === 1 ? 'tentativa' : 'tentativas'
              } de follow-up.`,
              idempotencyKey: request.idempotencyKey,
              apply: !dryRun,
            },
          );
        if (outcome === 'protected') return refused('opportunity_protected');
        if (outcome === 'eligible') {
          return {
            status: 'confirmed',
            effectConfirmed: false,
            reference: opportunityId,
          };
        }
        closeConversationRecord(
          conversation,
          'closed',
          'no_response',
          new Date(),
        );
        await conversations.save(conversation);
        return {
          status: 'confirmed',
          effectConfirmed: true,
          reference: opportunityId,
        };
      });
    } catch {
      return {
        status: 'failed',
        effectConfirmed: false,
        errorClass: LeadFlowAutomationErrorClass.Transient,
        errorCode: 'mark_lost_failed',
        errorMessage: 'A marcação de perda falhou por um erro transitório.',
        reference: null,
      };
    }
  }
}

function refused(errorCode: string): AutomationEffectResult {
  return {
    status: 'refused',
    effectConfirmed: false,
    errorClass: LeadFlowAutomationErrorClass.Permanent,
    errorCode,
    reference: null,
  };
}

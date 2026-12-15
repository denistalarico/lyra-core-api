import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import { readOpportunityFollowUp } from '../../crm/services/crm-opportunity-follow-up';
import { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import { InboxMessageEntity } from '../../inbox/entities/inbox-message.entity';
import { LeadFlowAgentEntity } from '../../leadflow-agents/entities/leadflow-agent.entity';
import { isInboxContactBlocked } from '../../inbox/services/inbox-contact-block';
import { hasLeadFlowOutreachStopped } from '../../inbox/services/leadflow-outreach-stop';
import {
  isAutomatedContactSuppressed,
  isAwaitingRelevantContent,
} from '../../inbox/services/inbound-solicitation.state';
import { LEADFLOW_COMMERCIAL_REFUSAL_REASON } from '../../inbox/services/leadflow-contact-opt-out';
import type { LeadFlowEventDeliveryEntity } from '../../leadflow-events/entities';
import { enabledFollowupSteps } from '../catalog/followup-plan.catalog';
import type { LeadFlowAutomationEntity } from '../entities';
import { LeadFlowAutomationStatus } from '../enums/leadflow-automation-status.enum';
import { SCHEDULER_RUNTIME, type SchedulerRuntime } from '../scheduler';
import { isAttendedBySupport } from './leadflow-followup-role-gate';
import { LEADFLOW_FOLLOWUP_TIMER_CONSUMER } from './leadflow-followup-timer.consumer';
import { LeadFlowAutomationTriggerMatcherService } from './leadflow-automation-trigger-matcher.service';

/**
 * Turns a real outbound message into a future idle check.
 *
 * It does not claim that the conversation is idle at scheduling time. The timer
 * consumer re-reads the latest message and emits `conversation.idle` only when
 * the same outbound is still the latest interaction and no inbound followed it.
 */
@Injectable()
export class LeadFlowFollowupIdleDetectorService {
  constructor(
    private readonly matcher: LeadFlowAutomationTriggerMatcherService,
    @Inject(SCHEDULER_RUNTIME) private readonly scheduler: SchedulerRuntime,
    @InjectRepository(InboxConversationEntity, 'agency')
    private readonly conversations: Repository<InboxConversationEntity>,
    @InjectRepository(CrmOpportunityEntity, 'agency')
    private readonly opportunities: Repository<CrmOpportunityEntity>,
    @InjectRepository(InboxMessageEntity, 'agency')
    private readonly messages: Repository<InboxMessageEntity>,
    @InjectRepository(LeadFlowAgentEntity, 'agency')
    private readonly agents: Repository<LeadFlowAgentEntity>,
  ) {}

  async observeDelivery(
    delivery: LeadFlowEventDeliveryEntity,
  ): Promise<number> {
    if (
      delivery.eventName !== 'leadflow.inbox.conversation.message.sent' ||
      delivery.aggregateType !== 'inbox_conversation'
    ) {
      return 0;
    }
    // Follow-ups schedule their own next D+N attempt after a confirmed send.
    // Observing that same system message would start a second recursive chain.
    // A person sending a pending manual step (IX2) is part of the same chain:
    // it carries the cadence's id and must not arm a new one either.
    if (
      typeof delivery.payload?.automationId === 'string' &&
      (delivery.payload.authorType === 'system' ||
        typeof delivery.payload.followUpStepKey === 'string')
    ) {
      return 0;
    }
    const baselineMessageId =
      typeof delivery.payload?.messageId === 'string'
        ? delivery.payload.messageId
        : null;
    if (!baselineMessageId) return 0;
    if (await this.outreachStopped(delivery)) return 0;

    const matches = await this.matcher.findMatchingTrigger(
      delivery.tenantId,
      delivery.workspaceId,
      'conversation.idle',
    );
    let scheduled = 0;
    for (const match of matches) {
      if (match.source.status !== LeadFlowAutomationStatus.Active) continue;
      const delayHours = idleDelayHours(match.automation);
      const fireAt = new Date(
        delivery.occurredAt.getTime() + delayHours * 60 * 60 * 1_000,
      );
      await this.scheduler.schedule({
        tenantId: delivery.tenantId,
        workspaceId: delivery.workspaceId,
        timerKey: `idle:${match.source.id}:${delivery.aggregateId}:${baselineMessageId}`,
        dedupeScope: match.source.id,
        fireAt: fireAt.toISOString(),
        purpose: 'automation_followup',
        consumerKey: LEADFLOW_FOLLOWUP_TIMER_CONSUMER,
        payload: {
          kind: 'idle_detection',
          automationId: match.source.id,
          conversationId: delivery.aggregateId,
          baselineMessageId,
          baselineAt: delivery.occurredAt.toISOString(),
          idleHours: delayHours,
        },
      });
      scheduled += 1;
    }
    return scheduled;
  }

  /**
   * Nobody is waiting on a follow-up when the lead refused, a person took over,
   * the conversation ended, a Support agent attends it or the card's follow-up
   * is off. The timer consumer
   * checks again on delivery; not arming keeps the dead timers from existing.
   */
  private async outreachStopped(
    delivery: LeadFlowEventDeliveryEntity,
  ): Promise<boolean> {
    const conversation = await this.conversations.findOne({
      where: {
        id: delivery.aggregateId,
        tenantId: delivery.tenantId,
        workspaceId: delivery.workspaceId,
      },
    });
    if (!conversation) return false;
    if (
      hasLeadFlowOutreachStopped(conversation) ||
      isAutomatedContactSuppressed(conversation) ||
      isAwaitingRelevantContent(conversation) ||
      conversation.qualificationReason === LEADFLOW_COMMERCIAL_REFUSAL_REASON ||
      conversation.ownershipState === 'closed' ||
      ['resolved', 'closed', 'archived'].includes(conversation.status) ||
      (await isInboxContactBlocked(this.conversations.manager, conversation))
    ) {
      return true;
    }
    if (
      await isAttendedBySupport(
        { agents: this.agents, messages: this.messages },
        conversation,
      )
    ) {
      return true;
    }
    // The idle event carries this card's ID when one is set on the conversation.
    const { opportunityId } = conversation;
    const candidates = await this.opportunities.find({
      where: {
        tenantId: delivery.tenantId,
        workspaceId: delivery.workspaceId,
        agencyClientId: conversation.agencyClientId ?? IsNull(),
        companyContextId: conversation.companyContextId ?? IsNull(),
        scopeKind: conversation.scopeKind,
        ...(opportunityId
          ? { id: opportunityId }
          : { inboxConversationId: conversation.id }),
      },
      select: {
        status: true,
        followMode: true,
        followMessage: true,
        metadata: true,
      },
    });
    if (candidates.length === 0) return Boolean(opportunityId);
    return !candidates.some(
      (item) =>
        item.status === 'open' &&
        readOpportunityFollowUp(item).mode !== 'disabled',
    );
  }
}

/**
 * How long the conversation must stay unanswered before the chain is armed.
 *
 * It is the first enabled attempt, not a separate field. Asking twice — once
 * for "how long without a reply" and once for "when is the first attempt" —
 * let the two disagree: a plan whose first attempt was three hours away sat
 * behind a detector that only woke a day later, and the attempt went out then.
 * `trigger.delayHours` survives as the fallback for a recipe with no plan.
 */
function idleDelayHours(automation: LeadFlowAutomationEntity): number {
  const [first] = enabledFollowupSteps(automation.messageConfig?.followupSteps);
  if (first) return first.delayMinutes / 60;
  return finitePositive(automation.triggerConfig?.delayHours, 24);
}

function finitePositive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

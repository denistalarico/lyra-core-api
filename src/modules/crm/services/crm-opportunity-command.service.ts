import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, IsNull, Raw } from 'typeorm';
import { resolveCompanyAwareScope } from '../../../common/context/company-aware-scope';
import { RequestContext } from '../../../common/context/request-context.interface';
import { ActivityEntityType } from '../../activities/enums';
import { archiveLinkedActivities } from '../../activities/services/activity-archive';
import { InboxAutonomyControlEntity } from '../../inbox/entities/inbox-autonomy-control.entity';
import { InboxDomainOutboxEntity } from '../../inbox/entities/inbox-domain-outbox.entity';
import { dispositionLossNote } from '../../inbox/runtime/agent-disposition';
import { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import {
  LEADFLOW_OUTREACH_STOPPED_METADATA_KEY,
  readLeadFlowOutreachStopped,
} from '../../inbox/services/leadflow-outreach-stop';
import {
  disableOpportunityFollowUp,
  OPPORTUNITY_FOLLOW_UP_METADATA_KEY,
  readOpportunityFollowUpStop,
  withoutFollowUpStop,
} from './crm-opportunity-follow-up';
import type { InboxMessageEntity } from '../../inbox/entities/inbox-message.entity';
import {
  isExplicitLeadFlowCommercialRefusal,
  LEADFLOW_COMMERCIAL_REFUSAL_REASON,
} from '../../inbox/services/leadflow-contact-opt-out';
import { automaticLossSource } from './crm-automatic-loss';
import {
  fulfillmentNotificationBlock,
  fulfillmentStatusLabel,
  isTerminalFulfillmentStatus,
  keepFulfillment,
  FULFILLMENT_CARD_FIELDS,
  trimFulfillmentNotifications,
  shouldAutoNotify,
  type FulfillmentNotification,
  type FulfillmentStatusConfig,
  readFulfillment,
  readFulfillmentTracking,
  type Fulfillment,
  type FulfillmentKind,
} from '../catalog/fulfillment-status.catalog';
import { CrmOpportunityEventEntity } from '../entities/crm-opportunity-event.entity';
import { CrmOpportunityEntity } from '../entities/crm-opportunity.entity';
import { CrmPipelineEntity } from '../entities/crm-pipeline.entity';
import { CrmStageEntity } from '../entities/crm-stage.entity';
import { CrmStageTransitionPolicyService } from './crm-stage-transition-policy.service';
import { LeadScoreEngineService } from '../lead-score/services/lead-score-engine.service';
import type { LeadScoreCalculationReason } from '../lead-score/lead-score.types';
import {
  chooseAssignee,
  type LeadDistributionStrategy,
} from './lead-distribution.strategy';

export type CrmCommandActor = {
  type: 'user' | 'ai' | 'automation' | 'system';
  userId?: string | null;
  agentId?: string | null;
};

export type CrmCommandOptions = {
  actor?: CrmCommandActor;
  /**
   * A person explicitly switched the card's follow-up on. Lifts the "stop
   * contacting" the server had set; ignored for automation and AI actors.
   */
  reactivateFollowUp?: boolean;
  /** Human-only CRM override; automation and AI actors can never use it. */
  manualStageOverride?: boolean;
  expectedVersion?: number;
  expectedTransitionPolicyId?: string;
  expectedTransitionPolicyVersion?: number;
  transferMode?: 'manual' | 'handoff' | 'automation';
  idempotencyKey?: string;
  correlationId?: string;
  causationId?: string | null;
  policyVersion?: string | null;
  reason?: string | null;
  win?: { reason?: string | null; note?: string | null };
  metadata?: Record<string, unknown>;
};

export type CrmHistoryInput = CrmCommandOptions & {
  /** Event-specific data for the outbox; identifiers and codes only. */
  payload?: Record<string, unknown>;
  opportunity: CrmOpportunityEntity;
  eventType: string;
  title: string;
  description?: string | null;
  beforeData?: Record<string, unknown>;
  afterData?: Record<string, unknown>;
  confidence?: number | string | null;
};

export type CrmCopyOpportunityInput = {
  pipelineId: string;
  stageId: string;
  title?: string;
};

export type CrmReconvertOpportunityInput = {
  pipelineId: string;
  title?: string;
};

const MUTABLE_FIELDS: Array<keyof CrmOpportunityEntity> = [
  'contactId',
  'contactName',
  'contactEmail',
  'contactPhone',
  'title',
  'description',
  'valueAmount',
  'currency',
  'priority',
  'source',
  'businessMode',
  'operationalStatus',
  'businessContext',
  'assignedUserId',
  'expectedCloseDate',
  'nextFollowUpAt',
  'lastActivityAt',
  'lostReason',
  'cardColor',
  'sortOrder',
  'visibility',
  'followMode',
  'followMessage',
  'followSendAutomatically',
  'metadata',
  'deletedAt',
];
import { hasProtectedLeadCommitment } from './crm-lead-commitment';

@Injectable()
export class CrmOpportunityCommandService {
  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly transitionPolicies: CrmStageTransitionPolicyService,
    private readonly leadScore: LeadScoreEngineService,
  ) {}

  async createOpportunity(
    ctx: RequestContext,
    opportunity: CrmOpportunityEntity,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    const saved = await this.createOpportunityInTransaction(
      ctx,
      opportunity,
      options,
    );
    await this.scoreAfterCommand(ctx, saved.id, 'opportunity_created');
    return saved;
  }

  private async createOpportunityInTransaction(
    ctx: RequestContext,
    opportunity: CrmOpportunityEntity,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    return this.dataSource.transaction(async (manager) => {
      const replay = await this.findReplay(
        manager,
        ctx,
        options.idempotencyKey,
      );
      if (replay) return replay;

      const conversation = await this.assertConversationAvailableForCreation(
        manager,
        ctx,
        opportunity,
      );

      // A card born after the lead refused (or was handed off) starts with the
      // follow-up off and says why, instead of showing a cadence that the
      // conversation marker would silently block.
      const stop = readLeadFlowOutreachStopped(conversation);
      if (stop) disableOpportunityFollowUp(opportunity, stop);

      opportunity.rowVersion = 1;
      const saved = await manager
        .getRepository(CrmOpportunityEntity)
        .save(opportunity);
      await this.appendHistory(manager, ctx, {
        ...options,
        opportunity: saved,
        eventType: 'opportunity_created',
        title: 'Oportunidade criada',
        afterData: this.projection(saved),
      });
      if (conversation) {
        await manager.getRepository(InboxConversationEntity).update(
          {
            id: conversation.id,
            tenantId: conversation.tenantId,
            workspaceId: conversation.workspaceId,
          },
          { opportunityId: saved.id },
        );
      }
      return saved;
    });
  }

  async recordEvent(
    ctx: RequestContext,
    opportunityId: string,
    input: Omit<CrmHistoryInput, 'opportunity'>,
  ): Promise<CrmOpportunityEventEntity> {
    return this.dataSource.transaction(async (manager) => {
      const opportunity = await this.findScopedOpportunity(
        manager,
        ctx,
        opportunityId,
        false,
      );
      return this.appendHistory(manager, ctx, { ...input, opportunity });
    });
  }

  async updateOpportunity(
    ctx: RequestContext,
    candidate: CrmOpportunityEntity,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    const saved = await this.updateOpportunityInTransaction(
      ctx,
      candidate,
      options,
    );
    await this.scoreAfterCommand(ctx, saved.id, 'opportunity_updated');
    return saved;
  }

  private async updateOpportunityInTransaction(
    ctx: RequestContext,
    candidate: CrmOpportunityEntity,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    return this.dataSource.transaction(async (manager) => {
      const replay = await this.findReplay(
        manager,
        ctx,
        options.idempotencyKey,
      );
      if (replay) return replay;

      const reactivate =
        options.reactivateFollowUp === true && this.isHumanActor(options.actor);
      // Conversation before opportunity, the order the agent runtime locks in.
      if (reactivate && candidate.inboxConversationId) {
        await manager.getRepository(InboxConversationEntity).update(
          {
            id: candidate.inboxConversationId,
            tenantId: this.requireTenantId(ctx),
            workspaceId: this.requireWorkspaceId(ctx),
          },
          {
            metadata: () =>
              `metadata - '${LEADFLOW_OUTREACH_STOPPED_METADATA_KEY}'`,
          },
        );
      }

      const locked = await this.findScopedOpportunity(
        manager,
        ctx,
        candidate.id,
        true,
      );
      this.assertVersion(locked, options.expectedVersion);
      const before = this.projection(locked);
      this.assertImmutableIdentity(locked, candidate);
      const stoppedFollowUp =
        locked.followMode === 'disabled' && readOpportunityFollowUpStop(locked)
          ? locked.metadata?.[OPPORTUNITY_FOLLOW_UP_METADATA_KEY]
          : null;
      const storedContext = locked.businessContext;
      for (const field of MUTABLE_FIELDS) {
        (locked[field] as unknown) = candidate[field];
      }
      locked.businessContext = keepFulfillment(
        storedContext,
        locked.businessContext,
      );
      if (reactivate) {
        locked.metadata = withoutFollowUpStop(locked.metadata);
      } else if (stoppedFollowUp) {
        // A candidate read before the stop may carry an obsolete cadence.
        locked.followMode = 'disabled';
        locked.followMessage = null;
        locked.nextFollowUpAt = null;
        locked.metadata = {
          ...locked.metadata,
          [OPPORTUNITY_FOLLOW_UP_METADATA_KEY]: stoppedFollowUp,
        };
      }
      locked.rowVersion += 1;
      const saved = await manager
        .getRepository(CrmOpportunityEntity)
        .save(locked);
      if (saved.deletedAt) {
        await archiveLinkedActivities(
          manager,
          saved,
          ActivityEntityType.CrmOpportunity,
          ActivityEntityType.SalesOpportunity,
        );
      }
      await this.appendHistory(manager, ctx, {
        ...options,
        opportunity: saved,
        eventType: 'opportunity_updated',
        title: 'Oportunidade atualizada',
        beforeData: before,
        afterData: this.projection(saved),
      });
      return saved;
    });
  }

  async moveStage(
    ctx: RequestContext,
    opportunityId: string,
    stageId: string,
    options: CrmCommandOptions & {
      sortOrder?: number;
      beforeOpportunityId?: string | null;
      /** What the human wrote when the move loses the opportunity. */
      loss?: { reason?: string | null; note?: string | null };
    } = {},
  ): Promise<{
    opportunity: CrmOpportunityEntity;
    event: CrmOpportunityEventEntity | null;
  }> {
    const result = await this.dataSource.transaction((manager) =>
      this.moveStageWithinTransaction(
        manager,
        ctx,
        opportunityId,
        stageId,
        options,
      ),
    );
    await this.scoreAfterCommand(ctx, opportunityId, 'stage_changed');
    return result;
  }

  /**
   * F4A: the team sets the order or reservation status on the card. In `stage`
   * mode the status follows the stage, so only the ETA can be edited here.
   */
  async changeFulfillment(
    ctx: RequestContext,
    opportunityId: string,
    input: { status: string; etaMinutes?: number | null },
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    return this.dataSource.transaction(async (manager) => {
      const replay = await this.findReplay(
        manager,
        ctx,
        options.idempotencyKey,
      );
      if (replay) return replay;

      const opportunity = await this.findScopedOpportunity(
        manager,
        ctx,
        opportunityId,
        true,
      );
      this.assertVersion(opportunity, options.expectedVersion);
      const tracking = await this.findFulfillmentTracking(
        manager,
        ctx,
        opportunity.pipelineId,
      );
      if (!tracking) {
        throw new ConflictException({
          code: 'CRM_FULFILLMENT_BLOCKED',
          reasonCode: 'tracking_off',
          message: 'O acompanhamento está desligado neste funil.',
        });
      }
      const current = readFulfillment(opportunity.businessContext);
      const statusChanged =
        current?.status !== input.status || current.kind !== tracking.kind;
      const config = tracking.statuses.find(
        (item) => item.key === input.status,
      );
      // A status turned off later stays on the card and its ETA stays editable.
      if (!config || (statusChanged && !config.enabled)) {
        throw new BadRequestException({
          code: 'CRM_FULFILLMENT_STATUS_UNAVAILABLE',
          message: 'Este status não está disponível neste funil.',
        });
      }
      if (statusChanged && tracking.mode === 'stage') {
        throw new ConflictException({
          code: 'CRM_FULFILLMENT_BLOCKED',
          reasonCode: 'status_follows_stage',
          message: 'Neste funil o status muda ao mover o card de etapa.',
        });
      }
      const etaMinutes =
        input.etaMinutes === undefined
          ? statusChanged
            ? null
            : (current.etaMinutes ?? null)
          : input.etaMinutes;
      if (config.enabled && config.requireEta && etaMinutes === null) {
        throw new BadRequestException({
          code: 'CRM_FULFILLMENT_ETA_REQUIRED',
          message: 'Informe o prazo previsto para este status.',
        });
      }
      if (!statusChanged && etaMinutes === (current.etaMinutes ?? null)) {
        return opportunity;
      }

      const change = this.writeFulfillment(
        opportunity,
        tracking.kind,
        input.status,
        etaMinutes,
        options.actor?.type ?? 'user',
      );
      opportunity.rowVersion += 1;
      const saved = await manager
        .getRepository(CrmOpportunityEntity)
        .save(opportunity);
      // Filling in a missing required ETA is what releases the held message.
      const etaReleasesNotice =
        !statusChanged &&
        config.requireEta &&
        (current?.etaMinutes ?? null) === null;
      if (statusChanged || etaReleasesNotice) {
        await this.appendFulfillmentChange(
          manager,
          ctx,
          saved,
          { ...change, config },
          'field',
          options,
        );
      } else {
        await this.appendHistory(manager, ctx, {
          ...options,
          opportunity: saved,
          eventType: 'opportunity_updated',
          title: 'Prazo previsto atualizado',
          afterData: { etaMinutes },
        });
      }
      return saved;
    });
  }

  private async findFulfillmentTracking(
    manager: EntityManager,
    ctx: RequestContext,
    pipelineId: string,
  ) {
    const pipeline = await manager.getRepository(CrmPipelineEntity).findOne({
      where: {
        id: pipelineId,
        tenantId: this.requireTenantId(ctx),
        workspaceId: this.requireWorkspaceId(ctx),
        deletedAt: IsNull(),
      },
    });
    return readFulfillmentTracking(pipeline?.settings);
  }

  /** `stage` mode: the stage the card just entered may carry a status. */
  private async applyStageFulfillment(
    manager: EntityManager,
    ctx: RequestContext,
    opportunity: CrmOpportunityEntity,
    actorType: string,
  ) {
    const tracking = await this.findFulfillmentTracking(
      manager,
      ctx,
      opportunity.pipelineId,
    );
    if (tracking?.mode !== 'stage') return null;
    const status = tracking.stageMap[opportunity.stageId];
    const current = readFulfillment(opportunity.businessContext);
    if (
      !status ||
      !tracking.statuses.some((item) => item.key === status && item.enabled) ||
      (current?.status === status && current.kind === tracking.kind)
    ) {
      return null;
    }
    return {
      ...this.writeFulfillment(
        opportunity,
        tracking.kind,
        status,
        null,
        actorType,
      ),
      config: tracking.statuses.find((item) => item.key === status),
    };
  }

  private writeFulfillment(
    opportunity: CrmOpportunityEntity,
    kind: FulfillmentKind,
    status: string,
    etaMinutes: number | null,
    actorType: string,
  ) {
    const current = readFulfillment(opportunity.businessContext);
    // Another kind is another order or reservation: its summary does not carry.
    const previous = current?.kind === kind ? current : null;
    // A finished order or reservation that moves again is a new one: what was
    // sent and summarised about the last one does not carry over.
    const newCycle =
      previous !== null &&
      isTerminalFulfillmentStatus(kind, previous.status) &&
      !isTerminalFulfillmentStatus(kind, status);
    const sameStatus = previous?.status === status;
    const next: Fulfillment = {
      ...previous,
      ...(newCycle
        ? {
            summary: undefined,
            notifications: undefined,
            staleCard: Object.fromEntries(
              FULFILLMENT_CARD_FIELDS.map((field) => [
                field,
                opportunity.businessContext?.[field],
              ]),
            ),
          }
        : {}),
      kind,
      status,
      // With the status, this identifies the transition a message is about.
      statusUpdatedAt: sameStatus
        ? previous.statusUpdatedAt
        : new Date().toISOString(),
      statusActorType: sameStatus
        ? (previous.statusActorType ?? actorType)
        : actorType,
      etaMinutes,
    };
    opportunity.businessContext = {
      ...opportunity.businessContext,
      fulfillment: next,
    };
    return {
      kind,
      from: previous?.status ?? null,
      to: status,
      etaMinutes,
      statusUpdatedAt: next.statusUpdatedAt,
      statusActorType: next.statusActorType!,
    };
  }

  private async appendFulfillmentChange(
    manager: EntityManager,
    ctx: RequestContext,
    opportunity: CrmOpportunityEntity,
    change: {
      kind: FulfillmentKind;
      from: string | null;
      to: string;
      etaMinutes: number | null;
      statusUpdatedAt: string;
      statusActorType: string;
      config?: FulfillmentStatusConfig;
    },
    origin: 'field' | 'stage',
    options: CrmCommandOptions,
  ): Promise<void> {
    const label = (key: string) => fulfillmentStatusLabel(change.kind, key);
    const { config, statusActorType: actorType, ...transition } = change;
    const etaOnly = change.from === change.to;
    await this.appendHistory(manager, ctx, {
      ...options,
      opportunity,
      eventType: 'fulfillment_changed',
      title: etaOnly
        ? 'Prazo previsto informado'
        : change.kind === 'order'
          ? 'Status do pedido alterado'
          : 'Status da reserva alterado',
      description:
        change.from && !etaOnly
          ? `${label(change.from)} → ${label(change.to)}`
          : label(change.to),
      beforeData: { fulfillmentStatus: change.from },
      afterData: {
        fulfillmentStatus: change.to,
        etaMinutes: change.etaMinutes,
      },
      // `notify` is decided here, with the configuration in force at the
      // moment of the change; a manual change in `ask` waits for the person.
      payload: {
        ...transition,
        origin,
        actorType,
        notify: shouldAutoNotify(config, actorType),
      },
    });
  }

  /**
   * Reserves the right to tell the customer about a status, under the card lock,
   * so a double click, a redelivered event and the dialog cannot both send.
   * `rowVersion` is left alone: the record is not an edit the team competes with.
   */
  async claimFulfillmentNotification(
    scope: { tenantId: string; workspaceId: string; opportunityId: string },
    input: {
      status: string;
      statusUpdatedAt: string;
      origin: 'manual' | 'auto';
      confirmRetry?: boolean;
    },
  ): Promise<
    | { claimId: string }
    | {
        refused:
          | 'status_superseded'
          | NonNullable<ReturnType<typeof fulfillmentNotificationBlock>>;
      }
  > {
    return this.dataSource.transaction(async (manager) => {
      const opportunity = await this.lockForNotification(manager, scope);
      const current = readFulfillment(opportunity.businessContext);
      if (
        !current ||
        current.status !== input.status ||
        current.statusUpdatedAt !== input.statusUpdatedAt
      ) {
        return { refused: 'status_superseded' as const };
      }
      const blocked = fulfillmentNotificationBlock(
        current.notifications,
        input.status,
        input.origin,
        Date.now(),
        input.confirmRetry,
      );
      if (blocked) return { refused: blocked };
      const claimId = randomUUID();
      await this.saveNotifications(manager, opportunity, current, [
        ...(current.notifications ?? []),
        {
          id: claimId,
          status: input.status,
          at: new Date().toISOString(),
          origin: input.origin,
          result: 'sending',
        },
      ]);
      return { claimId };
    });
  }

  async settleFulfillmentNotification(
    scope: { tenantId: string; workspaceId: string; opportunityId: string },
    claimId: string,
    outcome: Pick<
      FulfillmentNotification,
      'result' | 'reason' | 'channel' | 'messageId'
    >,
    actorUserId: string | null,
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const opportunity = await this.lockForNotification(manager, scope);
      const current = readFulfillment(opportunity.businessContext);
      const entry = current?.notifications?.find((item) => item.id === claimId);
      // A new cycle may have cleared the card while the message was leaving.
      if (current && entry) {
        await this.saveNotifications(
          manager,
          opportunity,
          current,
          current.notifications!.map((item) =>
            item.id === claimId ? { ...item, ...outcome } : item,
          ),
        );
      }
      if (!current) return;
      // History only: no domain event, so it cannot trigger another automation.
      await manager.getRepository(CrmOpportunityEventEntity).save({
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        opportunityId: opportunity.id,
        actorType: actorUserId ? 'user' : 'automation',
        actorUserId,
        eventType: 'fulfillment_notified',
        title:
          outcome.result === 'sent'
            ? 'Cliente avisado'
            : 'Aviso ao cliente não enviado',
        description: fulfillmentStatusLabel(
          current.kind,
          entry?.status ?? current.status,
        ),
        beforeData: {},
        afterData: { ...outcome },
        metadata: {},
        eventVersion: 1,
        correlationId: claimId,
      });
    });
  }

  private async lockForNotification(
    manager: EntityManager,
    scope: { tenantId: string; workspaceId: string; opportunityId: string },
  ) {
    const opportunity = await manager
      .getRepository(CrmOpportunityEntity)
      .findOne({
        where: {
          id: scope.opportunityId,
          tenantId: scope.tenantId,
          workspaceId: scope.workspaceId,
          deletedAt: IsNull(),
        },
        lock: { mode: 'pessimistic_write' },
      });
    if (!opportunity) {
      throw new NotFoundException('CRM opportunity not found.');
    }
    return opportunity;
  }

  private async saveNotifications(
    manager: EntityManager,
    opportunity: CrmOpportunityEntity,
    fulfillment: Fulfillment,
    notifications: FulfillmentNotification[],
  ): Promise<void> {
    opportunity.businessContext = {
      ...opportunity.businessContext,
      fulfillment: {
        ...fulfillment,
        notifications: trimFulfillmentNotifications(notifications),
      },
    };
    await manager.getRepository(CrmOpportunityEntity).save(opportunity);
  }

  /**
   * D3: explicitly set a card's autonomy mode (e.g. an operator reactivating
   * `automatic` after having taken a card over). Idempotent — no event when the
   * mode is unchanged. Emits the same audit event as the human-move flip.
   */
  async setAutonomyMode(
    ctx: RequestContext,
    opportunityId: string,
    mode: 'automatic' | 'manual',
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    return this.dataSource.transaction(async (manager) => {
      const replay = await this.findReplay(
        manager,
        ctx,
        options.idempotencyKey,
      );
      if (replay) return replay;
      const opportunity = await this.findScopedOpportunity(
        manager,
        ctx,
        opportunityId,
        true,
      );
      this.assertVersion(opportunity, options.expectedVersion);
      const previousMode = opportunity.autonomyMode;
      if (previousMode === mode) return opportunity;
      opportunity.autonomyMode = mode;
      opportunity.rowVersion += 1;
      const saved = await manager
        .getRepository(CrmOpportunityEntity)
        .save(opportunity);
      await this.appendHistory(manager, ctx, {
        ...options,
        opportunity: saved,
        eventType: 'autonomy_mode_changed',
        title: 'Modo de automação alterado',
        beforeData: { autonomyMode: previousMode },
        afterData: { autonomyMode: mode },
      });
      return saved;
    });
  }

  /**
   * Distributes a new, unclaimed opportunity to a pipeline participant.
   *
   * This is the canonical command the lead-distribution automation drives as the
   * `automation` actor. It owns the rules distribution must respect — never
   * override a human's assignment, never touch a closed deal, only ever choose
   * from the pipeline's own participants — while the pure strategy engine owns
   * *which* eligible participant. Idempotent on `idempotencyKey`; refuses (a
   * clean `Conflict`, not a fault) when there is nothing to distribute.
   */
  async distributeOpportunityOwner(
    ctx: RequestContext,
    opportunityId: string,
    config: {
      strategy: LeadDistributionStrategy;
      channelMap?: Record<string, string>;
      fallbackUserId?: string | null;
    },
    options: CrmCommandOptions = {},
  ): Promise<{
    opportunity: CrmOpportunityEntity;
    assignedUserId: string;
    reasonCode: string;
  }> {
    return this.dataSource.transaction(async (manager) => {
      const replay = await this.findReplay(
        manager,
        ctx,
        options.idempotencyKey,
      );
      if (replay) {
        return {
          opportunity: replay,
          assignedUserId: replay.assignedUserId ?? '',
          reasonCode: 'replayed',
        };
      }
      const opportunity = await this.findScopedOpportunity(
        manager,
        ctx,
        opportunityId,
        true,
      );
      this.assertVersion(opportunity, options.expectedVersion);

      // Only an open, unclaimed lead is ever distributed: never reopen a closed
      // deal, never override an assignment a human (or a prior run) already made.
      if (opportunity.status !== 'open') {
        this.blockDistribution(
          'opportunity_not_open',
          'Somente oportunidades abertas podem ser distribuídas.',
        );
      }
      if (opportunity.assignedUserId) {
        this.blockDistribution(
          'already_assigned',
          'A oportunidade já possui um responsável.',
        );
      }

      const pipeline = await this.findScopedPipeline(
        manager,
        ctx,
        opportunity.pipelineId,
      );
      const eligible = this.eligibleAssignees(pipeline);
      if (eligible.length === 0) {
        this.blockDistribution(
          'no_eligible_assignee',
          'O pipeline não tem responsáveis elegíveis configurados.',
        );
      }

      const loads =
        config.strategy === 'least_volume'
          ? await this.openOpportunityLoads(
              manager,
              ctx,
              opportunity.pipelineId,
              eligible,
            )
          : undefined;
      const cursorUserId =
        config.strategy === 'round_robin'
          ? this.readDistributionCursor(pipeline)
          : null;

      const choice = chooseAssignee({
        strategy: config.strategy,
        eligible,
        loads,
        cursorUserId,
        channelMap: config.channelMap,
        source: opportunity.source,
        fallbackUserId: config.fallbackUserId ?? pipeline.ownerUserId,
      });
      if (!choice) {
        this.blockDistribution(
          'no_eligible_assignee',
          'Nenhum responsável elegível para distribuir.',
        );
      }

      opportunity.assignedUserId = choice.userId;
      opportunity.rowVersion += 1;
      const saved = await manager
        .getRepository(CrmOpportunityEntity)
        .save(opportunity);

      // The rotation cursor is per-pipeline state; only round_robin advances it.
      if (config.strategy === 'round_robin') {
        pipeline.metadata = {
          ...(pipeline.metadata ?? {}),
          distributionCursorUserId: choice.userId,
        };
        await manager.getRepository(CrmPipelineEntity).save(pipeline);
      }

      await this.appendHistory(manager, ctx, {
        ...options,
        opportunity: saved,
        eventType: 'owner_assigned',
        title: 'Responsável distribuído',
        beforeData: { assignedUserId: null },
        afterData: {
          assignedUserId: choice.userId,
          strategy: config.strategy,
        },
        reason: options.reason ?? choice.reasonCode,
      });

      return {
        opportunity: saved,
        assignedUserId: choice.userId,
        reasonCode: choice.reasonCode,
      };
    });
  }

  async transferPipeline(
    ctx: RequestContext,
    opportunityId: string,
    pipelineId: string,
    stageId: string,
    options: CrmCommandOptions = {},
  ): Promise<{
    opportunity: CrmOpportunityEntity;
    event: CrmOpportunityEventEntity | null;
  }> {
    return this.dataSource.transaction((manager) =>
      this.transferPipelineWithinTransaction(
        manager,
        ctx,
        opportunityId,
        pipelineId,
        stageId,
        options,
      ),
    );
  }

  async copyOpportunity(
    ctx: RequestContext,
    sourceOpportunityId: string,
    input: CrmCopyOpportunityInput,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    return this.dataSource.transaction((manager) =>
      this.copyOpportunityWithinTransaction(
        manager,
        ctx,
        sourceOpportunityId,
        input,
        options,
      ),
    );
  }

  async copyOpportunityWithinTransaction(
    manager: EntityManager,
    ctx: RequestContext,
    sourceOpportunityId: string,
    input: CrmCopyOpportunityInput,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    const replay = await this.findReplay(manager, ctx, options.idempotencyKey);
    if (replay) return replay;

    const source = await this.findScopedOpportunity(
      manager,
      ctx,
      sourceOpportunityId,
      true,
    );
    this.assertVersion(source, options.expectedVersion);
    this.assertCopyReason(options.reason);
    if (!source.contactId) {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_COPY_BLOCKED',
        reasonCode: 'source_contact_missing',
        message: 'A related negotiation requires a canonical contact.',
      });
    }

    const [pipeline, stage] = await Promise.all([
      this.findScopedPipeline(manager, ctx, input.pipelineId),
      this.findScopedStage(manager, ctx, input.stageId),
    ]);
    this.assertDerivedTarget(source, pipeline, stage, false);

    const correlationId = options.correlationId ?? randomUUID();
    const opportunity = manager.getRepository(CrmOpportunityEntity).create({
      tenantId: source.tenantId,
      workspaceId: source.workspaceId,
      agencyClientId: source.agencyClientId,
      companyContextId: source.companyContextId,
      scopeKind: source.scopeKind,
      pipelineId: pipeline.id,
      stageId: stage.id,
      contactId: source.contactId,
      contactName: source.contactName,
      contactEmail: source.contactEmail,
      contactPhone: source.contactPhone,
      inboxConversationId: null,
      sourceOpportunityId: source.id,
      title: this.derivedTitle(input.title, source.title),
      description: source.description,
      valueAmount: source.valueAmount,
      currency: source.currency,
      status: 'open',
      priority: source.priority,
      source: source.source,
      businessMode: source.businessMode,
      operationalStatus: null,
      businessContext: {
        origin: 'crm_related_negotiation',
        opportunityResolution: {
          outcome: 'copied',
          sourceOpportunityId: source.id,
        },
      },
      assignedUserId: null,
      createdByUserId: ctx.userId ?? null,
      expectedCloseDate: null,
      nextFollowUpAt: null,
      lastActivityAt: null,
      wonAt: null,
      lostAt: null,
      lostReason: null,
      cardColor: null,
      sortOrder: await this.nextSortOrder(manager, ctx, pipeline.id, stage.id),
      visibility: 'workspace',
      // A copy is a second negotiation about the same lead, not a second lead:
      // it inherits how the original is followed up rather than inventing it.
      followMode: source.followMode,
      followMessage: null,
      followSendAutomatically: false,
      metadata: this.derivedMetadata(source, 'copy', options.reason),
      rowVersion: 1,
      deletedAt: null,
    });
    const saved = await manager
      .getRepository(CrmOpportunityEntity)
      .save(opportunity);
    const governedOptions: CrmCommandOptions = {
      ...options,
      correlationId,
      policyVersion: 'crm-opportunity-copy-policy-v1',
      metadata: {
        ...(options.metadata ?? {}),
        sourceOpportunityId: source.id,
        primaryConversationOpportunityId: source.inboxConversationId
          ? source.id
          : null,
        copiedFields: [
          'contact',
          'title',
          'description',
          'valueAmount',
          'currency',
          'priority',
          'source',
          'businessMode',
        ],
        excludedRelations: [
          'conversation',
          'messages',
          'activities',
          'attachments',
          'tags',
        ],
      },
    };
    await this.appendHistory(manager, ctx, {
      ...governedOptions,
      opportunity: saved,
      eventType: 'opportunity_created',
      title: 'Negociação relacionada criada',
      afterData: this.projection(saved),
      idempotencyKey: options.idempotencyKey
        ? `${options.idempotencyKey}:created`.slice(0, 180)
        : undefined,
    });
    await this.appendHistory(manager, ctx, {
      ...governedOptions,
      opportunity: saved,
      eventType: 'opportunity_copied',
      title: 'Oportunidade copiada para negociação relacionada',
      beforeData: this.projection(source),
      afterData: this.projection(saved),
    });
    return saved;
  }

  async reconvertOpportunity(
    ctx: RequestContext,
    sourceOpportunityId: string,
    input: CrmReconvertOpportunityInput,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    return this.dataSource.transaction(async (manager) => {
      const source = await this.findScopedOpportunity(
        manager,
        ctx,
        sourceOpportunityId,
        false,
      );
      const initialStage = await this.uniqueInitialStage(
        manager,
        ctx,
        input.pipelineId,
      );
      const candidate = manager.getRepository(CrmOpportunityEntity).create({
        tenantId: source.tenantId,
        workspaceId: source.workspaceId,
        pipelineId: input.pipelineId,
        stageId: initialStage.id,
        contactId: source.contactId,
        contactName: source.contactName,
        contactEmail: source.contactEmail,
        contactPhone: source.contactPhone,
        inboxConversationId: source.inboxConversationId,
        title: this.derivedTitle(input.title, source.title),
        description: null,
        valueAmount: null,
        currency: source.currency,
        priority: source.priority,
        source: source.source,
        businessMode: source.businessMode,
        operationalStatus: null,
        businessContext: {
          origin: 'crm_reconversion',
          opportunityResolution: {
            outcome: 'reconverted',
            sourceOpportunityId: source.id,
          },
        },
        assignedUserId: null,
        visibility: 'workspace',
        metadata: this.derivedMetadata(source, 'reconversion', options.reason),
      });
      return this.reconvertOpportunityWithinTransaction(
        manager,
        ctx,
        sourceOpportunityId,
        candidate,
        options,
      );
    });
  }

  async reconvertOpportunityWithinTransaction(
    manager: EntityManager,
    ctx: RequestContext,
    sourceOpportunityId: string,
    candidate: CrmOpportunityEntity,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    const replay = await this.findReplay(manager, ctx, options.idempotencyKey);
    if (replay) return replay;

    const sourceSnapshot = await this.findScopedOpportunity(
      manager,
      ctx,
      sourceOpportunityId,
      false,
    );
    if (sourceSnapshot.inboxConversationId) {
      await manager.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [
          `${sourceSnapshot.tenantId}:${sourceSnapshot.workspaceId}:${sourceSnapshot.inboxConversationId}:opportunity`,
        ],
      );
    }
    const source = await this.findScopedOpportunity(
      manager,
      ctx,
      sourceOpportunityId,
      true,
    );
    this.assertVersion(source, options.expectedVersion);
    this.assertReconversionReason(options.reason);
    if (source.status === 'open') {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_RECONVERSION_BLOCKED',
        reasonCode: 'source_not_terminal',
        message: 'Reconversion requires a terminal source opportunity.',
      });
    }
    if (!source.contactId || candidate.contactId !== source.contactId) {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_RECONVERSION_BLOCKED',
        reasonCode: 'contact_mismatch',
        message: 'Reconversion must reuse the canonical contact.',
      });
    }
    if (candidate.inboxConversationId !== source.inboxConversationId) {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_RECONVERSION_BLOCKED',
        reasonCode: 'conversation_mismatch',
        message: 'Reconversion cannot attach a different conversation.',
      });
    }

    const [pipeline, stage] = await Promise.all([
      this.findScopedPipeline(manager, ctx, candidate.pipelineId),
      this.findScopedStage(manager, ctx, candidate.stageId),
    ]);
    this.assertDerivedTarget(source, pipeline, stage, true);
    const conversation = await this.assertConversationAvailableForReconversion(
      manager,
      ctx,
      source,
    );

    const correlationId = options.correlationId ?? randomUUID();
    const opportunity = manager.getRepository(CrmOpportunityEntity).create({
      tenantId: source.tenantId,
      workspaceId: source.workspaceId,
      agencyClientId: source.agencyClientId,
      companyContextId: source.companyContextId,
      scopeKind: source.scopeKind,
      pipelineId: pipeline.id,
      stageId: stage.id,
      contactId: source.contactId,
      contactName: candidate.contactName ?? source.contactName,
      contactEmail: candidate.contactEmail ?? source.contactEmail,
      contactPhone: candidate.contactPhone ?? source.contactPhone,
      inboxConversationId: source.inboxConversationId,
      sourceOpportunityId: source.id,
      title: this.derivedTitle(candidate.title, source.title),
      description: candidate.description ?? null,
      valueAmount: candidate.valueAmount ?? null,
      currency: candidate.currency || source.currency,
      status: 'open',
      priority: candidate.priority || source.priority,
      source: candidate.source || source.source,
      businessMode: source.businessMode,
      operationalStatus: candidate.operationalStatus ?? null,
      businessContext: candidate.businessContext ?? {},
      assignedUserId: candidate.assignedUserId ?? null,
      createdByUserId: ctx.userId ?? null,
      expectedCloseDate: null,
      nextFollowUpAt: null,
      lastActivityAt: null,
      wonAt: null,
      lostAt: null,
      lostReason: null,
      cardColor: null,
      sortOrder: await this.nextSortOrder(manager, ctx, pipeline.id, stage.id),
      visibility: candidate.visibility || 'workspace',
      followMode:
        readOpportunityFollowUpStop(source)?.previousMode ?? source.followMode,
      followMessage: null,
      followSendAutomatically: false,
      metadata: {
        ...candidate.metadata,
        ...this.derivedMetadata(source, 'reconversion', options.reason),
      },
      rowVersion: 1,
      deletedAt: null,
    });
    const stop = readLeadFlowOutreachStopped(conversation);
    if (stop) disableOpportunityFollowUp(opportunity, stop);
    const saved = await manager
      .getRepository(CrmOpportunityEntity)
      .save(opportunity);
    if (source.inboxConversationId) {
      await manager.getRepository(InboxConversationEntity).update(
        {
          id: source.inboxConversationId,
          tenantId: source.tenantId,
          workspaceId: source.workspaceId,
        },
        { opportunityId: saved.id },
      );
    }
    const governedOptions: CrmCommandOptions = {
      ...options,
      correlationId,
      policyVersion: 'crm-opportunity-reconversion-policy-v1',
      metadata: {
        ...(options.metadata ?? {}),
        sourceOpportunityId: source.id,
        conversationId: saved.inboxConversationId,
        contactId: saved.contactId,
      },
    };
    await this.appendHistory(manager, ctx, {
      ...governedOptions,
      opportunity: saved,
      eventType: 'opportunity_created',
      title: 'Nova oportunidade criada por reconversão',
      afterData: this.projection(saved),
      idempotencyKey: options.idempotencyKey
        ? `${options.idempotencyKey}:created`.slice(0, 180)
        : undefined,
    });
    await this.appendHistory(manager, ctx, {
      ...governedOptions,
      opportunity: saved,
      eventType: 'opportunity_reconverted',
      title: 'Contato reconvertido em novo ciclo comercial',
      beforeData: this.projection(source),
      afterData: this.projection(saved),
    });
    return saved;
  }

  async transferPipelineWithinTransaction(
    manager: EntityManager,
    ctx: RequestContext,
    opportunityId: string,
    pipelineId: string,
    stageId: string,
    options: CrmCommandOptions = {},
  ): Promise<{
    opportunity: CrmOpportunityEntity;
    event: CrmOpportunityEventEntity | null;
  }> {
    const replay = await this.findReplay(manager, ctx, options.idempotencyKey);
    if (replay) return { opportunity: replay, event: null };

    const opportunity = await this.findScopedOpportunity(
      manager,
      ctx,
      opportunityId,
      true,
    );
    this.assertVersion(opportunity, options.expectedVersion);
    if (opportunity.status !== 'open') {
      throw new ConflictException({
        code: 'CRM_PIPELINE_TRANSFER_BLOCKED',
        reasonCode: 'terminal_opportunity',
        message: 'Terminal opportunities cannot be transferred.',
      });
    }
    if (opportunity.pipelineId === pipelineId) {
      throw new BadRequestException({
        code: 'CRM_PIPELINE_TRANSFER_BLOCKED',
        reasonCode: 'same_pipeline',
        message: 'Use the stage command inside the current pipeline.',
      });
    }
    this.assertPipelineTransferReason(options);
    const [targetPipeline, targetStage] = await Promise.all([
      this.findScopedPipeline(manager, ctx, pipelineId),
      this.findScopedStage(manager, ctx, stageId),
    ]);
    if (targetPipeline.status !== 'active') {
      throw new ConflictException({
        code: 'CRM_PIPELINE_TRANSFER_BLOCKED',
        reasonCode: 'target_pipeline_inactive',
        message: 'The target pipeline is not active.',
      });
    }
    if (targetStage.pipelineId !== targetPipeline.id) {
      throw new BadRequestException({
        code: 'CRM_PIPELINE_TRANSFER_BLOCKED',
        reasonCode: 'target_stage_pipeline_mismatch',
        message: 'The target stage does not belong to the target pipeline.',
      });
    }
    if (this.statusForStage(targetStage) !== 'open') {
      throw new ConflictException({
        code: 'CRM_PIPELINE_TRANSFER_BLOCKED',
        reasonCode: 'target_stage_terminal',
        message: 'Pipeline transfer requires a non-terminal target stage.',
      });
    }
    if (targetPipeline.businessMode !== opportunity.businessMode) {
      throw new ConflictException({
        code: 'CRM_PIPELINE_TRANSFER_BLOCKED',
        reasonCode: 'business_mode_mismatch',
        message: 'The target pipeline must use the opportunity business mode.',
      });
    }
    if (
      options.transferMode === 'handoff' &&
      targetStage.operationMode === 'ai_managed'
    ) {
      throw new ConflictException({
        code: 'CRM_PIPELINE_TRANSFER_BLOCKED',
        reasonCode: 'handoff_target_not_human',
        message: 'Handoff transfer requires a human or hybrid target stage.',
      });
    }

    const beforeData = {
      pipelineId: opportunity.pipelineId,
      stageId: opportunity.stageId,
      status: opportunity.status,
      sortOrder: opportunity.sortOrder,
    };
    opportunity.pipelineId = targetPipeline.id;
    opportunity.stageId = targetStage.id;
    opportunity.status = 'open';
    opportunity.sortOrder = await this.nextSortOrder(
      manager,
      ctx,
      targetPipeline.id,
      targetStage.id,
    );
    opportunity.rowVersion += 1;
    opportunity.wonAt = null;
    opportunity.lostAt = null;
    opportunity.lostReason = null;
    const saved = await manager
      .getRepository(CrmOpportunityEntity)
      .save(opportunity);
    const governedOptions: CrmCommandOptions = {
      ...options,
      policyVersion: 'crm-pipeline-transfer-policy-v1',
      metadata: {
        ...(options.metadata ?? {}),
        transferMode: options.transferMode ?? 'manual',
        sourcePipelineId: beforeData.pipelineId,
        sourceStageId: beforeData.stageId,
        targetPipelineId: saved.pipelineId,
        targetStageId: saved.stageId,
      },
    };
    await this.appendHistory(manager, ctx, {
      ...governedOptions,
      opportunity: saved,
      eventType: 'pipeline_exited',
      title: 'Oportunidade saiu do pipeline',
      beforeData,
      afterData: this.projection(saved),
    });
    await this.appendHistory(manager, ctx, {
      ...governedOptions,
      opportunity: saved,
      eventType: 'stage_exited',
      title: 'Oportunidade saiu da etapa',
      beforeData,
      afterData: this.projection(saved),
    });
    const event = await this.appendHistory(manager, ctx, {
      ...governedOptions,
      opportunity: saved,
      eventType: 'pipeline_transferred',
      title: 'Oportunidade transferida entre pipelines',
      beforeData,
      afterData: this.projection(saved),
    });
    await this.appendHistory(manager, ctx, {
      ...governedOptions,
      opportunity: saved,
      eventType: 'pipeline_entered',
      title: 'Oportunidade entrou no pipeline',
      beforeData,
      afterData: this.projection(saved),
    });
    await this.appendHistory(manager, ctx, {
      ...governedOptions,
      opportunity: saved,
      eventType: 'stage_entered',
      title: 'Oportunidade entrou na etapa',
      beforeData,
      afterData: this.projection(saved),
    });
    return { opportunity: saved, event };
  }

  async moveStageWithinTransaction(
    manager: EntityManager,
    ctx: RequestContext,
    opportunityId: string,
    stageId: string,
    options: CrmCommandOptions & {
      sortOrder?: number;
      beforeOpportunityId?: string | null;
      /** What the human wrote when the move loses the opportunity. */
      loss?: { reason?: string | null; note?: string | null };
    } = {},
  ): Promise<{
    opportunity: CrmOpportunityEntity;
    event: CrmOpportunityEventEntity | null;
  }> {
    const replay = await this.findReplay(manager, ctx, options.idempotencyKey);
    if (replay) return { opportunity: replay, event: null };

    const opportunity = await this.findScopedOpportunity(
      manager,
      ctx,
      opportunityId,
      true,
    );
    this.assertVersion(opportunity, options.expectedVersion);
    const stage = await this.findScopedStage(manager, ctx, stageId);
    if (stage.pipelineId !== opportunity.pipelineId) {
      throw new BadRequestException(
        'Stage does not belong to this opportunity pipeline.',
      );
    }

    const previousStageId = opportunity.stageId;
    const previousStatus = opportunity.status;
    const previousSortOrder = opportunity.sortOrder;
    const nextStatus = this.statusForStage(stage);
    const stageChanged = previousStageId !== stage.id;
    const statusChanged = previousStatus !== nextStatus;
    if (
      !stageChanged &&
      !statusChanged &&
      options.sortOrder === undefined &&
      options.beforeOpportunityId === undefined
    ) {
      return { opportunity, event: null };
    }

    // D3: a manual card is human-driven; automations and agents may not move it.
    // A clean, non-retryable refusal — MoveOpportunityStageExecutor maps this
    // ConflictException to `refused`. Applies to any manual card (automations
    // only ever target LeadFlow cards anyway), so Agency Sales is unaffected.
    if (
      stageChanged &&
      this.isAutonomousActor(options.actor) &&
      opportunity.autonomyMode === 'manual'
    ) {
      throw new ConflictException({
        code: 'CRM_STAGE_TRANSITION_BLOCKED',
        reasonCode: 'opportunity_is_manual',
        message:
          'A oportunidade está em modo manual; automações não movem este card.',
      });
    }

    // D3: a human moving a LeadFlow card takes it over — flip it to manual and
    // record the change. Existing provenance keeps governed LeadFlow callers
    // covered; the CRM UI declares its human override explicitly, so even a
    // legacy manually-created card is recognized. No-op when already manual.
    const humanManualOverride =
      stageChanged &&
      options.manualStageOverride === true &&
      this.isHumanActor(options.actor);
    const flipToManual =
      stageChanged &&
      this.isHumanActor(options.actor) &&
      (humanManualOverride || this.isLeadFlowManaged(opportunity)) &&
      opportunity.autonomyMode !== 'manual';

    let governedOptions = options;
    if (stageChanged && !humanManualOverride) {
      const policy =
        await this.transitionPolicies.assertTransitionAllowedWithinTransaction(
          manager,
          ctx,
          opportunity,
          stage,
          options.actor,
          options.reason,
        );
      if (
        (options.expectedTransitionPolicyId &&
          policy.id !== options.expectedTransitionPolicyId) ||
        (options.expectedTransitionPolicyVersion !== undefined &&
          policy.version !== options.expectedTransitionPolicyVersion)
      ) {
        throw new ConflictException({
          code: 'CRM_STAGE_TRANSITION_BLOCKED',
          reasonCode: 'transition_policy_stale',
          message:
            'The published transition policy no longer matches the proposed version.',
        });
      }
      governedOptions = {
        ...options,
        policyVersion: `${policy.id}:v${policy.version}`,
        metadata: {
          ...(options.metadata ?? {}),
          transitionPolicyId: policy.id,
          transitionPolicyVersion: policy.version,
        },
      };
    } else if (humanManualOverride) {
      governedOptions = {
        ...options,
        policyVersion: null,
        metadata: {
          ...(options.metadata ?? {}),
          transitionPolicyBypassed: true,
          transitionPolicyBypassReason: 'leadflow_human_override',
        },
      };
    }

    opportunity.stageId = stage.id;
    opportunity.status = nextStatus;
    opportunity.sortOrder =
      options.sortOrder ??
      (await this.resolveMoveSortOrder(
        manager,
        ctx,
        opportunity,
        stage.id,
        options.beforeOpportunityId,
      ));
    if (statusChanged && nextStatus === 'lost') {
      this.applyLoss(
        opportunity,
        options.loss?.reason,
        options.loss?.note ?? null,
      );
    }
    if (statusChanged && nextStatus === 'won') {
      this.applyWin(opportunity, options.win);
    }
    this.applyTerminalTimestamps(opportunity, nextStatus, previousStatus);
    if (flipToManual) opportunity.autonomyMode = 'manual';
    const fulfillment = stageChanged
      ? await this.applyStageFulfillment(
          manager,
          ctx,
          opportunity,
          options.actor?.type ?? 'user',
        )
      : null;
    opportunity.rowVersion += 1;
    const saved = await manager
      .getRepository(CrmOpportunityEntity)
      .save(opportunity);

    let event: CrmOpportunityEventEntity | null = null;
    if (stageChanged) {
      event = await this.appendHistory(manager, ctx, {
        ...governedOptions,
        opportunity: saved,
        eventType: 'stage_changed',
        title: 'Etapa alterada',
        beforeData: { stageId: previousStageId, status: previousStatus },
        afterData: { stageId: saved.stageId, status: saved.status },
      });
    }
    if (fulfillment) {
      await this.appendFulfillmentChange(
        manager,
        ctx,
        saved,
        fulfillment,
        'stage',
        // The command key belongs to the stage event; reuse would collide.
        { ...governedOptions, idempotencyKey: undefined },
      );
    }
    if (flipToManual) {
      // D3 audit trail: the card became human-managed. beforeData/afterData carry
      // the mode change; the outbox event feeds future Analytics.
      await this.appendHistory(manager, ctx, {
        ...governedOptions,
        opportunity: saved,
        eventType: 'autonomy_mode_changed',
        title: 'Modo de automação alterado',
        beforeData: { autonomyMode: 'automatic' },
        afterData: { autonomyMode: 'manual' },
      });
    }
    if (statusChanged) {
      await this.appendStatusEvents(
        manager,
        ctx,
        saved,
        previousStatus,
        governedOptions,
      );
    }
    if (!stageChanged && !statusChanged) {
      event = await this.appendHistory(manager, ctx, {
        ...governedOptions,
        opportunity: saved,
        eventType: 'opportunity_updated',
        title: 'Ordem da oportunidade alterada',
        beforeData: { sortOrder: previousSortOrder },
        afterData: { sortOrder: saved.sortOrder },
      });
    }
    return { opportunity: saved, event };
  }

  async changeStatus(
    ctx: RequestContext,
    opportunityId: string,
    status: string,
    lostReason: string | null | undefined,
    options: CrmCommandOptions = {},
    lostNote?: string | null,
  ): Promise<CrmOpportunityEntity> {
    const saved = await this.dataSource.transaction((manager) =>
      this.changeStatusWithinTransaction(
        manager,
        ctx,
        opportunityId,
        status,
        lostReason,
        options,
        lostNote,
      ),
    );
    await this.scoreAfterCommand(ctx, opportunityId, 'lifecycle_changed');
    return saved;
  }

  async changeStatusWithinTransaction(
    manager: EntityManager,
    ctx: RequestContext,
    opportunityId: string,
    status: string,
    lostReason: string | null | undefined,
    options: CrmCommandOptions = {},
    lostNote?: string | null,
  ): Promise<CrmOpportunityEntity> {
    return this.applyStatusWithinTransaction(
      manager,
      ctx,
      opportunityId,
      status,
      lostReason,
      options,
      lostNote,
    );
  }

  async recordCommercialRefusalWithinTransaction(
    manager: EntityManager,
    conversation: InboxConversationEntity,
    message: InboxMessageEntity,
    decisionId?: string,
  ): Promise<void> {
    const { tenantId, workspaceId, id: conversationId } = conversation;
    if (
      message.tenantId !== tenantId ||
      message.workspaceId !== workspaceId ||
      message.conversationId !== conversationId ||
      message.channelId !== conversation.channelId ||
      message.direction !== 'inbound' ||
      message.senderType !== 'contact' ||
      message.messageType !== 'text' ||
      !isExplicitLeadFlowCommercialRefusal(message.content)
    ) {
      return;
    }

    const opportunity = await this.findAutomaticClosureCandidate(
      manager,
      conversation,
    );
    if (!opportunity) return;

    try {
      await this.applyStatusWithinTransaction(
        manager,
        { tenantId, workspaceId },
        opportunity.id,
        'lost',
        'Sem interesse',
        {
          actor: { type: 'system' },
          expectedVersion: opportunity.rowVersion,
          idempotencyKey: `inbox:commercial-refusal:${message.id}`,
          causationId: message.id,
          reason: 'automatic_stage_advance',
          metadata: {
            disposition: LEADFLOW_COMMERCIAL_REFUSAL_REASON,
            closedBy: 'agent',
            evidenceMessageId: message.id,
            ...(decisionId ? { decisionId } : {}),
          },
        },
        dispositionLossNote({
          lossReason: 'no_longer_interested',
          excerpt: message.content ?? '',
          messageId: message.id,
        }),
        true,
      );
    } catch (error) {
      // A stage, policy or version conflict leaves the card for human review.
      if (
        !(
          error instanceof ConflictException ||
          error instanceof NotFoundException
        )
      ) {
        throw error;
      }
    }
  }

  private conversationCompanyScope(conversation: InboxConversationEntity) {
    return {
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      agencyClientId: conversation.agencyClientId ?? IsNull(),
      companyContextId: conversation.companyContextId ?? IsNull(),
      scopeKind: conversation.scopeKind,
    };
  }

  /**
   * The card the server may close on its own for this conversation: exactly one
   * open card in automatic mode, with no handoff or future commitment (§11.3),
   * in a company that has the CRM automation on. Anything else is left to a
   * person.
   */
  private async findAutomaticClosureCandidate(
    manager: EntityManager,
    conversation: InboxConversationEntity,
  ): Promise<CrmOpportunityEntity | null> {
    const { id: conversationId } = conversation;
    const companyScope = this.conversationCompanyScope(conversation);
    const candidates = await manager.getRepository(CrmOpportunityEntity).find({
      where: {
        ...companyScope,
        inboxConversationId: conversationId,
        status: 'open',
        deletedAt: IsNull(),
      },
      take: 2,
    });
    if (candidates.length !== 1 || candidates[0].autonomyMode !== 'automatic') {
      return null;
    }
    const opportunity = candidates[0];
    if (await hasProtectedLeadCommitment(manager, conversation)) return null;
    const control = await manager
      .getRepository(InboxAutonomyControlEntity)
      .findOneBy(companyScope);
    if (control?.crmEnabled === false) return null;
    return opportunity;
  }

  /**
   * The agent ended the conversation on a disposition the server verified
   * (§8A.3): marks the card lost with a catalog reason and a note that names
   * the agent and quotes the message that justified it. The caller checked the
   * evidence and the confidence; this only applies the guards of the card.
   * Says what really happened: `marked`; `unmarked` when no card of the server
   * to close exists or it is left to a person; `protected` when the card was
   * won (or changed) under the decision, so the caller must not treat the
   * contact as lost.
   */
  async recordAgentDispositionLossWithinTransaction(
    manager: EntityManager,
    conversation: InboxConversationEntity,
    input: {
      messageId: string;
      reason: string;
      note: string;
      decisionId: string;
      disposition: string;
    },
  ): Promise<'marked' | 'unmarked' | 'protected'> {
    const opportunity = await this.findAutomaticClosureCandidate(
      manager,
      conversation,
    );
    if (!opportunity) {
      const won = await manager.getRepository(CrmOpportunityEntity).find({
        where: {
          ...this.conversationCompanyScope(conversation),
          inboxConversationId: conversation.id,
          status: 'won',
          deletedAt: IsNull(),
        },
        take: 1,
      });
      return won.length ? 'protected' : 'unmarked';
    }
    try {
      await this.applyStatusWithinTransaction(
        manager,
        {
          tenantId: conversation.tenantId,
          workspaceId: conversation.workspaceId,
        },
        opportunity.id,
        'lost',
        input.reason,
        {
          actor: { type: 'system' },
          expectedVersion: opportunity.rowVersion,
          idempotencyKey: `inbox:agent-disposition:${input.decisionId}`,
          causationId: input.messageId,
          reason: 'automatic_stage_advance',
          metadata: {
            disposition: input.disposition,
            closedBy: 'agent',
            decisionId: input.decisionId,
            evidenceMessageId: input.messageId,
          },
        },
        input.note,
        true,
      );
      return 'marked';
    } catch (error) {
      // A stage, policy or version conflict means the card moved after it was
      // read (a sale, a person): it is left as it is.
      if (
        error instanceof ConflictException ||
        error instanceof NotFoundException
      ) {
        return 'protected';
      }
      throw error;
    }
  }

  /**
   * The follow-up cadence ran out and the lead never answered (§8A.5). The
   * caller checked the silence; this applies the guards of the card. With
   * `apply: false` it only says whether the card would be marked (shadow).
   */
  async recordNoResponseLossWithinTransaction(
    manager: EntityManager,
    conversation: InboxConversationEntity,
    input: {
      opportunityId: string;
      expectedVersion: number;
      automationId: string;
      note: string;
      idempotencyKey: string;
      apply: boolean;
    },
  ): Promise<'marked' | 'eligible' | 'protected'> {
    const opportunity = await this.findAutomaticClosureCandidate(
      manager,
      conversation,
    );
    if (
      opportunity?.id !== input.opportunityId ||
      opportunity.rowVersion !== input.expectedVersion
    ) {
      return 'protected';
    }
    if (!input.apply) return 'eligible';
    try {
      await this.applyStatusWithinTransaction(
        manager,
        {
          tenantId: conversation.tenantId,
          workspaceId: conversation.workspaceId,
        },
        opportunity.id,
        'lost',
        'no_response',
        {
          actor: { type: 'system' },
          expectedVersion: input.expectedVersion,
          idempotencyKey: input.idempotencyKey,
          reason: 'automatic_stage_advance',
          metadata: {
            closedBy: 'automation',
            automationId: input.automationId,
          },
        },
        input.note,
        true,
      );
      return 'marked';
    } catch (error) {
      // No published edge to the lost stage, or the card moved: left as it is.
      if (
        error instanceof ConflictException ||
        error instanceof NotFoundException
      ) {
        return 'protected';
      }
      throw error;
    }
  }

  private async applyStatusWithinTransaction(
    manager: EntityManager,
    ctx: RequestContext,
    opportunityId: string,
    status: string,
    lostReason: string | null | undefined,
    options: CrmCommandOptions,
    lostNote?: string | null,
    verifiedCommercialRefusal = false,
  ): Promise<CrmOpportunityEntity> {
    const reopenRequested =
      status === 'open' &&
      options.reason === 'reopen_automatic_loss' &&
      Boolean(ctx.userId) &&
      (!options.actor || options.actor.type === 'user');
    let reopenScope:
      | ReturnType<typeof this.conversationCompanyScope>
      | undefined;
    if (reopenRequested) {
      if (!options.idempotencyKey && options.expectedVersion !== undefined) {
        options = {
          ...options,
          idempotencyKey: `crm:reopen:${opportunityId}:${options.expectedVersion}`,
        };
      }
      const scope = resolveCompanyAwareScope(ctx);
      reopenScope = {
        tenantId: this.requireTenantId(ctx),
        workspaceId: this.requireWorkspaceId(ctx),
        agencyClientId: scope.agencyClientId ?? IsNull(),
        companyContextId: scope.companyContextId ?? IsNull(),
        scopeKind: scope.companyContextId ? 'company' : 'agency',
      };
      const snapshot = await this.findScopedOpportunity(
        manager,
        ctx,
        opportunityId,
        false,
        reopenScope,
      );
      if (snapshot.inboxConversationId) {
        // Same lock order as the agent and follow-up: conversation first.
        await manager.getRepository(InboxConversationEntity).findOne({
          where: { ...reopenScope, id: snapshot.inboxConversationId },
          lock: { mode: 'pessimistic_write' },
        });
      }
    }
    const replay = await this.findReplay(manager, ctx, options.idempotencyKey);
    if (replay && (!reopenScope || replay.id === opportunityId)) return replay;

    const opportunity = await this.findScopedOpportunity(
      manager,
      ctx,
      opportunityId,
      true,
      reopenScope,
    );
    this.assertVersion(opportunity, options.expectedVersion);
    const previousStatus = opportunity.status;
    const previousStageId = opportunity.stageId;
    const reopening = reopenScope && previousStatus === 'lost';
    let reopensFrom: CrmOpportunityEventEntity | null = null;
    if (reopening && reopenScope) {
      reopensFrom = await manager
        .getRepository(CrmOpportunityEventEntity)
        .findOne({
          where: {
            tenantId: opportunity.tenantId,
            workspaceId: opportunity.workspaceId,
            opportunityId,
            eventType: 'opportunity_lost',
          },
          order: { createdAt: 'DESC', id: 'DESC' },
        });
      if (
        !automaticLossSource(reopensFrom) ||
        options.expectedVersion === undefined
      ) {
        throw new ConflictException(
          'Esta perda automática não pode ser reaberta.',
        );
      }
      if (opportunity.inboxConversationId) {
        const existing = await manager
          .getRepository(CrmOpportunityEntity)
          .find({
            where: {
              ...reopenScope,
              inboxConversationId: opportunity.inboxConversationId,
              status: 'open',
              deletedAt: IsNull(),
            },
            take: 1,
          });
        if (existing.length) {
          throw new ConflictException(
            'Esta conversa já tem uma oportunidade aberta.',
          );
        }
      }
    }
    if (
      !reopensFrom &&
      previousStatus !== 'open' &&
      status !== previousStatus
    ) {
      throw new ConflictException({
        code: 'CRM_STAGE_TRANSITION_BLOCKED',
        reasonCode: 'terminal_opportunity',
        message: 'Terminal opportunities cannot be reopened or changed.',
      });
    }
    let targetStage: CrmStageEntity | null = null;
    if (reopensFrom) {
      targetStage = await this.firstOpenStage(
        manager,
        ctx,
        opportunity.pipelineId,
        reopenScope,
      );
    } else if (status === 'won' || status === 'lost') {
      targetStage = await this.uniqueLifecycleStage(
        manager,
        ctx,
        opportunity.pipelineId,
        status,
      );
    }

    let governedOptions = options;
    if (reopensFrom) {
      governedOptions = {
        ...options,
        metadata: {
          automaticLossSource: automaticLossSource(reopensFrom),
          lossEventId: reopensFrom.id,
        },
      };
      disableOpportunityFollowUp(opportunity, {
        at: new Date().toISOString(),
        source: 'disposition',
        decisionId: null,
      });
      this.applyLoss(opportunity, null, null);
    } else if (
      targetStage &&
      (targetStage.id !== opportunity.stageId || verifiedCommercialRefusal)
    ) {
      const policy =
        await this.transitionPolicies.assertTransitionAllowedWithinTransaction(
          manager,
          ctx,
          opportunity,
          targetStage,
          options.actor,
          options.reason,
          verifiedCommercialRefusal,
        );
      governedOptions = {
        ...options,
        policyVersion: `${policy.id}:v${policy.version}`,
        metadata: {
          ...(options.metadata ?? {}),
          transitionPolicyId: policy.id,
          transitionPolicyVersion: policy.version,
        },
      };
    }

    opportunity.status = status;
    if (targetStage) {
      opportunity.stageId = targetStage.id;
      opportunity.sortOrder = await this.nextSortOrder(
        manager,
        ctx,
        opportunity.pipelineId,
        targetStage.id,
      );
    }
    if (status === 'lost') {
      this.applyLoss(
        opportunity,
        lostReason,
        previousStatus === 'lost' ? lostNote : (lostNote ?? null),
      );
    } else if (lostReason !== undefined) {
      opportunity.lostReason = lostReason;
    }
    if (status === 'won' && previousStatus !== status) {
      this.applyWin(opportunity, options.win);
    }
    if (verifiedCommercialRefusal) opportunity.nextFollowUpAt = null;
    this.applyTerminalTimestamps(opportunity, status, previousStatus);
    opportunity.rowVersion += 1;
    const saved = await manager
      .getRepository(CrmOpportunityEntity)
      .save(opportunity);

    if (previousStageId !== saved.stageId) {
      await this.appendHistory(manager, ctx, {
        ...governedOptions,
        opportunity: saved,
        eventType: 'stage_changed',
        title: 'Etapa alterada',
        beforeData: { stageId: previousStageId, status: previousStatus },
        afterData: { stageId: saved.stageId, status: saved.status },
      });
    }
    if (previousStatus !== saved.status) {
      await this.appendStatusEvents(
        manager,
        ctx,
        saved,
        previousStatus,
        governedOptions,
      );
    }
    return saved;
  }

  async updateWithinTransaction(
    manager: EntityManager,
    ctx: RequestContext,
    candidate: CrmOpportunityEntity,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    const replay = await this.findReplay(manager, ctx, options.idempotencyKey);
    if (replay) return replay;
    const locked = await this.findScopedOpportunity(
      manager,
      ctx,
      candidate.id,
      true,
    );
    this.assertVersion(locked, options.expectedVersion);
    const before = this.projection(locked);
    this.assertImmutableIdentity(locked, candidate);
    const storedContext = locked.businessContext;
    for (const field of MUTABLE_FIELDS) {
      (locked[field] as unknown) = candidate[field];
    }
    locked.businessContext = keepFulfillment(
      storedContext,
      locked.businessContext,
    );
    locked.rowVersion += 1;
    const saved = await manager
      .getRepository(CrmOpportunityEntity)
      .save(locked);
    await this.appendHistory(manager, ctx, {
      ...options,
      opportunity: saved,
      eventType: 'opportunity_updated',
      title: 'Oportunidade atualizada',
      beforeData: before,
      afterData: this.projection(saved),
    });
    return saved;
  }

  async reorder(
    ctx: RequestContext,
    items: Array<{
      id: string;
      stageId: string;
      sortOrder: number;
      expectedVersion?: number;
      reasonCode: string;
    }>,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity[]> {
    return this.dataSource.transaction(async (manager) => {
      const results: CrmOpportunityEntity[] = [];
      for (const item of [...items].sort((a, b) => a.id.localeCompare(b.id))) {
        const moved = await this.moveStageWithinTransaction(
          manager,
          ctx,
          item.id,
          item.stageId,
          {
            ...options,
            expectedVersion: item.expectedVersion,
            sortOrder: item.sortOrder,
            reason: item.reasonCode,
            idempotencyKey: options.idempotencyKey
              ? `${options.idempotencyKey}:${item.id}`.slice(0, 180)
              : undefined,
          },
        );
        results.push(moved.opportunity);
      }
      return results;
    });
  }

  async appendHistory(
    manager: EntityManager,
    ctx: RequestContext,
    input: CrmHistoryInput,
  ): Promise<CrmOpportunityEventEntity> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);
    if (
      input.opportunity.tenantId !== tenantId ||
      input.opportunity.workspaceId !== workspaceId
    ) {
      throw new BadRequestException(
        'Opportunity scope does not match command scope.',
      );
    }
    if (input.idempotencyKey && input.idempotencyKey.length > 180) {
      throw new BadRequestException(
        'Idempotency key must contain at most 180 characters.',
      );
    }

    const correlationId = input.correlationId ?? randomUUID();
    const actor = input.actor ?? {
      type: 'user' as const,
      userId: ctx.userId ?? null,
    };
    const event = manager.getRepository(CrmOpportunityEventEntity).create({
      tenantId,
      workspaceId,
      opportunityId: input.opportunity.id,
      actorType: actor.type,
      actorUserId: actor.userId ?? null,
      actorAgentId: actor.agentId ?? null,
      eventType: input.eventType,
      title: input.title,
      description: input.description ?? null,
      beforeData: input.beforeData ?? {},
      afterData: input.afterData ?? {},
      reason: input.reason ?? null,
      confidence:
        input.confidence === undefined || input.confidence === null
          ? null
          : String(input.confidence),
      metadata: input.metadata ?? {},
      eventVersion: 1,
      idempotencyKey: input.idempotencyKey ?? null,
      correlationId,
      causationId: input.causationId ?? null,
      policyVersion: input.policyVersion ?? null,
    });
    const saved = await manager
      .getRepository(CrmOpportunityEventEntity)
      .save(event);
    const eventName = this.domainEventName(input.eventType);
    const outboxKey = this.outboxKey(saved, input.idempotencyKey);
    await manager.getRepository(InboxDomainOutboxEntity).save(
      manager.getRepository(InboxDomainOutboxEntity).create({
        tenantId,
        workspaceId,
        aggregateType: 'crm_opportunity',
        aggregateId: input.opportunity.id,
        eventName,
        eventVersion: 1,
        idempotencyKey: outboxKey,
        payload: {
          eventId: saved.id,
          opportunityId: input.opportunity.id,
          contactId: input.opportunity.contactId,
          conversationId: input.opportunity.inboxConversationId,
          sourceOpportunityId: input.opportunity.sourceOpportunityId,
          pipelineId: input.opportunity.pipelineId,
          stageId: input.opportunity.stageId,
          eventType: input.eventType,
          reasonCode: input.reason ?? null,
          correlationId,
          causationId: input.causationId ?? null,
          rowVersion: input.opportunity.rowVersion,
          ...(input.payload ?? {}),
        },
        status: 'pending',
        deliveryKind: 'realtime',
        attempts: 0,
        availableAt: new Date(),
        publishedAt: null,
        lockedAt: null,
        lockedBy: null,
        lastError: null,
        deadLetteredAt: null,
        skippedAt: null,
        skipReason: null,
        retainUntil: null,
      }),
    );
    return saved;
  }

  private async appendStatusEvents(
    manager: EntityManager,
    ctx: RequestContext,
    opportunity: CrmOpportunityEntity,
    previousStatus: string,
    options: CrmCommandOptions,
  ): Promise<void> {
    const note = opportunity.metadata?.lossNote;
    // A loss carries what the team wrote about it, so the history keeps the
    // reason and note of each loss even after the opportunity changes again.
    const lossDetail =
      opportunity.status === 'lost'
        ? {
            lostReason: opportunity.lostReason ?? null,
            lostNote: typeof note === 'string' && note.trim() ? note : null,
          }
        : {};
    const winDetail =
      opportunity.status === 'won'
        ? {
            wonReason: opportunity.metadata?.winReason ?? null,
            wonNote: opportunity.metadata?.winNote ?? null,
          }
        : {};
    const afterData = {
      status: opportunity.status,
      pipelineId: opportunity.pipelineId,
      stageId: opportunity.stageId,
      valueAmount: opportunity.valueAmount,
      currency: opportunity.currency,
      ...lossDetail,
      ...winDetail,
    };
    await this.appendHistory(manager, ctx, {
      ...options,
      opportunity,
      eventType: 'status_changed',
      title: 'Status alterado',
      beforeData: { status: previousStatus },
      afterData,
    });
    if (opportunity.status === 'won' || opportunity.status === 'lost') {
      await this.appendHistory(manager, ctx, {
        ...options,
        opportunity,
        eventType: `opportunity_${opportunity.status}`,
        title:
          opportunity.status === 'won'
            ? 'Oportunidade ganha'
            : 'Oportunidade perdida',
        beforeData: { status: previousStatus },
        afterData,
      });
    }
  }

  private async findReplay(
    manager: EntityManager,
    ctx: RequestContext,
    idempotencyKey?: string,
  ): Promise<CrmOpportunityEntity | null> {
    if (!idempotencyKey) return null;
    const event = await manager
      .getRepository(CrmOpportunityEventEntity)
      .findOne({
        where: {
          tenantId: this.requireTenantId(ctx),
          workspaceId: this.requireWorkspaceId(ctx),
          idempotencyKey,
        },
        order: { createdAt: 'ASC' },
      });
    if (!event) return null;
    return this.findScopedOpportunity(manager, ctx, event.opportunityId, false);
  }

  private async findScopedOpportunity(
    manager: EntityManager,
    ctx: RequestContext,
    id: string,
    lock: boolean,
    companyScope?: ReturnType<
      CrmOpportunityCommandService['conversationCompanyScope']
    >,
  ): Promise<CrmOpportunityEntity> {
    const where = {
      id,
      tenantId: this.requireTenantId(ctx),
      workspaceId: this.requireWorkspaceId(ctx),
      deletedAt: IsNull(),
    };
    const opportunity = await manager
      .getRepository(CrmOpportunityEntity)
      .findOne({
        where: companyScope
          ? { ...where, ...companyScope }
          : this.withClientScope(ctx, where),
        ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
    if (!opportunity) throw new NotFoundException('CRM opportunity not found.');
    return opportunity;
  }

  private async findScopedStage(
    manager: EntityManager,
    ctx: RequestContext,
    id: string,
  ): Promise<CrmStageEntity> {
    const stage = await manager.getRepository(CrmStageEntity).findOne({
      where: this.withClientScope(ctx, {
        id,
        tenantId: this.requireTenantId(ctx),
        workspaceId: this.requireWorkspaceId(ctx),
        deletedAt: IsNull(),
      }),
    });
    if (!stage) throw new NotFoundException('CRM stage not found.');
    return stage;
  }

  private async findScopedPipeline(
    manager: EntityManager,
    ctx: RequestContext,
    id: string,
  ): Promise<CrmPipelineEntity> {
    const pipeline = await manager.getRepository(CrmPipelineEntity).findOne({
      where: this.withClientScope(ctx, {
        id,
        tenantId: this.requireTenantId(ctx),
        workspaceId: this.requireWorkspaceId(ctx),
        deletedAt: IsNull(),
      }),
      lock: { mode: 'pessimistic_read' },
    });
    if (!pipeline) throw new NotFoundException('CRM pipeline not found.');
    return pipeline;
  }

  private async uniqueLifecycleStage(
    manager: EntityManager,
    ctx: RequestContext,
    pipelineId: string,
    status: 'won' | 'lost',
  ): Promise<CrmStageEntity> {
    const flag = status === 'won' ? 'isWonStage' : 'isLostStage';
    const stages = await manager.getRepository(CrmStageEntity).find({
      where: [
        this.withClientScope(ctx, {
          tenantId: this.requireTenantId(ctx),
          workspaceId: this.requireWorkspaceId(ctx),
          pipelineId,
          type: status,
          deletedAt: IsNull(),
        }),
        this.withClientScope(ctx, {
          tenantId: this.requireTenantId(ctx),
          workspaceId: this.requireWorkspaceId(ctx),
          pipelineId,
          [flag]: true,
          deletedAt: IsNull(),
        }),
      ],
      take: 3,
    });
    const unique = [
      ...new Map(stages.map((stage) => [stage.id, stage])).values(),
    ];
    if (unique.length !== 1) {
      throw new ConflictException(
        `Pipeline must have exactly one ${status} stage; found ${unique.length}.`,
      );
    }
    return unique[0];
  }

  private async firstOpenStage(
    manager: EntityManager,
    ctx: RequestContext,
    pipelineId: string,
    companyScope?: ReturnType<
      CrmOpportunityCommandService['conversationCompanyScope']
    >,
  ): Promise<CrmStageEntity> {
    const where = {
      tenantId: this.requireTenantId(ctx),
      workspaceId: this.requireWorkspaceId(ctx),
      pipelineId,
      type: 'open',
      isWonStage: false,
      isLostStage: false,
      deletedAt: IsNull(),
    };
    const stages = await manager.getRepository(CrmStageEntity).find({
      where: companyScope
        ? { ...where, ...companyScope }
        : this.withClientScope(ctx, where),
      order: { sortOrder: 'ASC', createdAt: 'ASC' },
      take: 1,
    });
    if (!stages[0]) {
      throw new ConflictException('Pipeline does not have an open stage.');
    }
    return stages[0];
  }

  private async nextSortOrder(
    manager: EntityManager,
    ctx: RequestContext,
    pipelineId: string,
    stageId: string,
  ): Promise<number> {
    const last = await manager.getRepository(CrmOpportunityEntity).findOne({
      where: this.withClientScope(ctx, {
        tenantId: this.requireTenantId(ctx),
        workspaceId: this.requireWorkspaceId(ctx),
        pipelineId,
        stageId,
        deletedAt: IsNull(),
      }),
      order: { sortOrder: 'DESC' },
    });
    return (last?.sortOrder ?? -1) + 1;
  }

  private async resolveMoveSortOrder(
    manager: EntityManager,
    ctx: RequestContext,
    opportunity: CrmOpportunityEntity,
    stageId: string,
    beforeOpportunityId?: string | null,
  ): Promise<number> {
    if (!beforeOpportunityId) {
      return this.nextSortOrder(manager, ctx, opportunity.pipelineId, stageId);
    }
    if (beforeOpportunityId === opportunity.id) return opportunity.sortOrder;

    const before = await this.findScopedOpportunity(
      manager,
      ctx,
      beforeOpportunityId,
      true,
    );
    if (
      before.pipelineId !== opportunity.pipelineId ||
      before.stageId !== stageId
    ) {
      throw new BadRequestException(
        'Order reference does not belong to the target stage.',
      );
    }

    const clientId = ctx.managedContext?.clientId ?? null;
    const targetSortOrder = before.sortOrder;
    await manager.query(
      `UPDATE crm_opportunities
          SET sort_order = sort_order + 1,
              row_version = row_version + 1,
              updated_at = now()
        WHERE tenant_id = $1
          AND workspace_id = $2
          AND pipeline_id = $3
          AND stage_id = $4
          AND id <> $5
          AND sort_order >= $6
          AND deleted_at IS NULL
          AND ($7::text IS NULL OR metadata ->> 'clientId' = $7::text)`,
      [
        this.requireTenantId(ctx),
        this.requireWorkspaceId(ctx),
        opportunity.pipelineId,
        stageId,
        opportunity.id,
        targetSortOrder,
        clientId,
      ],
    );
    return targetSortOrder;
  }

  /**
   * The reason and note of a loss. The note belongs to this loss only: it is
   * stored in `metadata.lossNote` (an empty note clears it) and the status
   * events carry both, so the history keeps each loss's own.
   */
  private applyLoss(
    opportunity: CrmOpportunityEntity,
    reason: string | null | undefined,
    note: string | null | undefined,
  ): void {
    if (reason !== undefined) opportunity.lostReason = reason?.trim() || null;
    if (note === undefined) return;
    const metadata = { ...(opportunity.metadata ?? {}) };
    const trimmed = note?.trim();
    if (trimmed) metadata.lossNote = trimmed;
    else delete metadata.lossNote;
    opportunity.metadata = metadata;
  }

  private statusForStage(stage: CrmStageEntity): string {
    if (stage.isWonStage || stage.type === 'won') return 'won';
    if (stage.isLostStage || stage.type === 'lost') return 'lost';
    return 'open';
  }

  private applyWin(
    opportunity: CrmOpportunityEntity,
    win: CrmCommandOptions['win'],
  ): void {
    const metadata = { ...(opportunity.metadata ?? {}) };
    const reason = win?.reason?.trim();
    const note = win?.note?.trim();
    if (reason) metadata.winReason = reason;
    else delete metadata.winReason;
    if (note) metadata.winNote = note;
    else delete metadata.winNote;
    opportunity.metadata = metadata;
  }

  private applyTerminalTimestamps(
    opportunity: CrmOpportunityEntity,
    status: string,
    previousStatus: string,
  ): void {
    if (status === 'won') {
      opportunity.wonAt ??= new Date();
      opportunity.lostAt = null;
      opportunity.lostReason = null;
    } else if (status === 'lost') {
      opportunity.lostAt ??= new Date();
      opportunity.wonAt = null;
    } else if (status === 'open' && previousStatus !== 'open') {
      opportunity.wonAt = null;
      opportunity.lostAt = null;
      opportunity.lostReason = null;
    }
  }

  private assertVersion(
    opportunity: CrmOpportunityEntity,
    expectedVersion?: number,
  ): void {
    if (
      expectedVersion !== undefined &&
      opportunity.rowVersion !== expectedVersion
    ) {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_VERSION_CONFLICT',
        message: 'Opportunity was changed by another request.',
        expectedVersion,
        currentVersion: opportunity.rowVersion,
      });
    }
  }

  private assertImmutableIdentity(
    current: CrmOpportunityEntity,
    candidate: CrmOpportunityEntity,
  ): void {
    if (candidate.inboxConversationId !== current.inboxConversationId) {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_IDENTITY_IMMUTABLE',
        reasonCode: 'conversation_link_immutable',
        message:
          'The primary conversation link is managed by governed commands.',
      });
    }
    if (
      current.sourceOpportunityId &&
      candidate.contactId !== current.contactId
    ) {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_IDENTITY_IMMUTABLE',
        reasonCode: 'lineage_contact_immutable',
        message: 'A derived opportunity must preserve its canonical contact.',
      });
    }
  }

  private assertPipelineTransferReason(options: CrmCommandOptions): void {
    const mode = options.transferMode ?? 'manual';
    const allowed =
      mode === 'handoff'
        ? ['handoff_pipeline_transfer']
        : ['manual_pipeline_transfer', 'sales_process_reroute'];
    if (!options.reason || !allowed.includes(options.reason)) {
      throw new BadRequestException({
        code: 'CRM_PIPELINE_TRANSFER_BLOCKED',
        reasonCode: 'transfer_reason_not_allowed',
        message: 'The transfer reason is not allowed by the active policy.',
      });
    }
  }

  private assertCopyReason(reason?: string | null): void {
    if (
      !reason ||
      ![
        'distinct_negotiation',
        'parallel_sales_process',
        'commercial_expansion',
      ].includes(reason)
    ) {
      throw new BadRequestException({
        code: 'CRM_OPPORTUNITY_COPY_BLOCKED',
        reasonCode: 'copy_reason_not_allowed',
        message: 'The copy reason is not allowed by the active policy.',
      });
    }
  }

  private assertReconversionReason(reason?: string | null): void {
    if (
      !reason ||
      !['new_conversion', 'renewed_interest', 'new_sales_cycle'].includes(
        reason,
      )
    ) {
      throw new BadRequestException({
        code: 'CRM_OPPORTUNITY_RECONVERSION_BLOCKED',
        reasonCode: 'reconversion_reason_not_allowed',
        message: 'The reconversion reason is not allowed by the active policy.',
      });
    }
  }

  private assertDerivedTarget(
    source: CrmOpportunityEntity,
    pipeline: CrmPipelineEntity,
    stage: CrmStageEntity,
    requireInitialStage: boolean,
  ): void {
    const code = requireInitialStage
      ? 'CRM_OPPORTUNITY_RECONVERSION_BLOCKED'
      : 'CRM_OPPORTUNITY_COPY_BLOCKED';
    if (pipeline.status !== 'active') {
      throw new ConflictException({
        code,
        reasonCode: 'target_pipeline_inactive',
        message: 'The target pipeline is not active.',
      });
    }
    if (stage.pipelineId !== pipeline.id) {
      throw new BadRequestException({
        code,
        reasonCode: 'target_stage_pipeline_mismatch',
        message: 'The target stage does not belong to the target pipeline.',
      });
    }
    if (this.statusForStage(stage) !== 'open') {
      throw new ConflictException({
        code,
        reasonCode: 'target_stage_terminal',
        message: 'A derived opportunity requires a non-terminal target stage.',
      });
    }
    if (requireInitialStage && !stage.isInitialStage) {
      throw new ConflictException({
        code,
        reasonCode: 'target_stage_not_initial',
        message: 'Reconversion must start in the configured initial stage.',
      });
    }
    if (pipeline.businessMode !== source.businessMode) {
      throw new ConflictException({
        code,
        reasonCode: 'business_mode_mismatch',
        message: 'The target pipeline must use the source business mode.',
      });
    }
  }

  private async assertConversationAvailableForReconversion(
    manager: EntityManager,
    ctx: RequestContext,
    source: CrmOpportunityEntity,
  ): Promise<InboxConversationEntity | null> {
    if (!source.inboxConversationId) return null;
    const conversation = await manager
      .getRepository(InboxConversationEntity)
      .findOne({
        where: {
          id: source.inboxConversationId,
          tenantId: this.requireTenantId(ctx),
          workspaceId: this.requireWorkspaceId(ctx),
        },
        lock: { mode: 'pessimistic_write' },
      });
    if (!conversation || conversation.contactId !== source.contactId) {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_RECONVERSION_BLOCKED',
        reasonCode: 'conversation_contact_mismatch',
        message: 'The primary conversation no longer matches the contact.',
      });
    }
    if (
      conversation.opportunityId &&
      conversation.opportunityId !== source.id
    ) {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_RECONVERSION_BLOCKED',
        reasonCode: 'source_not_primary',
        message:
          'Only the primary conversation opportunity can be reconverted.',
      });
    }
    const active = await manager.getRepository(CrmOpportunityEntity).findOne({
      where: {
        tenantId: source.tenantId,
        workspaceId: source.workspaceId,
        inboxConversationId: source.inboxConversationId,
        status: 'open',
        deletedAt: IsNull(),
      },
      lock: { mode: 'pessimistic_write' },
    });
    if (active) {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_RECONVERSION_BLOCKED',
        reasonCode: 'active_opportunity_exists',
        message: 'The conversation already has an active opportunity.',
      });
    }
    return conversation;
  }

  private async assertConversationAvailableForCreation(
    manager: EntityManager,
    ctx: RequestContext,
    opportunity: CrmOpportunityEntity,
  ): Promise<InboxConversationEntity | null> {
    if (!opportunity.inboxConversationId) return null;
    await manager.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [
        `${opportunity.tenantId}:${opportunity.workspaceId}:${opportunity.inboxConversationId}:opportunity`,
      ],
    );
    const conversation = await manager
      .getRepository(InboxConversationEntity)
      .findOne({
        where: {
          id: opportunity.inboxConversationId,
          tenantId: this.requireTenantId(ctx),
          workspaceId: this.requireWorkspaceId(ctx),
        },
        lock: { mode: 'pessimistic_write' },
      });
    if (!conversation) {
      throw new NotFoundException('Inbox conversation not found.');
    }
    if (
      !conversation.contactId ||
      conversation.contactId !== opportunity.contactId
    ) {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_CREATION_BLOCKED',
        reasonCode: 'conversation_contact_mismatch',
        message:
          'The opportunity must reuse the conversation canonical contact.',
      });
    }
    const previous = await manager.getRepository(CrmOpportunityEntity).findOne({
      where: {
        tenantId: opportunity.tenantId,
        workspaceId: opportunity.workspaceId,
        inboxConversationId: opportunity.inboxConversationId,
        deletedAt: IsNull(),
      },
      order: { createdAt: 'DESC' },
      lock: { mode: 'pessimistic_write' },
    });
    if (previous) {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_CREATION_BLOCKED',
        reasonCode:
          previous.status === 'open'
            ? 'active_opportunity_exists'
            : 'terminal_opportunity_requires_reconversion',
        message:
          previous.status === 'open'
            ? 'The conversation already has an active opportunity.'
            : 'Use the explicit reconversion command after a terminal cycle.',
      });
    }
    if (conversation.opportunityId) {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_CREATION_BLOCKED',
        reasonCode: 'conversation_primary_pointer_occupied',
        message: 'The conversation already points to another opportunity.',
      });
    }
    return conversation;
  }

  private async uniqueInitialStage(
    manager: EntityManager,
    ctx: RequestContext,
    pipelineId: string,
  ): Promise<CrmStageEntity> {
    const stages = await manager.getRepository(CrmStageEntity).find({
      where: this.withClientScope(ctx, {
        tenantId: this.requireTenantId(ctx),
        workspaceId: this.requireWorkspaceId(ctx),
        pipelineId,
        isInitialStage: true,
        deletedAt: IsNull(),
      }),
      take: 2,
    });
    if (stages.length !== 1 || this.statusForStage(stages[0]) !== 'open') {
      throw new ConflictException({
        code: 'CRM_OPPORTUNITY_RECONVERSION_BLOCKED',
        reasonCode: 'initial_stage_unresolved',
        message:
          'The target pipeline must have exactly one open initial stage.',
      });
    }
    return stages[0];
  }

  private derivedTitle(
    requested: string | undefined,
    fallback: string,
  ): string {
    const title = requested?.trim() || fallback.trim();
    if (!title) {
      throw new BadRequestException('Opportunity title is required.');
    }
    return title.slice(0, 180);
  }

  private derivedMetadata(
    source: CrmOpportunityEntity,
    creationKind: 'copy' | 'reconversion',
    reason?: string | null,
  ): Record<string, unknown> {
    const clientId =
      typeof source.metadata?.clientId === 'string'
        ? source.metadata.clientId
        : null;
    const operatingMode =
      source.metadata?.operatingMode === 'client' ? 'client' : 'agency';
    return {
      creationKind,
      sourceOpportunityId: source.id,
      creationReason: reason ?? null,
      operatingMode,
      clientId,
      sourceProvenance: 'crm_opportunity_lineage',
    };
  }

  private projection(
    opportunity: CrmOpportunityEntity,
  ): Record<string, unknown> {
    return {
      opportunityId: opportunity.id,
      contactId: opportunity.contactId,
      conversationId: opportunity.inboxConversationId,
      sourceOpportunityId: opportunity.sourceOpportunityId,
      pipelineId: opportunity.pipelineId,
      stageId: opportunity.stageId,
      status: opportunity.status,
      assignedUserId: opportunity.assignedUserId,
      // The drawer history shows "Valor: antes → depois" from these two.
      valueAmount: opportunity.valueAmount,
      currency: opportunity.currency,
      sortOrder: opportunity.sortOrder,
      rowVersion: opportunity.rowVersion,
    };
  }

  /**
   * A non-human, automatic mover: an automation executor or an agent (`ai`).
   * These are the actors a `manual` card refuses. `system` moves (internal
   * reconciliation) are neither refused nor cause a flip. Actor is optional; an
   * absent actor is treated as a human (`user`), matching {@link appendHistory}.
   */
  private isAutonomousActor(actor?: CrmCommandActor): boolean {
    return actor?.type === 'automation' || actor?.type === 'ai';
  }

  /** A human operator. Absent actor defaults to human, as elsewhere in this service. */
  private isHumanActor(actor?: CrmCommandActor): boolean {
    return !actor || actor.type === 'user';
  }

  /**
   * Whether the card belongs to LeadFlow (as opposed to Agency Sales, which
   * shares this table). Only LeadFlow cards flip to `manual` on a human move and
   * emit the autonomy audit event — Agency Sales behaviour is left untouched.
   *
   * LeadFlow provenance signals set by the Inbox governed-action worker and the
   * LeadFlow CRM: a linked Inbox conversation, a `leadflow`-prefixed source, or
   * LeadFlow scoping in metadata (`clientId` / `origin: 'leadflow_inbox'`).
   */
  private isLeadFlowManaged(opportunity: CrmOpportunityEntity): boolean {
    if (opportunity.inboxConversationId) return true;
    if (
      typeof opportunity.source === 'string' &&
      opportunity.source.startsWith('leadflow')
    ) {
      return true;
    }
    const metadata = opportunity.metadata ?? {};
    return (
      typeof metadata.clientId === 'string' ||
      metadata.origin === 'leadflow_inbox'
    );
  }

  /** A distribution refusal: a clean "nothing to distribute", never a fault. */
  private blockDistribution(reasonCode: string, message: string): never {
    throw new ConflictException({
      code: 'CRM_LEAD_DISTRIBUTION_BLOCKED',
      reasonCode,
      message,
    });
  }

  /** The pipeline's participants, plus its owner as a last eligible resort. */
  private eligibleAssignees(pipeline: CrmPipelineEntity): string[] {
    const participants = Array.isArray(pipeline.allowedUserIds)
      ? pipeline.allowedUserIds.filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        )
      : [];
    const pool = [...participants];
    if (pipeline.ownerUserId && !pool.includes(pipeline.ownerUserId)) {
      pool.push(pipeline.ownerUserId);
    }
    return pool;
  }

  /** The last user round_robin assigned in this pipeline, from its metadata. */
  private readDistributionCursor(pipeline: CrmPipelineEntity): string | null {
    const cursor = (pipeline.metadata ?? {}).distributionCursorUserId;
    return typeof cursor === 'string' ? cursor : null;
  }

  /** Open-opportunity counts per eligible user, for the least_volume rule. */
  private async openOpportunityLoads(
    manager: EntityManager,
    ctx: RequestContext,
    pipelineId: string,
    eligible: string[],
  ): Promise<Record<string, number>> {
    const rows = await manager
      .getRepository(CrmOpportunityEntity)
      .createQueryBuilder('o')
      .select('o.assigned_user_id', 'userId')
      .addSelect('COUNT(*)', 'count')
      .where('o.tenant_id = :tenantId', { tenantId: this.requireTenantId(ctx) })
      .andWhere('o.workspace_id = :workspaceId', {
        workspaceId: this.requireWorkspaceId(ctx),
      })
      .andWhere('o.pipeline_id = :pipelineId', { pipelineId })
      .andWhere('o.status = :status', { status: 'open' })
      .andWhere('o.deleted_at IS NULL')
      .andWhere('o.assigned_user_id IN (:...eligible)', { eligible })
      .groupBy('o.assigned_user_id')
      .getRawMany<{ userId: string; count: string }>();
    const loads: Record<string, number> = {};
    for (const row of rows) loads[row.userId] = Number(row.count);
    return loads;
  }

  private domainEventName(eventType: string): string {
    const names: Record<string, string> = {
      opportunity_created: 'leadflow.crm.opportunity.created',
      opportunity_copied: 'leadflow.crm.opportunity.copied',
      opportunity_reconverted: 'leadflow.crm.opportunity.reconverted',
      opportunity_updated: 'leadflow.crm.opportunity.updated',
      stage_changed: 'leadflow.crm.opportunity.stage.changed',
      status_changed: 'leadflow.crm.opportunity.status.changed',
      opportunity_won: 'leadflow.crm.opportunity.won',
      opportunity_lost: 'leadflow.crm.opportunity.lost',
      pipeline_exited: 'leadflow.crm.opportunity.pipeline.exited',
      stage_exited: 'leadflow.crm.opportunity.stage.exited',
      pipeline_transferred: 'leadflow.crm.opportunity.pipeline.transferred',
      pipeline_entered: 'leadflow.crm.opportunity.pipeline.entered',
      stage_entered: 'leadflow.crm.opportunity.stage.entered',
      autonomy_mode_changed: 'leadflow.crm.opportunity.autonomy_mode.changed',
      fulfillment_changed: 'leadflow.crm.opportunity.fulfillment.changed',
      owner_assigned: 'leadflow.crm.opportunity.owner_assigned',
    };
    return names[eventType] ?? 'leadflow.crm.opportunity.updated';
  }

  /**
   * Rescores a deal after the command that changed it has committed.
   *
   * Deliberately outside the command's transaction. Scoring takes its own
   * advisory lock and reads other domains; nesting it would invite lock-order
   * deadlocks, and a scoring failure would roll back a legitimate stage change.
   * The trade is that the score trails the command by milliseconds — acceptable,
   * because nothing acts on the score yet, and the alternative risks losing real
   * CRM writes.
   */
  private async scoreAfterCommand(
    ctx: RequestContext,
    opportunityId: string,
    reason: LeadScoreCalculationReason,
  ): Promise<void> {
    await this.leadScore.recalculateQuietly(ctx, { opportunityId, reason });
  }

  private outboxKey(
    event: CrmOpportunityEventEntity,
    commandKey?: string,
  ): string {
    const source = commandKey
      ? `${commandKey}:${event.eventType}`
      : `event:${event.id}`;
    return `crm:${createHash('sha256').update(source).digest('hex')}`;
  }

  private withClientScope<T extends Record<string, unknown>>(
    ctx: RequestContext,
    where: T,
  ): T {
    const clientId = ctx.managedContext?.clientId ?? null;
    if (!clientId) return where;
    return {
      ...where,
      metadata: Raw((alias) => `${alias} ->> 'clientId' = :managedClientId`, {
        managedClientId: clientId,
      }),
    };
  }

  private requireTenantId(ctx: RequestContext): string {
    if (!ctx.tenantId)
      throw new BadRequestException('Tenant context is required.');
    return ctx.tenantId;
  }

  private requireWorkspaceId(ctx: RequestContext): string {
    if (!ctx.workspaceId) {
      throw new BadRequestException('Workspace context is required.');
    }
    return ctx.workspaceId;
  }
}

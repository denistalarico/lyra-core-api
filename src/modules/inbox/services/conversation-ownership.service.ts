import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import {
  AgencyWorkspaceUserEntity as WorkspaceUserEntity,
  AgencyUserProfileEntity as UserProfileEntity,
} from '../../agency/entities/agency-settings.entities';
import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import { CrmPipelineEntity } from '../../crm/entities/crm-pipeline.entity';
import { CrmStageEntity } from '../../crm/entities/crm-stage.entity';
import { CrmOpportunityCommandService } from '../../crm/services/crm-opportunity-command.service';
import { LeadFlowAgentEntity } from '../../leadflow-agents/entities/leadflow-agent.entity';
import { InboxAgentDecisionEntity } from '../entities/inbox-agent-decision.entity';
import { InboxChannelEntity } from '../entities/inbox-channel.entity';
import {
  InboxConversationEntity,
  InboxConversationOwnershipState,
} from '../entities/inbox-conversation.entity';
import { InboxConversationEventEntity } from '../entities/inbox-conversation-event.entity';
import { recordQualificationTransition } from './qualification-transition.recorder';
import { InboxDomainOutboxEntity } from '../entities/inbox-domain-outbox.entity';
import { InboxProcessingBatchEntity } from '../entities/inbox-processing-batch.entity';
import { InboxNotificationPublisher } from './inbox-notification.publisher';
import { InboxHandoffWhatsAppNotifier } from './inbox-handoff-whatsapp.notifier';
import { hasLeadFlowOutboundOptOut } from './leadflow-contact-opt-out';
import { AgentActivationPolicyService } from './agent-activation-policy.service';
import { extendInboxDebounce } from './inbox-debounce';
import {
  isInboundFiltered,
  readInboundFilter,
  closeInboundScreening,
  isInboundScreeningOpen,
  trustInboundSender,
} from './inbound-solicitation.state';
import { InboxMessageEntity } from '../entities/inbox-message.entity';
import { resolveInboxCompanyScope } from '../inbox-company-scope';

export type ConversationOwnershipAction =
  | 'request_handoff'
  | 'assume'
  | 'pause'
  | 'return_ai'
  | 'close'
  | 'reopen';

export type HandoffOpportunityTransfer = {
  pipelineId: string | null;
  stageId: string | null;
  idempotencyKey: string;
  agentId?: string | null;
};

/**
 * Para quem o handoff foi roteado (rota de transferência do agente de
 * Recepção). O destino já passou pela escolha do modelo e pelo catálogo; aqui
 * ele é validado de novo no momento do envio.
 *
 * `user`: `userId` é a pessoa. `pipeline`: o handoff leva a oportunidade ao
 * pipeline e `userId` passa a ser quem recebeu a oportunidade lá (preenchido
 * por `routeToPipeline`; null = ninguém, e o handoff segue pelo caminho de
 * sempre, com `fallbackReason` registrado).
 */
export type HandoffRouting = {
  routeId: string;
  /** `model`: o modelo escolheu a rota. `default`: valeu a rota padrão. */
  source: 'model' | 'default';
  targetType: 'user' | 'pipeline';
  userId: string | null;
  pipelineId?: string | null;
  stageId?: string | null;
  /** Base das chaves de idempotência da transferência e da distribuição. */
  idempotencyKey?: string;
  agentId?: string | null;
  fallbackReason?: string | null;
  /** Só ids e rótulos curtos: vão para o evento da conversa. */
  detail?: Record<string, string | boolean | null>;
};

@Injectable()
export class ConversationOwnershipService {
  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    @Optional()
    private readonly notificationPublisher?: InboxNotificationPublisher,
    @Optional()
    private readonly opportunityCommands?: CrmOpportunityCommandService,
    @Optional()
    private readonly whatsAppNotifier?: InboxHandoffWhatsAppNotifier,
    @Optional()
    private readonly activationPolicy?: AgentActivationPolicyService,
  ) {}

  /**
   * "Not spam" (§8B.3): trusts the sender in this company and gives the
   * conversation back to the agent, under the same activation rules as any
   * lead. It answers now only inside the channel's reply window; otherwise on
   * the next message.
   */
  async confirmNotSpam(
    ctx: RequestContext,
    conversationId: string,
  ): Promise<InboxConversationEntity> {
    if (!ctx.workspaceId)
      throw new BadRequestException('Workspace context is required.');
    if (!ctx.userId) throw new BadRequestException('User context is required.');
    return this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(InboxConversationEntity);
      const conversation = await repository.findOne({
        where: {
          id: conversationId,
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (!conversation)
        throw new NotFoundException('Inbox conversation not found.');
      await this.assertManagedContext(manager, ctx, conversation);
      if (!isInboundFiltered(conversation)) return conversation;

      // Kept in the event: how often each rule is wrong (§8B.3).
      const flagged = readInboundFilter(conversation);
      const occurredAt = new Date();
      await recordQualificationTransition(manager, {
        conversation,
        previousStatus: conversation.qualificationStatus,
        newStatus: 'qualified',
        reason: 'not_spam_confirmed',
        actor: { type: 'user', userId: ctx.userId ?? null },
        occurredAt,
      });
      conversation.qualificationStatus = 'qualified';
      conversation.qualificationReason = 'not_spam_confirmed';
      conversation.metadata = trustInboundSender(
        conversation.metadata,
        ctx.userId ?? null,
      );
      await this.reactivateAfterNotSpam(manager, conversation, occurredAt);
      const saved = await repository.save(conversation);
      await manager.getRepository(InboxConversationEventEntity).save({
        tenantId: saved.tenantId,
        workspaceId: saved.workspaceId,
        conversationId: saved.id,
        eventType: 'conversation_not_spam',
        actorType: 'user',
        actorUserId: ctx.userId ?? null,
        payload: {
          ownershipState: saved.ownershipState,
          kind: flagged?.kind ?? null,
          signal: flagged?.signal ?? null,
        },
      });
      return saved;
    });
  }

  private async reactivateAfterNotSpam(
    manager: EntityManager,
    conversation: InboxConversationEntity,
    occurredAt: Date,
  ) {
    if (
      conversation.ownershipState !== 'paused' ||
      ['resolved', 'closed', 'archived'].includes(conversation.status) ||
      hasLeadFlowOutboundOptOut(conversation) ||
      !this.activationPolicy
    ) {
      return;
    }
    if (!conversation.channelId) return;
    const channel = await manager.getRepository(InboxChannelEntity).findOneBy({
      id: conversation.channelId,
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
    });
    if (!channel) return;
    const inbound = await manager.getRepository(InboxMessageEntity).findOne({
      where: {
        tenantId: conversation.tenantId,
        workspaceId: conversation.workspaceId,
        conversationId: conversation.id,
        direction: 'inbound',
      },
      order: { occurredAt: 'DESC' },
    });
    const activation = await this.activationPolicy.evaluate({
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      channelId: channel.id,
      messageText: inbound?.content,
      qualificationStatus: 'qualified',
    });
    if (!activation.wouldActivate) return;
    conversation.ownershipState = 'ai_active';
    conversation.ownershipVersion += 1;
    conversation.ownershipChangedAt = occurredAt;
    conversation.ownershipReason = 'not_spam_confirmed';
    conversation.aiEnabled = true;
    conversation.assignedAgentId =
      activation.resolved.agentId ?? channel.defaultAgentId;
    const windowOpen =
      inbound &&
      (conversation.source === 'sms' ||
        occurredAt.getTime() - inbound.occurredAt.getTime() <
          24 * 60 * 60 * 1000);
    if (windowOpen) {
      await extendInboxDebounce(manager, channel, conversation);
    }
  }

  async requestHandoff(
    ctx: RequestContext,
    conversationId: string,
    reason?: string,
    transfer?: HandoffOpportunityTransfer,
    routing?: HandoffRouting,
  ): Promise<InboxConversationEntity> {
    // Rota para pipeline: a oportunidade vai antes, porque quem a recebe é
    // quem a conversa e o aviso do handoff passam a ter. Qualquer falha cai no
    // handoff de sempre (inclusive na transferência herdada): o contato nunca
    // fica sem destino.
    let effective = routing;
    let routedToPipeline = false;
    if (routing?.targetType === 'pipeline') {
      const routed = await this.routeToPipeline(ctx, conversationId, routing);
      effective = routed.routing;
      routedToPipeline = routed.transferred;
    }
    const conversation = await this.transition(
      ctx,
      conversationId,
      'request_handoff',
      reason,
      undefined,
      undefined,
      effective,
    );
    // A rota que levou a oportunidade ao pipeline substitui a transferência
    // herdada: as duas juntas moveriam o mesmo negócio duas vezes.
    if (!transfer || routedToPipeline) return conversation;

    try {
      if (!transfer.pipelineId || !transfer.stageId) {
        throw new Error('handoff_transfer_configuration_invalid');
      }
      if (!this.opportunityCommands) {
        throw new Error('crm_command_authority_unavailable');
      }
      const opportunity = conversation.opportunityId
        ? await this.dataSource.getRepository(CrmOpportunityEntity).findOneBy({
            id: conversation.opportunityId,
            tenantId: conversation.tenantId,
            workspaceId: conversation.workspaceId,
          })
        : await this.dataSource.getRepository(CrmOpportunityEntity).findOne({
            where: {
              inboxConversationId: conversation.id,
              tenantId: conversation.tenantId,
              workspaceId: conversation.workspaceId,
              status: 'open',
            },
            order: { createdAt: 'DESC' },
          });
      if (!opportunity) throw new Error('handoff_opportunity_missing');
      const result = await this.opportunityCommands.transferPipeline(
        ctx,
        opportunity.id,
        transfer.pipelineId,
        transfer.stageId,
        {
          actor: transfer.agentId
            ? { type: 'ai', agentId: transfer.agentId }
            : { type: 'system' },
          expectedVersion: opportunity.rowVersion,
          idempotencyKey: transfer.idempotencyKey,
          correlationId: conversation.id,
          causationId: conversation.id,
          reason: 'handoff_pipeline_transfer',
          transferMode: 'handoff',
          metadata: {
            conversationId: conversation.id,
            ownershipVersion: conversation.ownershipVersion,
          },
        },
      );
      return this.recordHandoffTransferOutcome(
        ctx,
        conversation,
        transfer,
        'completed',
        null,
        result.opportunity.id,
      );
    } catch (error) {
      return this.recordHandoffTransferOutcome(
        ctx,
        conversation,
        transfer,
        'failed',
        ownershipErrorCode(error),
        conversation.opportunityId,
      );
    }
  }

  /**
   * Failure fallback for the autonomous runtime. The expected-state guard is
   * checked while holding the conversation lock, so a concurrent human
   * takeover can never be overwritten by a late provider failure.
   */
  async requestHandoffIfAiOwner(
    ctx: RequestContext,
    conversationId: string,
    reason: string,
    expectedOwnershipVersion?: number,
  ): Promise<InboxConversationEntity> {
    return this.transition(
      ctx,
      conversationId,
      'request_handoff',
      reason,
      'ai_active',
      expectedOwnershipVersion,
    );
  }

  async transition(
    ctx: RequestContext,
    conversationId: string,
    action: ConversationOwnershipAction,
    reason?: string,
    expectedOwnershipState?: InboxConversationOwnershipState,
    expectedOwnershipVersion?: number,
    routing?: HandoffRouting,
  ) {
    if (!ctx.workspaceId)
      throw new BadRequestException('Workspace context is required.');
    if (
      (action === 'assume' ||
        action === 'return_ai' ||
        action === 'pause' ||
        action === 'close' ||
        action === 'reopen') &&
      !ctx.userId
    ) {
      throw new BadRequestException('User context is required.');
    }
    const result = await this.dataSource.transaction(async (manager) => {
      const conversation = await manager
        .getRepository(InboxConversationEntity)
        .findOne({
          where: {
            id: conversationId,
            tenantId: ctx.tenantId,
            workspaceId: ctx.workspaceId,
          },
          lock: { mode: 'pessimistic_write' },
        });
      if (!conversation)
        throw new NotFoundException('Inbox conversation not found.');
      await this.assertManagedContext(manager, ctx, conversation);

      if (
        (action === 'reopen' &&
          (conversation.status === 'archived' ||
            (conversation.status !== 'closed' &&
              conversation.ownershipState !== 'closed'))) ||
        (expectedOwnershipState &&
          conversation.ownershipState !== expectedOwnershipState) ||
        (expectedOwnershipVersion !== undefined &&
          conversation.ownershipVersion !== expectedOwnershipVersion)
      ) {
        return {
          conversation,
          handoffRecipientUserIds: [] as string[],
          channelClientId: null as string | null,
          publishHandoffNotification: false,
        };
      }

      if (
        action === 'request_handoff' &&
        conversation.ownershipState === 'handoff_requested'
      ) {
        return {
          conversation,
          handoffRecipientUserIds: [] as string[],
          channelClientId: null as string | null,
          publishHandoffNotification: false,
        };
      }

      if (
        action === 'assume' &&
        conversation.ownershipState === 'human_active'
      ) {
        if (conversation.assignedUserId === ctx.userId) {
          return {
            conversation,
            handoffRecipientUserIds: [] as string[],
            channelClientId: null as string | null,
            publishHandoffNotification: false,
          };
        }
        // Sem responsável (ex.: atribuição removida) a conversa está livre —
        // qualquer operador pode assumir sem conflito.
        if (conversation.assignedUserId) {
          throw new ConflictException(
            'Conversation is already owned by another user.',
          );
        }
      }
      if (
        action === 'return_ai' &&
        (conversation.qualificationStatus === 'internal' ||
          hasLeadFlowOutboundOptOut(conversation))
      ) {
        throw new ConflictException(
          'This conversation is not eligible for automatic replies.',
        );
      }

      // Handing a flagged thread to the agent is also saying "not spam".
      if (action === 'return_ai' && isInboundFiltered(conversation)) {
        conversation.metadata = trustInboundSender(
          conversation.metadata,
          ctx.userId ?? null,
        );
      }

      // A person took part: it is no longer an unknown first contact, and a
      // follow-up held by an "unclear" verdict is released.
      if (
        (action === 'assume' || action === 'return_ai') &&
        isInboundScreeningOpen(conversation)
      ) {
        conversation.metadata = closeInboundScreening(conversation.metadata);
      }

      // A human activation is an explicit qualification signal. This also
      // unlocks conversations created before Instagram became a lead-eligible
      // channel, while the internal-contact and opt-out guards above remain
      // authoritative.
      if (
        action === 'return_ai' &&
        conversation.qualificationStatus !== 'qualified'
      ) {
        const previousQualification = conversation.qualificationStatus;
        conversation.qualificationStatus = 'qualified';
        conversation.qualificationReason = 'manual_ai_activation';
        await recordQualificationTransition(manager, {
          conversation,
          previousStatus: previousQualification,
          newStatus: 'qualified',
          reason: 'manual_ai_activation',
          actor: { type: 'user', userId: ctx.userId ?? null },
          occurredAt: new Date(),
        });
      }

      const previousVersion = conversation.ownershipVersion;
      let routedUserId: string | null = null;
      const next = this.resolveTransition(action, conversation);
      conversation.ownershipState = next;
      conversation.ownershipVersion += 1;
      conversation.ownershipReason = reason?.trim().slice(0, 180) || action;
      conversation.ownershipChangedAt = new Date();
      conversation.aiEnabled = next === 'ai_active';
      if (action === 'reopen') {
        conversation.status = 'open';
        conversation.closedAt = null;
        conversation.assignedAgentId = null;
      } else if (next === 'human_active') {
        conversation.assignedUserId = ctx.userId!;
        conversation.assignedAgentId = null;
        // Guardamos nome/avatar de quem assumiu: listForwardTargets exclui o
        // próprio usuário, então sem isto a UI só conseguiria mostrar iniciais.
        const [workspaceUser, profile] = await Promise.all([
          manager.getRepository(WorkspaceUserEntity).findOne({
            where: {
              tenantId: ctx.tenantId,
              workspaceId: ctx.workspaceId,
              userId: ctx.userId!,
            },
          }),
          manager
            .getRepository(UserProfileEntity)
            .findOne({ where: { userId: ctx.userId! } }),
        ]);
        conversation.metadata = {
          ...(conversation.metadata ?? {}),
          assignedUserSnapshot: {
            userId: ctx.userId,
            name: workspaceUser?.name ?? null,
            avatarUrl: profile?.avatarUrl ?? null,
          },
        };
        if (
          conversation.status === 'new' ||
          conversation.status === 'handoff_requested'
        )
          conversation.status = 'open';
      } else if (next === 'handoff_requested') {
        conversation.status = 'handoff_requested';
        if (routing) {
          routedUserId = await this.applyHandoffRouting(
            manager,
            conversation,
            routing,
          );
        }
      } else if (next === 'closed') {
        conversation.status = 'closed';
        conversation.closedAt = new Date();
      } else if (next === 'ai_active') {
        conversation.assignedUserId = null;
        if (conversation.status === 'handoff_requested')
          conversation.status = 'open';
      }
      const saved = await manager
        .getRepository(InboxConversationEntity)
        .save(conversation);

      if (next !== 'ai_active') await this.invalidateAutomation(manager, saved);
      await this.audit(manager, ctx, saved, action, previousVersion);
      await this.projectOpportunity(manager, saved);
      if (next === 'handoff_requested' && routing) {
        await this.recordHandoffRouting(
          manager,
          ctx,
          saved,
          routing,
          routedUserId,
        );
      }
      const handoffRoute =
        next === 'handoff_requested'
          ? await this.resolveHandoffNotificationRoute(
              manager,
              saved,
              routedUserId,
            )
          : {
              recipientUserIds: [] as string[],
              clientId: null as string | null,
            };
      return {
        conversation: saved,
        handoffRecipientUserIds: handoffRoute.recipientUserIds,
        channelClientId: handoffRoute.clientId,
        publishHandoffNotification: next === 'handoff_requested',
      };
    });
    if (result.publishHandoffNotification) {
      // Canonical order: the in-app notification (persisted + realtime) first,
      // then the additional, fully isolated WhatsApp attempt. The latter never
      // affects the handoff or the in-app notification.
      await this.notificationPublisher?.publishHandoffRequested({
        conversation: result.conversation,
        recipientUserIds: result.handoffRecipientUserIds,
        clientId: result.channelClientId,
      });
      await this.whatsAppNotifier?.notifyHandoff({
        conversation: result.conversation,
        recipientUserIds: result.handoffRecipientUserIds,
      });
    }
    return result.conversation;
  }

  async assertAiCanSend(input: {
    tenantId: string;
    workspaceId: string;
    conversationId: string;
    ownershipVersion: number;
  }) {
    const conversation = await this.dataSource
      .getRepository(InboxConversationEntity)
      .findOneBy(input);
    if (
      !conversation ||
      conversation.ownershipState !== 'ai_active' ||
      !conversation.aiEnabled
    ) {
      throw new ConflictException(
        'AI send blocked by current conversation ownership.',
      );
    }
    return conversation;
  }

  private resolveTransition(
    action: ConversationOwnershipAction,
    conversation: InboxConversationEntity,
  ): InboxConversationOwnershipState {
    return (
      {
        request_handoff: 'handoff_requested',
        assume: 'human_active',
        pause: 'paused',
        return_ai: 'ai_active',
        close: 'closed',
        reopen: conversation.assignedUserId ? 'human_active' : 'paused',
      } as const
    )[action];
  }
  private async assertManagedContext(
    _manager: EntityManager,
    ctx: RequestContext,
    conversation: InboxConversationEntity,
  ) {
    const scope = resolveInboxCompanyScope(ctx);
    if (
      conversation.scopeKind !== scope.scopeKind ||
      conversation.agencyClientId !== scope.agencyClientId ||
      conversation.companyContextId !== scope.companyContextId
    ) {
      throw new NotFoundException('Inbox conversation not found.');
    }
  }
  private async invalidateAutomation(
    manager: EntityManager,
    conversation: InboxConversationEntity,
  ) {
    await manager
      .createQueryBuilder()
      .update(InboxAgentDecisionEntity)
      .set({ status: 'invalidated', errorCode: 'ownership_changed' })
      .where(
        'tenant_id = :tenantId AND workspace_id = :workspaceId AND conversation_id = :conversationId AND status = :status',
        {
          tenantId: conversation.tenantId,
          workspaceId: conversation.workspaceId,
          conversationId: conversation.id,
          status: 'proposed',
        },
      )
      .execute();
    await manager
      .createQueryBuilder()
      .update(InboxProcessingBatchEntity)
      .set({
        status: 'cancelled',
        errorCode: 'ownership_changed',
        completedAt: new Date(),
      })
      .where(
        "tenant_id = :tenantId AND workspace_id = :workspaceId AND conversation_id = :conversationId AND status IN ('pending','processing')",
        {
          tenantId: conversation.tenantId,
          workspaceId: conversation.workspaceId,
          conversationId: conversation.id,
        },
      )
      .execute();
  }
  private async audit(
    manager: EntityManager,
    ctx: RequestContext,
    conversation: InboxConversationEntity,
    action: string,
    previousVersion: number,
  ) {
    await manager.getRepository(InboxConversationEventEntity).save({
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      conversationId: conversation.id,
      eventType: `ownership_${action}`,
      actorType: ctx.userId ? 'user' : 'system',
      actorUserId: ctx.userId ?? null,
      payload: {
        ownershipState: conversation.ownershipState,
        previousVersion,
        ownershipVersion: conversation.ownershipVersion,
      },
    });
    await manager.getRepository(InboxDomainOutboxEntity).save({
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      aggregateType: 'inbox_conversation',
      aggregateId: conversation.id,
      eventName:
        action === 'assume'
          ? 'leadflow.inbox.conversation.handoff.accepted'
          : action === 'request_handoff'
            ? 'leadflow.inbox.conversation.handoff.requested'
            : action === 'close'
              ? 'leadflow.inbox.conversation.closed'
              : 'leadflow.inbox.conversation.updated',
      eventVersion: 1,
      idempotencyKey: `ownership:${conversation.id}:${conversation.ownershipVersion}`,
      payload: {
        conversationId: conversation.id,
        ownershipState: conversation.ownershipState,
        ownershipVersion: conversation.ownershipVersion,
      },
      publishedAt: null,
    });
  }
  private async projectOpportunity(
    manager: EntityManager,
    conversation: InboxConversationEntity,
  ) {
    // Handoff (and a human already active) both block the follow-up timer
    // consumer from sending — `isHandoff` in the LeadFlow followup consumer
    // checks the very same two states. What it does not do is retract the
    // "próximo follow" the card already shows: the armed timer only notices
    // the handoff at its own fire instant, which can be hours away. Clearing
    // it here, in the same transaction as the ownership change, is what makes
    // the card stop claiming a follow-up that will not go out.
    const stopsFollowUp =
      conversation.ownershipState === 'handoff_requested' ||
      conversation.ownershipState === 'human_active';
    await manager
      .createQueryBuilder()
      .update(CrmOpportunityEntity)
      .set({
        operationalStatus: conversation.ownershipState,
        assignedUserId:
          conversation.ownershipState === 'human_active'
            ? conversation.assignedUserId
            : undefined,
        nextFollowUpAt: stopsFollowUp ? null : undefined,
        metadata: () =>
          `COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('inboxOwnershipVersion', ${conversation.ownershipVersion})`,
      })
      .where(
        '(id = :id OR inbox_conversation_id = :conversationId) AND tenant_id = :tenantId AND workspace_id = :workspaceId',
        {
          id: conversation.opportunityId,
          tenantId: conversation.tenantId,
          workspaceId: conversation.workspaceId,
          conversationId: conversation.id,
        },
      )
      .execute();
  }

  /**
   * Who answers for this conversation when the platform needs a person: the
   * handoff route, read outside any transition. The pending manual follow-up
   * reminder (IX2) uses it so that the reminder reaches whoever a handoff
   * would have reached, instead of a second routing rule.
   */
  async resolveHandoffRecipients(
    conversation: InboxConversationEntity,
  ): Promise<string[]> {
    const route = await this.resolveHandoffNotificationRoute(
      this.dataSource.manager,
      conversation,
    );
    return route.recipientUserIds;
  }

  /**
   * Rota para pipeline: leva a oportunidade da conversa ao pipeline escolhido e
   * entrega a quem vai cuidar dela. Valida tudo de novo agora (a configuração
   * pode ter mudado desde que o modelo escolheu): pipeline do mesmo tenant,
   * workspace e empresa, ativo, no mesmo Business Mode da oportunidade, com
   * estágio de entrada humano ou híbrido e ao menos uma pessoa ativa para
   * receber. Nunca lança: a falha devolve `fallbackReason` e o handoff segue
   * pelo caminho de sempre, sem mexer na oportunidade.
   *
   * Dono da oportunidade: sem dono, o pipeline distribui entre as pessoas
   * dele (menor carga); com dono que participa do pipeline, o dono fica (a
   * distribuição nunca sobrescreve uma atribuição); com dono de fora do
   * pipeline, a rota não vale. A distribuição do CRM não avisa ninguém, então
   * o único aviso é o do handoff, que vai para quem recebeu.
   */
  private async routeToPipeline(
    ctx: RequestContext,
    conversationId: string,
    routing: HandoffRouting,
  ): Promise<{ routing: HandoffRouting; transferred: boolean }> {
    const fail = (reason: string) => ({
      routing: { ...routing, userId: null, fallbackReason: reason },
      transferred: false,
    });
    try {
      if (!this.opportunityCommands)
        return fail('crm_command_authority_unavailable');
      if (!routing.pipelineId) return fail('route_pipeline_missing');
      const tenantId = ctx.tenantId;
      const workspaceId = ctx.workspaceId;
      if (!workspaceId) return fail('workspace_missing');
      const conversation = await this.dataSource
        .getRepository(InboxConversationEntity)
        .findOneBy({ id: conversationId, tenantId, workspaceId });
      if (!conversation) return fail('conversation_not_found');
      const opportunity = conversation.opportunityId
        ? await this.dataSource.getRepository(CrmOpportunityEntity).findOneBy({
            id: conversation.opportunityId,
            tenantId,
            workspaceId,
          })
        : await this.dataSource.getRepository(CrmOpportunityEntity).findOne({
            where: {
              inboxConversationId: conversation.id,
              tenantId,
              workspaceId,
              status: 'open',
            },
            order: { createdAt: 'DESC' },
          });
      if (!opportunity) return fail('handoff_opportunity_missing');
      if (opportunity.status !== 'open') return fail('opportunity_not_open');

      const pipeline = await this.dataSource
        .getRepository(CrmPipelineEntity)
        .findOneBy({ id: routing.pipelineId, tenantId, workspaceId });
      if (!pipeline || pipeline.status !== 'active')
        return fail('target_pipeline_unavailable');
      if (pipeline.businessMode !== opportunity.businessMode)
        return fail('business_mode_mismatch');
      if (
        (pipeline.companyContextId ?? null) !==
          (opportunity.companyContextId ?? null) ||
        (pipeline.agencyClientId ?? null) !==
          (opportunity.agencyClientId ?? null)
      )
        return fail('pipeline_scope_mismatch');

      const stage = await this.pickEntryStage(
        pipeline,
        routing.stageId ?? null,
      );
      if (!stage) return fail('target_stage_unavailable');

      // Quem pode receber: participantes e dono do pipeline, só os ativos.
      const pool = [
        ...new Set(
          [
            ...(Array.isArray(pipeline.allowedUserIds)
              ? pipeline.allowedUserIds
              : []),
            pipeline.ownerUserId,
          ].filter((id): id is string => typeof id === 'string' && id !== ''),
        ),
      ];
      const members = pool.length
        ? await this.dataSource.getRepository(WorkspaceUserEntity).find({
            where: {
              tenantId,
              workspaceId,
              userId: In(pool),
              status: 'active',
            },
          })
        : [];
      const eligible = new Set(
        members
          .map((member) => member.userId)
          .filter((id): id is string => Boolean(id)),
      );
      if (eligible.size === 0) return fail('pipeline_no_eligible_users');
      const currentOwner = opportunity.assignedUserId;
      if (currentOwner && !eligible.has(currentOwner))
        return fail('owner_outside_pipeline');

      const key = routing.idempotencyKey ?? `handoff-route:${conversationId}`;
      const actor = routing.agentId
        ? ({ type: 'ai', agentId: routing.agentId } as const)
        : ({ type: 'system' } as const);
      let current = opportunity;
      if (opportunity.pipelineId !== pipeline.id) {
        const moved = await this.opportunityCommands.transferPipeline(
          ctx,
          opportunity.id,
          pipeline.id,
          stage.id,
          {
            actor,
            expectedVersion: opportunity.rowVersion,
            idempotencyKey: `${key}:pipeline-transfer`,
            correlationId: conversation.id,
            causationId: conversation.id,
            reason: 'handoff_pipeline_transfer',
            transferMode: 'handoff',
            metadata: {
              conversationId: conversation.id,
              routeId: routing.routeId,
            },
          },
        );
        current = moved.opportunity;
      }

      let ownerUserId = current.assignedUserId ?? null;
      let ownerSource: 'kept' | 'distributed' | 'none' = ownerUserId
        ? 'kept'
        : 'none';
      if (!ownerUserId) {
        try {
          const distributed =
            await this.opportunityCommands.distributeOpportunityOwner(
              ctx,
              current.id,
              { strategy: 'least_volume' },
              {
                actor,
                expectedVersion: current.rowVersion,
                idempotencyKey: `${key}:owner`,
                correlationId: conversation.id,
                causationId: conversation.id,
                reason: 'handoff_pipeline_route',
              },
            );
          ownerUserId = distributed.assignedUserId || null;
          if (ownerUserId) ownerSource = 'distributed';
        } catch {
          // A oportunidade já está no pipeline; sem dono, o aviso segue pelo
          // caminho de sempre e o evento registra que ninguém recebeu.
        }
      }
      return {
        routing: {
          ...routing,
          stageId: stage.id,
          userId: ownerUserId,
          fallbackReason: ownerUserId ? null : 'owner_not_distributed',
          detail: { opportunityId: current.id, owner: ownerSource },
        },
        transferred: true,
      };
    } catch (error) {
      return fail(ownershipErrorCode(error));
    }
  }

  /**
   * Estágio de entrada do pipeline: o configurado na rota, se for do pipeline,
   * aberto e não gerido só pela IA; senão o primeiro por ordem que cumpre isso.
   */
  private async pickEntryStage(
    pipeline: CrmPipelineEntity,
    configuredStageId: string | null,
  ): Promise<CrmStageEntity | null> {
    const stages = await this.dataSource.getRepository(CrmStageEntity).find({
      where: {
        tenantId: pipeline.tenantId,
        workspaceId: pipeline.workspaceId,
        pipelineId: pipeline.id,
      },
      order: { sortOrder: 'ASC' },
    });
    const usable = stages.filter(
      (stage) =>
        !stage.isWonStage &&
        !stage.isLostStage &&
        stage.type !== 'won' &&
        stage.type !== 'lost' &&
        stage.operationMode !== 'ai_managed',
    );
    if (configuredStageId) {
      return usable.find((stage) => stage.id === configuredStageId) ?? null;
    }
    return usable[0] ?? null;
  }

  /**
   * A conversa passa a ser da pessoa da rota, e só ela é avisada (a rota
   * substitui `targetUserIds`). A pessoa é conferida agora: se saiu da equipe
   * ou não é do mesmo workspace, devolve null e o handoff segue pela rota de
   * sempre — o contato nunca fica sem destino.
   */
  private async applyHandoffRouting(
    manager: EntityManager,
    conversation: InboxConversationEntity,
    routing: HandoffRouting,
  ): Promise<string | null> {
    if (!routing.userId) return null;
    const member = await manager.getRepository(WorkspaceUserEntity).findOne({
      where: {
        tenantId: conversation.tenantId,
        workspaceId: conversation.workspaceId,
        userId: routing.userId,
        status: 'active',
      },
    });
    if (!member?.userId) return null;
    const profile = await manager
      .getRepository(UserProfileEntity)
      .findOne({ where: { userId: member.userId } });
    conversation.assignedUserId = member.userId;
    conversation.metadata = {
      ...(conversation.metadata ?? {}),
      assignedUserSnapshot: {
        userId: member.userId,
        name: member.name ?? null,
        avatarUrl: profile?.avatarUrl ?? null,
      },
    };
    return member.userId;
  }

  private async recordHandoffRouting(
    manager: EntityManager,
    ctx: RequestContext,
    conversation: InboxConversationEntity,
    routing: HandoffRouting,
    routedUserId: string | null,
  ) {
    await manager.getRepository(InboxConversationEventEntity).save({
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      conversationId: conversation.id,
      eventType: routedUserId ? 'handoff_routed' : 'handoff_route_fallback',
      actorType: ctx.userId ? 'user' : 'system',
      actorUserId: ctx.userId ?? null,
      payload: {
        routeId: routing.routeId,
        source: routing.source,
        targetType: routing.targetType,
        ...(routing.pipelineId ? { pipelineId: routing.pipelineId } : {}),
        ...(routing.stageId ? { stageId: routing.stageId } : {}),
        ...(routing.detail ?? {}),
        // Só o id: quem recebeu está na conversa, o nome não precisa do log.
        userId: routedUserId,
        ...(routedUserId
          ? {}
          : { reason: routing.fallbackReason ?? 'target_user_unavailable' }),
        ownershipVersion: conversation.ownershipVersion,
      },
    });
  }

  private async resolveHandoffNotificationRoute(
    manager: EntityManager,
    conversation: InboxConversationEntity,
    routedUserId: string | null = null,
  ) {
    const channel = conversation.channelId
      ? await manager.getRepository(InboxChannelEntity).findOneBy({
          id: conversation.channelId,
          tenantId: conversation.tenantId,
          workspaceId: conversation.workspaceId,
        })
      : null;
    // O destino do handoff é configuração do agente que atendia: um SDR
    // entrega ao comercial, uma recepção entrega à secretária. Só depois disso
    // valem os fallbacks genéricos (responsável da conversa, do canal, owners).
    const configuredRecipients = routedUserId
      ? [routedUserId]
      : await this.resolveAgentHandoffRecipients(manager, conversation);
    const directRecipient = configuredRecipients.length
      ? null
      : (conversation.assignedUserId ?? channel?.defaultAssignedUserId ?? null);
    const owners =
      configuredRecipients.length || directRecipient
        ? []
        : await manager.getRepository(WorkspaceUserEntity).find({
            where: {
              tenantId: conversation.tenantId,
              workspaceId: conversation.workspaceId,
              role: 'owner',
              status: 'active',
            },
          });
    const clientId =
      typeof channel?.metadata?.clientId === 'string'
        ? channel.metadata.clientId
        : null;

    return {
      recipientUserIds: configuredRecipients.length
        ? configuredRecipients
        : directRecipient
          ? [directRecipient]
          : owners
              .map((owner) => owner.userId)
              .filter((userId): userId is string => Boolean(userId)),
      clientId,
    };
  }

  /**
   * Os usuários que o agente da conversa designou para receber o handoff.
   *
   * Cada id é confirmado contra um usuário ativo do mesmo workspace: uma
   * configuração antiga apontando para alguém que saiu da equipe não pode
   * engolir a notificação — nesse caso a lista volta vazia e a rota herdada
   * assume.
   */
  private async resolveAgentHandoffRecipients(
    manager: EntityManager,
    conversation: InboxConversationEntity,
  ): Promise<string[]> {
    if (!conversation.assignedAgentId) return [];

    const agent = await manager.getRepository(LeadFlowAgentEntity).findOneBy({
      id: conversation.assignedAgentId,
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
    });
    const configured = agent?.handoffPolicy?.targetUserIds;
    if (!Array.isArray(configured) || configured.length === 0) return [];

    const requested = [
      ...new Set(
        configured.filter(
          (userId): userId is string =>
            typeof userId === 'string' && userId.trim() !== '',
        ),
      ),
    ];
    if (requested.length === 0) return [];

    const members = await manager.getRepository(WorkspaceUserEntity).find({
      where: requested.map((userId) => ({
        tenantId: conversation.tenantId,
        workspaceId: conversation.workspaceId,
        userId,
        status: 'active',
      })),
    });

    return members
      .map((member) => member.userId)
      .filter((userId): userId is string => Boolean(userId));
  }

  private async recordHandoffTransferOutcome(
    ctx: RequestContext,
    snapshot: InboxConversationEntity,
    transfer: HandoffOpportunityTransfer,
    status: 'completed' | 'failed',
    errorCode: string | null,
    opportunityId: string | null,
  ): Promise<InboxConversationEntity> {
    return this.dataSource.transaction(async (manager) => {
      const conversation = await manager
        .getRepository(InboxConversationEntity)
        .findOne({
          where: {
            id: snapshot.id,
            tenantId: snapshot.tenantId,
            workspaceId: snapshot.workspaceId,
          },
          lock: { mode: 'pessimistic_write' },
        });
      if (!conversation)
        throw new NotFoundException('Inbox conversation not found.');
      const previous = conversation.metadata?.handoffTransfer;
      if (
        previous &&
        typeof previous === 'object' &&
        !Array.isArray(previous) &&
        (previous as Record<string, unknown>).idempotencyKey ===
          transfer.idempotencyKey &&
        (previous as Record<string, unknown>).status === status
      ) {
        return conversation;
      }
      conversation.metadata = {
        ...(conversation.metadata ?? {}),
        handoffTransfer: {
          status,
          errorCode,
          opportunityId,
          pipelineId: transfer.pipelineId,
          stageId: transfer.stageId,
          idempotencyKey: transfer.idempotencyKey,
          occurredAt: new Date().toISOString(),
        },
      };
      const saved = await manager
        .getRepository(InboxConversationEntity)
        .save(conversation);
      await manager.getRepository(InboxConversationEventEntity).save({
        tenantId: saved.tenantId,
        workspaceId: saved.workspaceId,
        conversationId: saved.id,
        eventType: `handoff_transfer_${status}`,
        actorType: ctx.userId ? 'user' : 'system',
        actorUserId: ctx.userId ?? null,
        payload: {
          opportunityId,
          pipelineId: transfer.pipelineId,
          stageId: transfer.stageId,
          errorCode,
          ownershipState: saved.ownershipState,
          ownershipVersion: saved.ownershipVersion,
        },
      });
      await manager.getRepository(InboxDomainOutboxEntity).save({
        tenantId: saved.tenantId,
        workspaceId: saved.workspaceId,
        aggregateType: 'inbox_conversation',
        aggregateId: saved.id,
        eventName: `leadflow.inbox.conversation.handoff.transfer.${status}`,
        eventVersion: 1,
        idempotencyKey: `handoff-transfer:${transfer.idempotencyKey}:${status}`,
        payload: {
          conversationId: saved.id,
          opportunityId,
          pipelineId: transfer.pipelineId,
          stageId: transfer.stageId,
          errorCode,
          ownershipState: saved.ownershipState,
          ownershipVersion: saved.ownershipVersion,
        },
        publishedAt: null,
      });
      return saved;
    });
  }
}

function ownershipErrorCode(error: unknown): string {
  const response =
    error && typeof error === 'object'
      ? (error as { response?: unknown }).response
      : null;
  const responseReason =
    response && typeof response === 'object'
      ? (response as Record<string, unknown>).reasonCode
      : null;
  const value =
    typeof responseReason === 'string'
      ? responseReason
      : error instanceof Error
        ? error.message
        : 'handoff_transfer_failed';
  return /^[a-z0-9_]{1,80}$/.test(value) ? value : 'handoff_transfer_failed';
}

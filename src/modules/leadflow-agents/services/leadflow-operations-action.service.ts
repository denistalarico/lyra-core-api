import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  Raw,
  Repository,
} from 'typeorm';
import { resolveCompanyAwareScope } from '../../../common/context/company-aware-scope';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { LeadFlowClientSettingsEntity } from '../../leadflow-settings/entities';
import { LeadFlowSettingsContextType } from '../../leadflow-settings/enums/leadflow-settings-context-type.enum';
import type {
  ConfirmLeadFlowOperationsActionDto,
  CreateLeadFlowOperationsActionDto,
  LeadFlowOperationsActionListResponse,
  LeadFlowOperationsActionResponse,
} from '../dto';
import {
  LeadFlowOperationsActionEntity,
  LeadFlowOperationsActionEventEntity,
  type LeadFlowOperationsActionEventType,
  type LeadFlowOperationsActionIntent,
  type LeadFlowOperationsActionTargetType,
} from '../entities';
import {
  operationsActionRequirement,
  LeadFlowOperationsActionAccessService,
  type LeadFlowActionAccess,
} from './leadflow-operations-action-access.service';
import {
  actionTitle,
  agentChannelIds,
  agentScopeIssue,
  isDomainIntent,
  normalizeDomainAction,
  readRecord,
  RULE_INTENTS,
} from './leadflow-operations-action-domain';
import { LeadFlowOperationsActionExecutorService } from './leadflow-operations-action-executor.service';
import { LeadFlowAgentService } from './leadflow-agent.service';

const AGENCY_CONNECTION = 'agency';
const EXECUTABLE_INTENTS = RULE_INTENTS;

/** Where a proposal was asked. `assistant` is the person's private chat. */
export type LeadFlowActionSurface = 'assistant' | 'operations_room';

/**
 * Every Orion proposal carries its surface and belongs to who asked; the
 * room's own configurations have none and belong to the context.
 */
const surfaceOf = (action: LeadFlowOperationsActionEntity) =>
  action.preview?.surface;

type NormalizedAction = {
  targetType: LeadFlowOperationsActionTargetType | null;
  targetId: string | null;
  timezone: string | null;
  resourceKey: string | null;
  effectiveFrom: Date | null;
  effectiveUntil: Date | null;
  validationIssues: string[];
  preview: Record<string, unknown>;
};

@Injectable()
export class LeadFlowOperationsActionService {
  constructor(
    @InjectDataSource(AGENCY_CONNECTION)
    private readonly dataSource: DataSource,
    @InjectRepository(LeadFlowClientSettingsEntity, AGENCY_CONNECTION)
    private readonly settingsRepository: Repository<LeadFlowClientSettingsEntity>,
    @InjectRepository(LeadFlowOperationsActionEntity, AGENCY_CONNECTION)
    private readonly actionsRepository: Repository<LeadFlowOperationsActionEntity>,
    private readonly agents: LeadFlowAgentService,
    private readonly access: LeadFlowOperationsActionAccessService,
    private readonly executor: LeadFlowOperationsActionExecutorService,
  ) {}

  /** The room's list: its configurations and the caller's own Orion cards. */
  async list(
    ctx: RequestContext,
    access: LeadFlowActionAccess,
  ): Promise<LeadFlowOperationsActionListResponse> {
    const active = await this.resolveActiveSettings(ctx);
    const scope = this.scope(ctx, active.id);
    const surface = (test: string) => ({
      preview: Raw((column) => `${column} ->> 'surface' ${test}`),
    });
    const items = await this.actionsRepository.find({
      where: [
        { ...scope, ...surface('IS NULL') },
        // Without a user TypeORM would drop the author filter.
        ...(ctx.userId
          ? [
              {
                ...scope,
                createdById: ctx.userId,
                ...surface("= 'operations_room'"),
              },
            ]
          : []),
      ],
      order: { createdAt: 'DESC' },
      take: 30,
    });
    const visible = await this.stillAllowed(ctx, access, items);
    return { items: visible.map((item) => this.mapResponse(item)) };
  }

  /** F9 — the caller's own proposals among these ids; other ids are ignored. */
  async listOwn(
    ctx: RequestContext,
    access: LeadFlowActionAccess,
    ids: string[],
  ): Promise<LeadFlowOperationsActionResponse[]> {
    if (!ids.length || !ctx.userId) return [];
    const active = await this.resolveActiveSettings(ctx);
    const items = await this.actionsRepository.find({
      where: {
        ...this.scope(ctx, active.id),
        createdById: ctx.userId,
        id: In(ids),
      },
    });
    const visible = await this.stillAllowed(ctx, access, items);
    return visible.map((item) => this.mapResponse(item));
  }

  /** F9 — the caller's proposal of a retried request, if it was stored. */
  async findByKey(
    ctx: RequestContext,
    access: LeadFlowActionAccess,
    idempotencyKey: string,
  ): Promise<LeadFlowOperationsActionResponse | null> {
    const active = await this.resolveActiveSettings(ctx);
    const item = await this.actionsRepository.findOne({
      where: { ...this.scope(ctx, active.id), idempotencyKey },
    });
    if (!item || item.createdById !== ctx.userId) return null;
    await this.assertStillAllowed(ctx, access, item);
    return this.mapResponse(item);
  }

  /** F9 — one proposal of the caller, with the screen it was asked in. */
  async findOwn(
    ctx: RequestContext,
    actionId: string,
    /** Given when the card itself is going back to the person. */
    showTo?: LeadFlowActionAccess,
  ): Promise<{
    action: LeadFlowOperationsActionResponse;
    surface: LeadFlowActionSurface;
  } | null> {
    const active = await this.resolveActiveSettings(ctx);
    const item = await this.actionsRepository.findOne({
      where: { id: actionId, ...this.scope(ctx, active.id) },
    });
    if (!item || !ctx.userId || item.createdById !== ctx.userId) return null;
    if (showTo) await this.assertStillAllowed(ctx, showTo, item);
    return {
      action: this.mapResponse(item),
      surface:
        surfaceOf(item) === 'assistant' ? 'assistant' : 'operations_room',
    };
  }

  /**
   * F9 (D24) — which of these records are tied to one of the channels: a
   * record with no conversation on them belongs to no agent.
   */
  async agentReach(
    ctx: RequestContext,
    channelIds: string[],
    kind: 'contact' | 'opportunity',
    ids: string[],
  ): Promise<Set<string>> {
    if (!channelIds.length || !ids.length) return new Set();
    const scope = resolveCompanyAwareScope(ctx);
    const tie =
      kind === 'contact'
        ? `SELECT DISTINCT c.contact_id AS id FROM inbox_conversations c
            WHERE c.contact_id = ANY($6::uuid[])`
        : `SELECT DISTINCT o.id FROM crm_opportunities o
             JOIN inbox_conversations c
               ON (c.id = o.inbox_conversation_id OR c.opportunity_id = o.id)
              AND c.tenant_id = o.tenant_id AND c.workspace_id = o.workspace_id
            WHERE o.id = ANY($6::uuid[])`;
    const rows: Array<{ id: string }> = await this.dataSource.query(
      `${tie}
          AND c.tenant_id = $1 AND c.workspace_id = $2
          AND c.agency_client_id IS NOT DISTINCT FROM $3::uuid
          AND c.company_context_id IS NOT DISTINCT FROM $4::uuid
          AND c.channel_id = ANY($5::uuid[])`,
      [
        scope.tenantId,
        scope.workspaceId,
        scope.agencyClientId,
        scope.companyContextId,
        channelIds,
        ids,
      ],
    );
    return new Set(rows.map((row) => row.id));
  }

  /**
   * `access` is the proposer, proven by the request. OR5: an executable
   * intent is only offered to who could confirm it (the confirmation checks
   * again, for the confirmer); a proposal made to an agent (`agentId`) stays
   * inside that agent's scope.
   */
  async propose(
    ctx: RequestContext,
    dto: CreateLeadFlowOperationsActionDto,
    access: LeadFlowActionAccess,
    options: { surface?: LeadFlowActionSurface } = {},
  ): Promise<LeadFlowOperationsActionResponse> {
    const active = await this.resolveActiveSettings(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);
    const idempotencyKey = dto.idempotencyKey?.trim() || null;

    if (idempotencyKey) {
      const existing = await this.actionsRepository.findOne({
        where: {
          ...this.scope(ctx, active.id),
          idempotencyKey,
        },
      });
      if (existing) {
        // Somebody else's request is never handed out by its key.
        if (surfaceOf(existing) && existing.createdById !== ctx.userId)
          throw new ConflictException('Esta proposta já existe.');
        await this.assertStillAllowed(ctx, access, existing);
        return this.mapResponse(existing);
      }
    }

    const agent = dto.agentId
      ? await this.agents.findScopedEntity(ctx, dto.agentId)
      : null;
    if (agent) this.assertAgentScope(dto.intent, agent, dto.payload);
    const normalized = this.normalize(dto.intent, dto.payload);
    if (agent) normalized.preview.proposedToAgent = true;
    if (options.surface) normalized.preview.surface = options.surface;
    if (isDomainIntent(dto.intent)) {
      if (
        (dto.intent === 'pause_agent' || dto.intent === 'activate_agent') &&
        normalized.targetId
      )
        await this.agents.findScopedEntity(ctx, normalized.targetId);
      await this.assertDomainPermission(
        ctx,
        access,
        dto.intent,
        normalized.targetId,
        dto.payload,
      );
      if (agent)
        await this.assertAgentReach(
          ctx,
          agent.id,
          dto.intent,
          normalized.targetId,
          dto.payload,
        );
    }
    return this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(LeadFlowOperationsActionEntity);
      const action = await repository.save(
        repository.create({
          tenantId: ctx.tenantId,
          workspaceId,
          settingsId: active.id,
          businessModeKey: String(active.businessModeKey),
          intent: dto.intent,
          agentId: agent?.id ?? null,
          targetType: normalized.targetType,
          targetId: normalized.targetId,
          status: 'pending_confirmation',
          requestText: dto.requestText.trim(),
          payload: dto.payload,
          preview: normalized.preview,
          resourceKey: normalized.resourceKey,
          timezone: normalized.timezone,
          effectiveFrom: normalized.effectiveFrom,
          effectiveUntil: normalized.effectiveUntil,
          validationIssues: normalized.validationIssues,
          idempotencyKey,
          revision: 1,
          createdById: ctx.userId ?? null,
          confirmedById: null,
          confirmedAt: null,
          cancelledById: null,
          cancelledAt: null,
        }),
      );
      await this.appendEvent(manager, action, 'proposed', ctx.userId ?? null);
      return this.mapResponse(action);
    });
  }

  /**
   * `access` is the confirmer. OR5: an executable intent runs here, through
   * the domain service, only after the confirmer's own permission for the
   * equivalent route (and the agent's scope, again) is proven. A failure
   * rolls back: the proposal stays pending.
   */
  async confirm(
    ctx: RequestContext,
    actionId: string,
    dto: ConfirmLeadFlowOperationsActionDto,
    access: LeadFlowActionAccess,
    options: { own?: boolean } = {},
  ): Promise<LeadFlowOperationsActionResponse> {
    const active = await this.resolveActiveSettings(ctx);
    return this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(LeadFlowOperationsActionEntity);
      const action = await repository.findOne({
        where: { id: actionId, ...this.scope(ctx, active.id) },
        lock: { mode: 'pessimistic_write' },
      });
      if (!action || !this.reachable(ctx, action, options.own))
        throw new NotFoundException('Proposta não encontrada.');
      if (action.status === 'confirmed') {
        await this.assertStillAllowed(ctx, access, action);
        return this.mapResponse(action);
      }
      if (action.status !== 'pending_confirmation') {
        throw new ConflictException('Esta proposta não está mais pendente.');
      }
      if (action.revision !== dto.expectedRevision) {
        throw new ConflictException(
          'A proposta mudou. Revise os dados antes de confirmar.',
        );
      }
      if (action.validationIssues.length > 0) {
        throw new BadRequestException({
          message: 'A proposta ainda possui dados pendentes.',
          validationIssues: action.validationIssues,
        });
      }

      if (isDomainIntent(action.intent)) {
        if (action.preview.proposedToAgent === true) {
          // The agent was removed since: never widen to the user's scope.
          if (!action.agentId)
            throw new ForbiddenException({
              code: 'agent_scope_denied',
              message: 'O agente desta proposta não existe mais.',
            });
          const agent = await this.agents.findScopedEntity(ctx, action.agentId);
          this.assertAgentScope(action.intent, agent, action.payload);
          await this.assertAgentReach(
            ctx,
            agent.id,
            action.intent,
            action.targetId,
            action.payload,
          );
        }
        // The card may have waited: a date that has passed no longer runs.
        const { validationIssues } = normalizeDomainAction(
          action.intent,
          action.payload,
        );
        if (validationIssues.length)
          throw new BadRequestException({
            message: 'A proposta não vale mais. Peça de novo.',
            validationIssues,
          });
        await this.assertDomainPermission(
          ctx,
          access,
          action.intent,
          action.targetId,
          action.payload,
        );
        const execution = await this.executor.execute(ctx, action);
        action.targetId = execution.targetId ?? action.targetId;
        action.preview = {
          ...action.preview,
          runtimeEffect: 'executed',
          result: execution.result,
        };
      }

      action.status = 'confirmed';
      action.confirmedAt = new Date();
      action.confirmedById = ctx.userId ?? null;
      action.revision += 1;
      const saved = await repository.save(action);
      await this.appendEvent(manager, saved, 'confirmed', ctx.userId ?? null);
      return this.mapResponse(saved);
    });
  }

  async cancel(
    ctx: RequestContext,
    actionId: string,
    dto: ConfirmLeadFlowOperationsActionDto,
    access: LeadFlowActionAccess,
    options: { own?: boolean } = {},
  ): Promise<LeadFlowOperationsActionResponse> {
    const active = await this.resolveActiveSettings(ctx);
    return this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(LeadFlowOperationsActionEntity);
      const action = await repository.findOne({
        where: { id: actionId, ...this.scope(ctx, active.id) },
        lock: { mode: 'pessimistic_write' },
      });
      if (!action || !this.reachable(ctx, action, options.own))
        throw new NotFoundException('Proposta não encontrada.');
      await this.assertStillAllowed(ctx, access, action);
      if (action.status === 'cancelled') return this.mapResponse(action);
      if (action.status !== 'pending_confirmation') {
        throw new ConflictException(
          'Somente propostas pendentes podem ser canceladas.',
        );
      }
      if (action.revision !== dto.expectedRevision) {
        throw new ConflictException(
          'A proposta mudou. Atualize os dados antes de cancelar.',
        );
      }

      action.status = 'cancelled';
      action.cancelledAt = new Date();
      action.cancelledById = ctx.userId ?? null;
      action.revision += 1;
      const saved = await repository.save(action);
      await this.appendEvent(manager, saved, 'cancelled', ctx.userId ?? null);
      return this.mapResponse(saved);
    });
  }

  private normalize(
    intent: LeadFlowOperationsActionIntent,
    payload: Record<string, unknown>,
  ): NormalizedAction {
    if (isDomainIntent(intent)) {
      const domain = normalizeDomainAction(intent, payload);
      return {
        targetType: domain.targetType,
        targetId: domain.targetId,
        timezone: domain.timezone,
        resourceKey: null,
        effectiveFrom: domain.effectiveFrom,
        effectiveUntil: domain.effectiveUntil,
        validationIssues: domain.validationIssues,
        preview: {
          title: domain.title,
          summary: domain.summary,
          requiresExplicitConfirmation: true,
          runtimeEffect: 'domain_execution',
          proposedToAgent: false,
        },
      };
    }
    const issues: string[] = [];
    const timezone = this.readString(payload.timezone);
    const resourceKey = this.readString(payload.resourceRef);
    const period = this.readRecord(payload.effectivePeriod);
    const effectiveFrom = this.readDate(period?.startsAt);
    const effectiveUntil = this.readDate(period?.endsAt);

    if (!timezone || !this.isValidTimezone(timezone)) {
      issues.push('Informe um fuso horário IANA válido.');
    }
    if (!EXECUTABLE_INTENTS.has(intent)) {
      issues.push(
        'A fonte canônica desta alteração ainda não está conectada ao chat.',
      );
    }
    if (
      (intent === 'capacity_unavailable' || intent === 'capacity_released') &&
      !resourceKey
    ) {
      issues.push('Identifique o recurso, vaga, item ou capacidade afetada.');
    }
    if (!effectiveFrom) {
      issues.push('Informe quando a alteração começa.');
    }
    if (intent === 'add_closure' && !effectiveUntil) {
      issues.push('Informe quando o fechamento termina.');
    }
    if (
      effectiveFrom &&
      effectiveUntil &&
      effectiveUntil.getTime() <= effectiveFrom.getTime()
    ) {
      issues.push('O término precisa ser posterior ao início.');
    }

    return {
      targetType: null,
      targetId: null,
      timezone,
      resourceKey,
      effectiveFrom,
      effectiveUntil,
      validationIssues: [...new Set(issues)],
      preview: {
        title: this.actionTitle(intent),
        summary: this.actionSummary(
          intent,
          payload,
          effectiveFrom,
          effectiveUntil,
        ),
        requiresExplicitConfirmation: true,
        runtimeEffect:
          EXECUTABLE_INTENTS.has(intent) && issues.length === 0
            ? 'canonical_operational_rule'
            : 'proposal_only',
      },
    };
  }

  private actionSummary(
    intent: LeadFlowOperationsActionIntent,
    payload: Record<string, unknown>,
    effectiveFrom: Date | null,
    effectiveUntil: Date | null,
  ) {
    const label =
      this.readString(payload.resourceLabel) ??
      this.readString(payload.resourceRef) ??
      'operação';
    const period = effectiveFrom
      ? effectiveUntil
        ? `${effectiveFrom.toISOString()} — ${effectiveUntil.toISOString()}`
        : `a partir de ${effectiveFrom.toISOString()}`
      : 'período ainda não resolvido';
    return `${this.actionTitle(intent)}: ${label}, ${period}.`;
  }

  private actionTitle(intent: LeadFlowOperationsActionIntent) {
    return actionTitle(intent);
  }

  private assertAgentScope(
    intent: LeadFlowOperationsActionIntent,
    agent: Parameters<typeof agentScopeIssue>[1],
    payload: Record<string, unknown>,
  ) {
    const issue = agentScopeIssue(intent, agent, payload);
    if (issue)
      throw new ForbiddenException({
        code: 'agent_scope_denied',
        message: issue,
      });
  }

  private async assertDomainPermission(
    ctx: RequestContext,
    access: LeadFlowActionAccess,
    intent: LeadFlowOperationsActionIntent,
    targetId: string | null,
    payload: Record<string, unknown>,
  ) {
    const company = resolveCompanyAwareScope(ctx).companyContextId !== null;
    const requirement = operationsActionRequirement(intent, targetId, company);
    if (!requirement) return;
    // Only what the route body would carry and its scope adapter may read.
    const body =
      intent === 'create_appointment'
        ? { contactId: readRecord(payload)?.contactId ?? null }
        : intent === 'move_opportunity'
          ? { stageId: payload.stageId ?? null }
          : null;
    await this.access.assert(access, requirement, body);
  }

  /**
   * F9 — an Orion card describes a change: it goes back only to who may still
   * make it, on that record, with today's permission.
   */
  private async assertStillAllowed(
    ctx: RequestContext,
    access: LeadFlowActionAccess,
    action: LeadFlowOperationsActionEntity,
  ): Promise<void> {
    if (!surfaceOf(action) || !isDomainIntent(action.intent)) return;
    try {
      await this.assertDomainPermission(
        ctx,
        access,
        action.intent,
        action.targetId,
        action.payload,
      );
    } catch (error) {
      if (
        !(error instanceof ForbiddenException) &&
        !(error instanceof NotFoundException)
      )
        throw error;
      throw new ForbiddenException({
        code: 'orion_action_denied',
        message: 'Seu acesso não permite mais ver esta proposta.',
      });
    }
  }

  private async stillAllowed(
    ctx: RequestContext,
    access: LeadFlowActionAccess,
    items: LeadFlowOperationsActionEntity[],
  ): Promise<LeadFlowOperationsActionEntity[]> {
    const checked = await Promise.all(
      items.map((item) =>
        this.assertStillAllowed(ctx, access, item).then(
          () => item,
          (error: unknown) => {
            if (error instanceof ForbiddenException) return null;
            throw error;
          },
        ),
      ),
    );
    return checked.filter((item) => item !== null);
  }

  /**
   * The neutral Orion routes reach only the requester's own proposal. The room
   * routes reach the context's configurations and the caller's own room cards;
   * a private chat proposal never (D13).
   */
  private reachable(
    ctx: RequestContext,
    action: LeadFlowOperationsActionEntity,
    own: boolean | undefined,
  ) {
    const mine = Boolean(ctx.userId) && action.createdById === ctx.userId;
    if (own) return mine;
    const surface = surfaceOf(action);
    return !surface || (surface === 'operations_room' && mine);
  }

  /** D24 — the record an agent was asked to change is one of its channels'. */
  private async assertAgentReach(
    ctx: RequestContext,
    agentId: string,
    intent: LeadFlowOperationsActionIntent,
    targetId: string | null,
    payload: Record<string, unknown>,
  ) {
    const record =
      intent === 'move_opportunity'
        ? { kind: 'opportunity' as const, id: targetId }
        : intent === 'update_contact_fields'
          ? { kind: 'contact' as const, id: targetId }
          : intent === 'create_appointment'
            ? {
                kind: 'contact' as const,
                id: this.readString(payload.contactId),
              }
            : null;
    // A new record (no id yet) reaches nothing that already exists.
    if (!record?.id) return;
    const { items } = await this.agents.list(ctx);
    const agent = items.find((item) => item.id === agentId);
    const reach = await this.agentReach(
      ctx,
      agent ? agentChannelIds(agent) : [],
      record.kind,
      [record.id],
    );
    if (!reach.has(record.id))
      throw new ForbiddenException({
        code: 'agent_scope_denied',
        message: 'Este registro não é de um canal deste agente.',
      });
  }

  private async resolveActiveSettings(ctx: RequestContext) {
    const workspaceId = this.requireWorkspaceId(ctx);
    // OR3: the settings row is per company. Filtering by AgencyClient alone
    // let Company A read/confirm Company B's proposals of the same client.
    // Client mode without a company fails closed (CC2G).
    const scope = resolveCompanyAwareScope(ctx);
    const settings = await this.settingsRepository.findOne({
      where: scope.agencyClientId
        ? {
            tenantId: ctx.tenantId,
            workspaceId,
            contextType: LeadFlowSettingsContextType.Client,
            agencyClientId: scope.agencyClientId,
            companyContextId: scope.companyContextId as string,
          }
        : {
            tenantId: ctx.tenantId,
            workspaceId,
            contextType: LeadFlowSettingsContextType.Agency,
            agencyClientId: IsNull(),
          },
    });
    if (!settings) {
      throw new NotFoundException(
        'Configure o LeadFlow Settings deste contexto antes de usar o chat.',
      );
    }
    return settings;
  }

  private appendEvent(
    manager: EntityManager,
    action: LeadFlowOperationsActionEntity,
    eventType: LeadFlowOperationsActionEventType,
    actorId: string | null,
  ) {
    const repository = manager.getRepository(
      LeadFlowOperationsActionEventEntity,
    );
    return repository.save(
      repository.create({
        actionId: action.id,
        tenantId: action.tenantId,
        workspaceId: action.workspaceId,
        eventType,
        actorId,
        snapshot: {
          status: action.status,
          intent: action.intent,
          revision: action.revision,
          settingsId: action.settingsId,
          agentId: action.agentId,
          targetType: action.targetType,
          targetId: action.targetId,
          businessModeKey: action.businessModeKey,
          resourceKey: action.resourceKey,
          effectiveFrom: action.effectiveFrom?.toISOString() ?? null,
          effectiveUntil: action.effectiveUntil?.toISOString() ?? null,
        },
      }),
    );
  }

  private mapResponse(
    action: LeadFlowOperationsActionEntity,
  ): LeadFlowOperationsActionResponse {
    return {
      id: action.id,
      businessModeKey: action.businessModeKey,
      intent: action.intent,
      status: action.status,
      requestText: action.requestText,
      payload: action.payload,
      preview: action.preview,
      validationIssues: action.validationIssues,
      canConfirm:
        action.status === 'pending_confirmation' &&
        action.validationIssues.length === 0,
      revision: action.revision,
      agentId: action.agentId,
      targetType: action.targetType,
      result: readRecord(action.preview.result),
      effectiveFrom: action.effectiveFrom?.toISOString() ?? null,
      effectiveUntil: action.effectiveUntil?.toISOString() ?? null,
      timezone: action.timezone,
      createdAt: action.createdAt.toISOString(),
      confirmedAt: action.confirmedAt?.toISOString() ?? null,
      cancelledAt: action.cancelledAt?.toISOString() ?? null,
    };
  }

  private scope(ctx: RequestContext, settingsId: string) {
    return {
      tenantId: ctx.tenantId,
      workspaceId: this.requireWorkspaceId(ctx),
      settingsId,
    };
  }

  private requireWorkspaceId(ctx: RequestContext) {
    if (!ctx.workspaceId) {
      throw new BadRequestException('Workspace context is required.');
    }
    return ctx.workspaceId;
  }

  private readRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  }

  private readString(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  private readDate(value: unknown): Date | null {
    if (typeof value !== 'string') return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  private isValidTimezone(value: string) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
      return true;
    } catch {
      return false;
    }
  }
}

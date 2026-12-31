import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { resolveCompanyAwareScope } from '../../../common/context/company-aware-scope';
import { CLIENT_AREA_ACTOR_ROLE } from '../../client-area/client-area.types';
import { CrmPipelineEntity } from '../../crm/entities/crm-pipeline.entity';
import { CrmStageEntity } from '../../crm/entities/crm-stage.entity';
import { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import { InboxChannelEntity } from '../../inbox/entities/inbox-channel.entity';
import {
  AgencyUserProfileEntity,
  AgencyWorkspaceUserEntity,
} from '../../agency/entities/agency-settings.entities';
import { resolveUserWhatsAppPhone } from '../../agency/user-whatsapp-phone';
import { LeadFlowClientSettingsEntity } from '../../leadflow-settings/entities';
import { getOperationsChatCatalog } from '../../leadflow-settings/catalog/business-mode-operations-chat.catalog';
import { LeadFlowSettingsContextType } from '../../leadflow-settings/enums/leadflow-settings-context-type.enum';
import { PlatformPermissionService } from '../../permissions';
import type { PermissionContext } from '../../permissions';
import type { LeadFlowAgentPresetCatalogItem } from '../catalog/agent-presets.catalog';
import {
  AgentAttendanceInvalidError,
  normalizeAgentAttendance,
  registeredOffers,
  type AgentAttendance,
} from '../catalog/agent-attendance.catalog';
import { newAgentAttendanceFlow } from '../catalog/attendance-flow.default';
import { DEFAULT_SUPPORT_SENSITIVE_TOPICS } from '../catalog/agent-support.catalog';
import { verifyAttendanceFlow } from '../catalog/attendance-flow.verify';
import {
  ATTENDANCE_REVIEW_METADATA_KEY,
  attendanceTextHash,
  savedAttendanceInstructions,
  withoutAttendanceReview,
} from '../catalog/agent-attendance-review';
import {
  HandoffRoutesError,
  normalizeHandoffRoutes,
  type HandoffRoutes,
  readHandoffRoutes,
} from '../catalog/agent-handoff-routes.catalog';
import {
  getAllowedActionsForType,
  getHandoffDefaultsByType,
  getHandoffPolicyDefaultsForType,
  resolveHandoffPolicyForType,
} from '../catalog/agent-presets.catalog';
import {
  LeadFlowAgentDetailResponse,
  LeadFlowAgentListResponse,
  LeadFlowAgentPresetListResponse,
  mapAgentDetail,
  mapAgentPreset,
  PatchAgentDto,
  ProvisionAgentDto,
} from '../dto';
import type {
  LeadFlowAgentRuntimeConfigResponse,
  LeadFlowAgentsRuntimeConfigResponse,
} from '../dto/leadflow-agent-runtime-config-response.dto';
import {
  LeadFlowAgentChannelBindingEntity,
  LeadFlowAgentEntity,
  LeadFlowAgentVersionEntity,
} from '../entities';
import { LeadFlowAgentChannelStatus } from '../enums/leadflow-agent-channel-status.enum';
import { computeAgentReadiness } from './agent-readiness';
import { LeadFlowAgentStatus } from '../enums/leadflow-agent-status.enum';
import { LeadFlowAgentType } from '../enums/leadflow-agent-type.enum';
import { LeadFlowAgentVersionStatus } from '../enums/leadflow-agent-version-status.enum';
import {
  RoomAgentOperationalStatus,
  RoomOperationalSource,
} from '../enums/room-operational.enums';
import { LEADFLOW_AGENTS_PERMISSIONS } from '../leadflow-agents.permissions';
import type {
  LeadFlowAgentActivationPolicy,
  LeadFlowAgentBehaviorConfig,
  LeadFlowAgentChannelPolicy,
  LeadFlowAgentCommentActivationPolicy,
  LeadFlowAgentReadiness,
  LeadFlowJsonObject,
  LeadFlowJsonValue,
} from '../types/leadflow-agent.types';
import { LeadFlowAgentPresetService } from './leadflow-agent-preset.service';
import { LeadFlowAgentRuntimeConfigService } from './leadflow-agent-runtime-config.service';
import { LeadFlowAgentBindingReconcilerService } from './leadflow-agent-binding-reconciler.service';
import { OperationsRoomStateService } from './operations-room-state.service';

const AGENCY_CONNECTION = 'agency';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LeadFlowHandoffTargetResponse {
  userId: string;
  name: string;
  email: string;
  jobTitle: string | null;
  avatarUrl: string | null;
  /** Se este usuário tem um WhatsApp resolvível no perfil. */
  hasWhatsApp: boolean;
}

interface ActiveContext {
  settings: LeadFlowClientSettingsEntity;
  contextType: LeadFlowSettingsContextType;
  agencyClientId: string | null;
  companyContextId: string | null;
  businessModeKey: string;
  isCustomBusinessMode: boolean;
}

@Injectable()
export class LeadFlowAgentService {
  private readonly logger = new Logger(LeadFlowAgentService.name);

  constructor(
    @InjectRepository(LeadFlowAgentEntity, AGENCY_CONNECTION)
    private readonly agentsRepository: Repository<LeadFlowAgentEntity>,
    @InjectRepository(LeadFlowAgentVersionEntity, AGENCY_CONNECTION)
    private readonly versionsRepository: Repository<LeadFlowAgentVersionEntity>,
    @InjectRepository(LeadFlowAgentChannelBindingEntity, AGENCY_CONNECTION)
    private readonly bindingsRepository: Repository<LeadFlowAgentChannelBindingEntity>,
    @InjectRepository(LeadFlowClientSettingsEntity, AGENCY_CONNECTION)
    private readonly settingsRepository: Repository<LeadFlowClientSettingsEntity>,
    @InjectRepository(InboxConversationEntity, AGENCY_CONNECTION)
    private readonly conversationsRepository: Repository<InboxConversationEntity>,
    @InjectRepository(AgencyWorkspaceUserEntity, AGENCY_CONNECTION)
    private readonly workspaceUsersRepository: Repository<AgencyWorkspaceUserEntity>,
    @InjectRepository(AgencyUserProfileEntity, AGENCY_CONNECTION)
    private readonly userProfilesRepository: Repository<AgencyUserProfileEntity>,
    private readonly presetService: LeadFlowAgentPresetService,
    private readonly runtimeConfigService: LeadFlowAgentRuntimeConfigService,
    private readonly permissionService: PlatformPermissionService,
    private readonly bindingReconciler: LeadFlowAgentBindingReconcilerService,
    private readonly operationsRoomState: OperationsRoomStateService,
    @InjectRepository(InboxChannelEntity, AGENCY_CONNECTION)
    private readonly channelsRepository?: Repository<InboxChannelEntity>,
  ) {}

  async list(ctx: RequestContext): Promise<LeadFlowAgentListResponse> {
    const active = await this.resolveActiveContext(ctx);
    const agents = await this.agentsRepository.find({
      where: this.scopeWhere(ctx, active),
      order: { createdAt: 'ASC' },
    });
    const bindingsByAgent = await this.loadBindingsByAgent(
      agents.map((agent) => agent.id),
    );

    return {
      businessModeKey: active.businessModeKey,
      isCustomBusinessMode: active.isCustomBusinessMode,
      operationsChat: getOperationsChatCatalog(active.businessModeKey),
      items: agents.map((agent) =>
        mapAgentDetailSummary(agent, bindingsByAgent.get(agent.id) ?? []),
      ),
    };
  }

  async listPresets(
    ctx: RequestContext,
  ): Promise<LeadFlowAgentPresetListResponse> {
    const active = await this.resolveActiveContext(ctx);
    const presets = this.presetService.listPresetsForBusinessMode(
      active.businessModeKey,
    );

    return {
      businessModeKey: active.businessModeKey,
      isCustomBusinessMode: active.isCustomBusinessMode,
      items: presets.map(mapAgentPreset),
      handoffDefaultsByType: getHandoffDefaultsByType(),
    };
  }

  /**
   * Quem pode ser escolhido como responsável pelo handoff de um agente.
   *
   * Todos os membros ativos do workspace, inclusive quem está pedindo — o
   * dono da conta é um destino legítimo, ao contrário de um encaminhamento de
   * conversa, onde encaminhar para si mesmo não faz sentido. `hasWhatsApp`
   * diz se aquela pessoa também receberia o aviso no WhatsApp, para a tela
   * poder sinalizar quem só receberia notificação no app.
   */
  async listHandoffTargets(
    ctx: RequestContext,
  ): Promise<LeadFlowHandoffTargetResponse[]> {
    const workspaceId = this.requireWorkspaceId(ctx);
    const members = await this.workspaceUsersRepository.find({
      where: { tenantId: ctx.tenantId, workspaceId, status: 'active' },
      order: { name: 'ASC' },
    });

    const userIds = members
      .map((member) => member.userId)
      .filter((userId): userId is string => Boolean(userId));
    const profiles = userIds.length
      ? await this.userProfilesRepository.find({
          where: { tenantId: ctx.tenantId, userId: In(userIds) },
        })
      : [];

    return members
      .filter((member): member is typeof member & { userId: string } =>
        Boolean(member.userId),
      )
      .map((member) => {
        const profile = profiles.find((item) => item.userId === member.userId);
        return {
          userId: member.userId,
          name: profile?.displayName?.trim() || member.name || member.email,
          email: member.email,
          jobTitle: profile?.jobTitle ?? null,
          avatarUrl: profile?.avatarUrl ?? null,
          hasWhatsApp: Boolean(resolveUserWhatsAppPhone(profile ?? null)),
        };
      });
  }

  async provision(
    ctx: RequestContext,
    dto: ProvisionAgentDto,
    clientOwner = false,
  ): Promise<LeadFlowAgentDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    this.assertAttendanceAccess(
      ctx,
      active.settings,
      dto.behaviorConfig,
      clientOwner,
    );
    const workspaceId = this.requireWorkspaceId(ctx);

    let agent = this.agentsRepository.create({
      tenantId: ctx.tenantId,
      workspaceId,
      settingsId: active.settings.id,
      contextType: active.contextType,
      agencyClientId: active.agencyClientId,
      companyContextId: active.companyContextId,
      businessModeKey: active.businessModeKey,
      status: LeadFlowAgentStatus.Draft,
      createdById: ctx.userId ?? null,
      updatedById: ctx.userId ?? null,
    });

    if (dto.presetKey) {
      if (active.isCustomBusinessMode) {
        throw new BadRequestException(
          'Business Mode customizado não possui presets. Crie um agente customizado.',
        );
      }

      const preset = this.presetService.getPreset(dto.presetKey);
      if (
        !preset ||
        String(preset.businessModeKey) !== String(active.businessModeKey)
      ) {
        throw new BadRequestException(
          'Preset incompatível com o Business Mode ativo.',
        );
      }

      agent = this.applyPreset(agent, preset, dto);
    } else {
      // Custom agent. Advanced/custom Business Modes are developer territory.
      if (active.isCustomBusinessMode) {
        await this.assertDeveloper(ctx);
      }

      if (!dto.name) {
        throw new BadRequestException('Nome do agente é obrigatório.');
      }

      agent.presetKey = null;
      agent.type = dto.type ?? LeadFlowAgentType.Custom;
      agent.name = dto.name;
      agent.description = dto.description ?? null;
      agent.isSystem = false;
      agent.isCustom = true;
      agent.isProtected = false;
      agent.behaviorConfig = dto.behaviorConfig ?? {};
      agent.promptConfig = {
        platformSystemPromptRef: 'lyra-leadflow-platform-system-v1',
        businessModePromptRef: `leadflow-business-mode-${active.businessModeKey}-v1`,
        clientPromptConfigRef: 'settings',
      };
      agent.handoffPolicy = getHandoffPolicyDefaultsForType(agent.type);
      agent.crmPolicy = {};
      agent.channelPolicy = {
        allowedChannels: [],
        defaultChannel: null,
        activationPolicy: this.safeActivationPolicy(),
      };
      await this.assertChannelPoliciesInScope(agent.channelPolicy, active);
      agent.avatarConfig = dto.avatarConfig ?? { preset: 'avatar-custom' };
      agent.metadata = {
        // As ações seguem o papel escolhido (custom/concierge ficam com o mínimo seguro).
        allowedActions: getAllowedActionsForType(agent.type),
        safetyRules: ['stay_within_business_scope'],
        source: 'custom',
      };
    }

    // No bindings exist yet at creation; readiness honestly reports them
    // missing rather than a hard-coded placeholder.
    agent.readiness = this.computeReadiness(agent, active.settings, []);
    const materialized = this.materializeNewAgentFlow(
      agent,
      active.isCustomBusinessMode ? null : active.businessModeKey,
    );
    if (dto.behaviorConfig?.attendance !== undefined || materialized) {
      agent.behaviorConfig = this.validateBehaviorConfig(
        agent.behaviorConfig,
        active.businessModeKey,
      );
    }
    const saved = await this.saveAttendanceChecked(
      ctx,
      active,
      agent,
      dto.behaviorConfig,
      clientOwner,
    );

    await this.createDefaultBindings(saved, active.settings);

    if (dto.activate) {
      saved.status = LeadFlowAgentStatus.Active;
      await this.agentsRepository.save(saved);
      await this.recordOperationalStatus(
        saved,
        RoomAgentOperationalStatus.Available,
        'agent_provisioned_active',
      );
    }

    return this.detail(ctx, saved.id);
  }

  async getById(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAgentDetailResponse> {
    return this.detail(ctx, id, { withDeleted: true });
  }

  async patch(
    ctx: RequestContext,
    id: string,
    dto: PatchAgentDto,
    clientOwner = false,
  ): Promise<LeadFlowAgentDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const agent = await this.findScopedAgent(ctx, active, id);
    this.assertAttendanceAccess(
      ctx,
      active.settings,
      dto.behaviorConfig,
      clientOwner,
      agent,
    );

    const touchesRawPrompt =
      dto.developerOverrides !== undefined ||
      (dto.promptConfig !== undefined &&
        dto.promptConfig.developerOverrides !== undefined);

    if (touchesRawPrompt || active.isCustomBusinessMode) {
      await this.assertDeveloper(ctx);
    }

    if (dto.channelPolicy !== undefined) {
      await this.assertChannelManage(ctx);
    }

    if (dto.name !== undefined) agent.name = dto.name;
    if (dto.type !== undefined) this.applyTypeChange(agent, dto.type);
    if (dto.description !== undefined) agent.description = dto.description;
    if (dto.behaviorConfig !== undefined) {
      const previousAttendance = agent.behaviorConfig.attendance;
      this.assertFlowOnlyRole(
        agent.type,
        previousAttendance,
        dto.behaviorConfig.attendance,
      );
      agent.behaviorConfig = this.validateBehaviorConfig(
        dto.behaviorConfig,
        active.businessModeKey,
      );
      if (
        dto.behaviorConfig.attendance === undefined &&
        previousAttendance !== undefined
      ) {
        agent.behaviorConfig.attendance = previousAttendance;
      } else if (ctx.role !== CLIENT_AREA_ACTOR_ROLE) {
        this.preserveAttendanceFlow(
          agent,
          previousAttendance,
          dto.behaviorConfig.attendance,
        );
      }
    }
    if (dto.promptConfig !== undefined) {
      // Non-developer callers cannot introduce raw overrides (guarded above),
      // nor drop the ones a developer set by omitting them.
      const retained = agent.promptConfig?.developerOverrides;
      agent.promptConfig =
        touchesRawPrompt || retained === undefined
          ? dto.promptConfig
          : { ...dto.promptConfig, developerOverrides: retained };
    }
    if (dto.handoffPolicy !== undefined) {
      const routing = await this.validateHandoffRoutes(
        ctx,
        agent.handoffPolicy,
        dto.handoffPolicy,
      );
      agent.handoffPolicy = {
        ...agent.handoffPolicy,
        ...dto.handoffPolicy,
        ...(dto.handoffPolicy.targetUserIds !== undefined
          ? {
              targetUserIds: this.validateHandoffTargetUserIds(
                dto.handoffPolicy.targetUserIds,
              ),
            }
          : {}),
        ...routing,
      };
    }
    if (dto.crmPolicy !== undefined) agent.crmPolicy = dto.crmPolicy;
    const routingBefore = routingRules(agent);
    if (dto.channelPolicy !== undefined) {
      agent.channelPolicy = {
        ...dto.channelPolicy,
        activationPolicy: this.validateActivationPolicy(
          dto.channelPolicy.activationPolicy,
        ),
        channelActivationPolicies: this.validateChannelActivationPolicies(
          dto.channelPolicy.channelActivationPolicies,
        ),
        // Omitted = kept: a screen that does not know about comments must not
        // switch the comment rule off by saving the channel rules.
        commentActivationPolicy:
          dto.channelPolicy.commentActivationPolicy === undefined
            ? this.validateCommentActivationPolicy(
                agent.channelPolicy?.commentActivationPolicy,
              )
            : this.validateCommentActivationPolicy(
                dto.channelPolicy.commentActivationPolicy,
              ),
      };
    }
    if (dto.avatarConfig !== undefined) agent.avatarConfig = dto.avatarConfig;
    if (dto.metadata !== undefined) {
      // The review seal is only written by confirmAttendanceReview.
      agent.metadata = {
        ...agent.metadata,
        ...withoutAttendanceReview(dto.metadata),
      };
    }
    if (dto.developerOverrides !== undefined) {
      agent.promptConfig = {
        ...agent.promptConfig,
        developerOverrides: dto.developerOverrides,
      };
    }

    // L3/D10: a draft keeps any choice; an agent already answering cannot take
    // a rule that collides with another on a shared channel.
    if (
      agent.status === LeadFlowAgentStatus.Active &&
      routingRules(agent) !== routingBefore
    ) {
      await this.bindingReconciler.assertRouting(agent);
    }

    agent.updatedById = ctx.userId ?? null;
    const bindings = await this.loadBindings(agent.id);
    agent.readiness = this.computeReadiness(agent, active.settings, bindings);

    await this.saveAttendanceChecked(
      ctx,
      active,
      agent,
      dto.behaviorConfig,
      clientOwner,
    );
    // Um agente ativo não deve exigir um passo manual de publicação: se ele já
    // está operando, a configuração salva é a configuração vigente.
    await this.republishIfLive(ctx, agent, active);
    return this.detail(ctx, agent.id);
  }

  async setClientAttendanceAccess(ctx: RequestContext, locked: boolean) {
    if (
      ctx.role === CLIENT_AREA_ACTOR_ROLE ||
      !(await this.can(ctx, LEADFLOW_AGENTS_PERMISSIONS.manage))
    ) {
      throw new ForbiddenException();
    }
    const { settings, companyContextId } = await this.resolveActiveContext(ctx);
    if (!companyContextId)
      throw new BadRequestException('Selecione uma empresa cliente.');
    const rows: { client_attendance_locked: boolean }[] =
      await this.settingsRepository.query(
        `WITH changed AS (
          UPDATE leadflow_client_settings SET client_attendance_locked = $1
          WHERE id = $2 AND tenant_id = $3 AND workspace_id = $4 AND company_context_id = $5
          RETURNING client_attendance_locked
        ) SELECT client_attendance_locked FROM changed`,
        [
          locked,
          settings.id,
          ctx.tenantId,
          this.requireWorkspaceId(ctx),
          companyContextId,
        ],
      );
    if (!rows.length)
      throw new NotFoundException('Configurações da empresa não encontradas.');
    return { companyLocked: rows[0].client_attendance_locked };
  }

  private assertAttendanceAccess(
    ctx: RequestContext,
    settings: LeadFlowClientSettingsEntity,
    behavior: LeadFlowAgentBehaviorConfig | undefined,
    clientOwner: boolean,
    current?: LeadFlowAgentEntity,
  ) {
    if (
      ctx.role !== CLIENT_AREA_ACTOR_ROLE ||
      behavior?.attendance === undefined
    )
      return;
    if (settings.clientAttendanceLocked) {
      throw new ForbiddenException({
        code: 'leadflow_attendance_locked',
        message: 'A agência bloqueou a edição do atendimento desta empresa.',
      });
    }
    const input = behavior.attendance;
    const previous = current?.behaviorConfig.attendance;
    if (
      !clientOwner &&
      (!this.isRecord(input) ||
        input.flow !== undefined ||
        input.mode !== undefined ||
        input.scope !== undefined ||
        input.inboundFilter !== undefined ||
        input.support !== undefined ||
        input.offerScope !== undefined ||
        input.sharePrices !== undefined ||
        (this.isRecord(previous) && previous.mode === 'flow'))
    ) {
      throw new ForbiddenException(
        'Somente o proprietário da empresa pode editar o fluxo, o escopo, o filtro de mensagens e as transferências do suporte.',
      );
    }
  }

  /**
   * A new agent is born working: flow on, with the role's checklist/flow. Only
   * creation calls this (agents that already exist are never touched) and an
   * attendance that already chose a mode or a flow is left alone.
   */
  private materializeNewAgentFlow(
    agent: LeadFlowAgentEntity,
    businessMode: string | null | undefined,
  ): boolean {
    const current = agent.behaviorConfig.attendance;
    if (
      current !== undefined &&
      (!this.isRecord(current) ||
        current.mode !== undefined ||
        current.flow !== undefined)
    )
      return false;
    const currentRecord = this.isRecord(current) ? current : {};
    agent.behaviorConfig = {
      ...agent.behaviorConfig,
      attendance: {
        ...currentRecord,
        version: 2,
        mode: 'flow',
        flow: newAgentAttendanceFlow(
          agent.type,
          businessMode,
        ) as unknown as LeadFlowJsonObject,
        // AG9: a new Support agent hands the sensitive subjects to a person
        // from the start. A stored agent keeps what it had (none).
        ...(agent.type === LeadFlowAgentType.Support &&
        currentRecord.support === undefined
          ? {
              support: {
                sensitiveTopics: [...DEFAULT_SUPPORT_SENSITIVE_TOPICS],
              },
            }
          : {}),
      },
    };
    return true;
  }

  /**
   * "Pedidos e reservas" always runs on a flow: one already on a flow cannot go
   * back to Instruções. A concierge saved before this rule, still on text, is
   * left as it is (no agent changes behaviour without its owner's action).
   */
  private assertFlowOnlyRole(
    type: string,
    previous: LeadFlowJsonValue | undefined,
    input: LeadFlowJsonValue | undefined,
  ) {
    if (
      (type as LeadFlowAgentType) === LeadFlowAgentType.Concierge &&
      this.isRecord(previous) &&
      previous.mode === 'flow' &&
      this.isRecord(input) &&
      input.mode !== undefined &&
      input.mode !== 'flow'
    )
      throw new BadRequestException(
        'Pedidos e reservas funciona sempre em fluxo de atendimento.',
      );
  }

  private preserveAttendanceFlow(
    agent: LeadFlowAgentEntity,
    previous: LeadFlowJsonValue | undefined,
    input: LeadFlowJsonValue | undefined,
  ) {
    if (!this.isRecord(previous) || !this.isRecord(input)) return;
    const mode = input.mode === undefined ? previous.mode : undefined;
    const flow = input.flow === undefined ? previous.flow : undefined;
    // A screen that does not know the scope or the message filter must not
    // erase them by omission.
    const scope = input.scope === undefined ? previous.scope : undefined;
    const inboundFilter =
      input.inboundFilter === undefined ? previous.inboundFilter : undefined;
    const offerScope =
      input.offerScope === undefined ? previous.offerScope : undefined;
    const support = input.support === undefined ? previous.support : undefined;
    const sharePrices =
      input.sharePrices === undefined ? previous.sharePrices : undefined;
    if (
      mode === undefined &&
      flow === undefined &&
      scope === undefined &&
      inboundFilter === undefined &&
      support === undefined &&
      offerScope === undefined &&
      sharePrices === undefined
    )
      return;
    if (mode === 'flow' && input.flow === null) {
      throw new BadRequestException(
        'Escolha Instruções antes de remover o fluxo.',
      );
    }
    const next = agent.behaviorConfig.attendance;
    agent.behaviorConfig.attendance = {
      ...(this.isRecord(next) ? next : {}),
      version: 2,
      ...(mode === undefined ? {} : { mode }),
      ...(flow === undefined ? {} : { flow }),
      ...(scope === undefined ? {} : { scope }),
      ...(inboundFilter === undefined ? {} : { inboundFilter }),
      ...(support === undefined ? {} : { support }),
      ...(offerScope === undefined ? {} : { offerScope }),
      ...(sharePrices === undefined ? {} : { sharePrices }),
    };
  }

  private async saveAttendanceChecked(
    ctx: RequestContext,
    active: ActiveContext,
    agent: LeadFlowAgentEntity,
    behavior: LeadFlowAgentBehaviorConfig | undefined,
    clientOwner: boolean,
  ) {
    if (ctx.role !== CLIENT_AREA_ACTOR_ROLE || (!agent.id && !behavior)) {
      return this.agentsRepository.save(agent);
    }
    return this.agentsRepository.manager.transaction(async (manager) => {
      // The company-wide toggle and a client save contend for the same row.
      const locked = await manager.findOne(LeadFlowClientSettingsEntity, {
        where: {
          id: active.settings.id,
          tenantId: ctx.tenantId,
          workspaceId: this.requireWorkspaceId(ctx),
        },
        lock: { mode: 'pessimistic_read' },
      });
      if (!locked)
        throw new NotFoundException(
          'Configurações da empresa não encontradas.',
        );
      const current = agent.id
        ? await manager.findOne(LeadFlowAgentEntity, {
            where: { ...this.scopeWhere(ctx, active), id: agent.id },
            lock: { mode: 'pessimistic_write' },
          })
        : null;
      if (agent.id && !current)
        throw new NotFoundException('Agente não encontrado neste contexto.');
      this.assertAttendanceAccess(
        ctx,
        locked,
        behavior,
        clientOwner,
        current ?? undefined,
      );
      const previous = current?.behaviorConfig.attendance;
      if (current && !behavior) {
        agent.behaviorConfig = current.behaviorConfig;
      } else if (current && behavior?.attendance === undefined) {
        delete agent.behaviorConfig.attendance;
        if (previous !== undefined) agent.behaviorConfig.attendance = previous;
      } else if (current) {
        this.preserveAttendanceFlow(agent, previous, behavior?.attendance);
      }
      return manager.save(LeadFlowAgentEntity, agent);
    });
  }

  /**
   * "Está correto": seals the saved instructions the person had reviewed. It
   * does not publish a version — the seal is not runtime configuration.
   */
  async confirmAttendanceReview(
    ctx: RequestContext,
    id: string,
    textHash: string,
  ): Promise<LeadFlowAgentDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const agent = await this.findScopedAgent(ctx, active, id);
    if (!ctx.userId) throw new ForbiddenException('User context is required.');
    const text = savedAttendanceInstructions(agent);
    if (!text || attendanceTextHash(text) !== textHash)
      throw new ConflictException(
        'O texto salvo é diferente do revisado. Salve e revise novamente.',
      );

    agent.metadata = {
      ...agent.metadata,
      [ATTENDANCE_REVIEW_METADATA_KEY]: {
        textHash,
        reviewedAt: new Date().toISOString(),
        confirmedByUserId: ctx.userId,
      },
    };
    agent.updatedById = ctx.userId;
    await this.agentsRepository.save(agent);
    return this.detail(ctx, agent.id);
  }

  async activate(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAgentDetailResponse> {
    return this.transition(ctx, id, LeadFlowAgentStatus.Active);
  }

  async pause(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAgentDetailResponse> {
    return this.transition(ctx, id, LeadFlowAgentStatus.Paused);
  }

  /**
   * OR5 — pause with a return date (`null` = no date, like `pause`). The
   * resume job brings the agent back once `until` passes.
   */
  async pauseUntil(
    ctx: RequestContext,
    id: string,
    until: Date | null,
  ): Promise<LeadFlowAgentDetailResponse> {
    return this.transition(ctx, id, LeadFlowAgentStatus.Paused, {
      pausedUntil: until,
    });
  }

  /** OR5 — the agent row in the caller's context (agent-scoped proposals). */
  async findScopedEntity(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAgentEntity> {
    const active = await this.resolveActiveContext(ctx);
    return this.findScopedAgent(ctx, active, id);
  }

  /**
   * OR5 — the resume job's step for one agent whose timed pause is due. Runs
   * without a user, in the agent's own persisted context (never a payload's).
   * Idempotent: an agent no longer paused, or whose pause moved or was
   * cleared, is left alone. Returns the agent when it was resumed.
   */
  async resumeExpiredPause(
    row: Pick<
      LeadFlowAgentEntity,
      'id' | 'tenantId' | 'workspaceId' | 'agencyClientId' | 'companyContextId'
    >,
    now = new Date(),
  ): Promise<LeadFlowAgentEntity | null> {
    const ctx: RequestContext = {
      tenantId: row.tenantId,
      workspaceId: row.workspaceId,
      ...(row.agencyClientId && row.companyContextId
        ? {
            managedContext: {
              productKey: 'leadflow',
              operatingMode: 'client',
              clientId: row.agencyClientId,
              companyContextId: row.companyContextId,
              managedTenantId: null,
            },
          }
        : {}),
    };
    const agent = await this.findScopedEntity(ctx, row.id);
    if (
      agent.status !== LeadFlowAgentStatus.Paused ||
      !agent.pausedUntil ||
      agent.pausedUntil.getTime() > now.getTime()
    )
      return null;
    await this.transition(ctx, agent.id, LeadFlowAgentStatus.Active, {
      reasonCode: 'agent_pause_expired',
    });
    return agent;
  }

  async archive(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAgentDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const agent = await this.findScopedAgent(ctx, active, id);

    if (agent.isProtected) {
      throw new BadRequestException(
        'Este agente é protegido pela plataforma e não pode ser arquivado.',
      );
    }

    if (agent.status !== LeadFlowAgentStatus.Archived) {
      agent.status = LeadFlowAgentStatus.Archived;
      agent.archivedAt = new Date();
      agent.updatedById = ctx.userId ?? null;
      await this.agentsRepository.save(agent);

      await this.bindingReconciler.reconcile(ctx, {
        trigger: 'agent_archived',
      });

      await this.recordOperationalStatus(
        agent,
        RoomAgentOperationalStatus.Offline,
        'agent_archived',
      );
    }

    return this.detail(ctx, agent.id);
  }

  async unarchive(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAgentDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const agent = await this.findScopedAgent(ctx, active, id);

    if (agent.status !== LeadFlowAgentStatus.Archived) {
      throw new BadRequestException('Este agente não está arquivado.');
    }

    agent.status = LeadFlowAgentStatus.Draft;
    agent.archivedAt = null;
    agent.updatedById = ctx.userId ?? null;
    await this.agentsRepository.save(agent);

    return this.detail(ctx, agent.id);
  }

  async softDelete(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAgentDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const agent = await this.findScopedAgent(ctx, active, id);

    if (agent.isProtected) {
      throw new BadRequestException(
        'Este agente é protegido pela plataforma e não pode ser excluído.',
      );
    }

    const activeConversations = await this.conversationsRepository.count({
      where: {
        tenantId: agent.tenantId,
        workspaceId: agent.workspaceId,
        assignedAgentId: agent.id,
        status: Not(In(['resolved', 'closed', 'archived'])),
      },
    });

    if (activeConversations > 0) {
      throw new ConflictException(
        `Este agente ainda possui ${activeConversations} conversa(s) em andamento. Encerre-as antes de excluir.`,
      );
    }

    const archivedByDeletion = agent.status !== LeadFlowAgentStatus.Archived;
    const deletedAt = new Date();
    if (archivedByDeletion) {
      agent.status = LeadFlowAgentStatus.Archived;
      agent.archivedAt = deletedAt;
      agent.updatedById = ctx.userId ?? null;
    }
    agent.deletedAt = deletedAt;
    agent.deletedById = ctx.userId ?? null;
    await this.agentsRepository.save(agent);

    if (archivedByDeletion) {
      await this.bindingReconciler.reconcile(ctx, {
        trigger: 'agent_archived',
      });
      await this.recordOperationalStatus(
        agent,
        RoomAgentOperationalStatus.Offline,
        'agent_archived',
      );
    }

    return this.detail(ctx, agent.id, { withDeleted: true });
  }

  async publish(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAgentDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const agent = await this.findScopedAgent(ctx, active, id);

    if (agent.status === LeadFlowAgentStatus.Archived) {
      throw new BadRequestException(
        'Desarquive o agente antes de ativar, pausar ou publicar.',
      );
    }

    await this.publishVersion(ctx, agent, active, { force: true });

    return this.detail(ctx, agent.id);
  }

  /**
   * Publica a configuração atual do agente como uma nova versão.
   *
   * Sem `force`, uma publicação cuja fotografia é idêntica à versão vigente é
   * ignorada — é o que permite publicar automaticamente a cada alteração de um
   * agente ativo sem encher o histórico de versões iguais.
   */
  private async publishVersion(
    ctx: RequestContext,
    agent: LeadFlowAgentEntity,
    active: ActiveContext,
    opts?: { force?: boolean },
  ): Promise<boolean> {
    const bindings = await this.loadBindings(agent.id);

    const snapshot = this.runtimeConfigService.buildAgentContract(
      agent,
      active.settings,
      bindings,
    );

    if (
      !opts?.force &&
      (await this.matchesPublishedSnapshot(agent, snapshot))
    ) {
      return false;
    }

    const nextVersion = await this.nextVersionNumber(agent.id);
    const version = await this.versionsRepository.save(
      this.versionsRepository.create({
        tenantId: agent.tenantId,
        agentId: agent.id,
        version: nextVersion,
        status: LeadFlowAgentVersionStatus.Published,
        snapshot,
        createdById: ctx.userId ?? null,
      }),
    );

    agent.publishedVersionId = version.id;
    agent.updatedById = ctx.userId ?? null;
    // A versão publicada é uma das dependências de readiness: sem recalcular
    // aqui, o agente continuaria reportando "published_version" em falta.
    agent.readiness = this.computeReadiness(agent, active.settings, bindings);
    await this.agentsRepository.save(agent);

    await this.bindingReconciler.reconcile(ctx, {
      trigger: 'agent_published',
    });

    return true;
  }

  /**
   * Publicação automática de um agente em operação. Um agente pausado ou em
   * rascunho não publica sozinho: sua configuração ainda está sendo montada, e
   * publicar seria colocá-la em vigor antes da decisão de ativar.
   */
  private async republishIfLive(
    ctx: RequestContext,
    agent: LeadFlowAgentEntity,
    active: ActiveContext,
  ): Promise<void> {
    if (agent.status !== LeadFlowAgentStatus.Active) return;
    await this.publishVersion(ctx, agent, active);
  }

  private async matchesPublishedSnapshot(
    agent: LeadFlowAgentEntity,
    snapshot: LeadFlowAgentRuntimeConfigResponse,
  ): Promise<boolean> {
    if (!agent.publishedVersionId) return false;

    const published = await this.versionsRepository.findOne({
      where: { id: agent.publishedVersionId, agentId: agent.id },
    });
    if (!published?.snapshot) return false;

    return (
      comparableSnapshot(published.snapshot) === comparableSnapshot(snapshot)
    );
  }

  async getAgentRuntimeConfig(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAgentRuntimeConfigResponse> {
    const active = await this.resolveActiveContext(ctx);
    const agent = await this.findScopedAgent(ctx, active, id);
    const bindings = await this.loadBindings(agent.id);

    return this.runtimeConfigService.buildAgentContract(
      agent,
      active.settings,
      bindings,
    );
  }

  /**
   * The agent, its settings and the contract its current configuration would
   * publish — scoped exactly like every other agent read. Used by the dry-run
   * simulation, which must test what the operator just saved, published or not.
   */
  async getSimulationSubject(ctx: RequestContext, id: string) {
    const active = await this.resolveActiveContext(ctx);
    const agent = await this.findScopedAgent(ctx, active, id);
    const bindings = await this.loadBindings(agent.id);
    return {
      agent,
      settings: active.settings,
      contract: this.runtimeConfigService.buildAgentContract(
        agent,
        active.settings,
        bindings,
      ),
    };
  }

  async getContextRuntimeConfig(
    ctx: RequestContext,
  ): Promise<LeadFlowAgentsRuntimeConfigResponse> {
    const active = await this.resolveActiveContext(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const agents = await this.agentsRepository.find({
      where: {
        ...this.scopeWhere(ctx, active),
        status: LeadFlowAgentStatus.Active,
      },
      order: { createdAt: 'ASC' },
    });
    const bindingsByAgent = await this.loadBindingsByAgent(
      agents.map((agent) => agent.id),
    );

    const agentContracts = agents.map((agent) =>
      this.runtimeConfigService.buildAgentContract(
        agent,
        active.settings,
        bindingsByAgent.get(agent.id) ?? [],
      ),
    );

    return this.runtimeConfigService.buildContextContract(
      ctx.tenantId,
      workspaceId,
      active.settings,
      active.businessModeKey,
      agentContracts,
    );
  }

  private async transition(
    ctx: RequestContext,
    id: string,
    status: LeadFlowAgentStatus,
    options: { pausedUntil?: Date | null; reasonCode?: string } = {},
  ): Promise<LeadFlowAgentDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const agent = await this.findScopedAgent(ctx, active, id);

    if (agent.status === LeadFlowAgentStatus.Archived) {
      throw new BadRequestException(
        'Desarquive o agente antes de ativar, pausar ou publicar.',
      );
    }

    if (
      status === LeadFlowAgentStatus.Active &&
      options.reasonCode !== 'agent_pause_expired'
    ) {
      const attendance = agent.behaviorConfig.attendance;
      if (
        attendance &&
        typeof attendance === 'object' &&
        !Array.isArray(attendance) &&
        attendance.mode === 'flow'
      ) {
        let flow: AgentAttendance['flow'];
        try {
          flow = normalizeAgentAttendance(attendance)?.flow;
        } catch (error) {
          if (!(error instanceof AgentAttendanceInvalidError)) throw error;
          throw new BadRequestException(
            'Corrija o fluxo salvo antes de ativar o agente.',
          );
        }
        if (!flow) {
          throw new BadRequestException(
            'Adicione um fluxo antes de ativar o agente.',
          );
        }
        const businessMode = active.isCustomBusinessMode
          ? null
          : active.businessModeKey;
        const verification = verifyAttendanceFlow(flow, businessMode);
        if (!verification.ok) {
          throw new BadRequestException({
            message: verification.errors.map(({ message }) => message),
            code: 'attendance_flow_invalid',
          });
        }
      }
      await this.bindingReconciler.assertRouting(agent);
    }

    agent.status = status;
    // OR5: a manual pause or activation always ends a timed pause.
    agent.pausedUntil =
      status === LeadFlowAgentStatus.Paused
        ? (options.pausedUntil ?? null)
        : null;
    agent.updatedById = ctx.userId ?? null;
    await this.agentsRepository.save(agent);

    if (status === LeadFlowAgentStatus.Active) {
      // Ativar já publica: a operação não deve depender de o usuário lembrar
      // de um segundo botão para o agente sair do papel.
      await this.publishVersion(ctx, agent, active);
      await this.bindingReconciler.reconcile(ctx, {
        trigger: 'agent_activated',
      });
    }

    await this.recordOperationalStatus(
      agent,
      status === LeadFlowAgentStatus.Active
        ? RoomAgentOperationalStatus.Available
        : RoomAgentOperationalStatus.Paused,
      options.reasonCode ??
        (status === LeadFlowAgentStatus.Active
          ? 'agent_activated'
          : 'agent_paused'),
    );

    return this.detail(ctx, agent.id);
  }

  private async recordOperationalStatus(
    agent: LeadFlowAgentEntity,
    nextStatus: RoomAgentOperationalStatus,
    reasonCode: string,
  ) {
    try {
      await this.operationsRoomState.recordTransition({
        tenantId: agent.tenantId,
        workspaceId: agent.workspaceId,
        agentId: agent.id,
        nextStatus,
        occurredAt: new Date(),
        source: RoomOperationalSource.AgentRuntime,
        sourceEventId: `${reasonCode}:${agent.id}:${randomUUID()}`,
        reasonCode,
      });
    } catch (error) {
      this.logger.warn(
        `Não foi possível publicar telemetria ${reasonCode} do agente ${agent.id}: ${telemetryErrorCode(error)}`,
      );
    }
  }

  private applyPreset(
    agent: LeadFlowAgentEntity,
    preset: LeadFlowAgentPresetCatalogItem,
    dto: ProvisionAgentDto,
  ): LeadFlowAgentEntity {
    agent.presetKey = preset.key;
    agent.type = preset.type;
    agent.name = dto.name ?? preset.name;
    agent.description = dto.description ?? preset.description;
    agent.isSystem = preset.isSystem;
    agent.isCustom = false;
    agent.isProtected = preset.isProtected;
    agent.behaviorConfig = {
      ...preset.behaviorConfig,
      ...(dto.behaviorConfig ?? {}),
    };
    agent.promptConfig = { ...preset.promptConfig };
    agent.handoffPolicy = { ...preset.handoffPolicy };
    agent.crmPolicy = { ...preset.crmPolicy };
    agent.channelPolicy = {
      ...preset.channelPolicy,
      activationPolicy: this.safeActivationPolicy(),
    };
    agent.avatarConfig = {
      ...preset.avatarConfig,
      ...(dto.avatarConfig ?? {}),
    };
    agent.metadata = {
      allowedActions: [...preset.allowedActions],
      safetyRules: [...preset.safetyRules],
      source: 'preset',
      presetKey: preset.key,
    };

    return agent;
  }

  private async detail(
    ctx: RequestContext,
    id: string,
    opts?: { withDeleted?: boolean },
  ): Promise<LeadFlowAgentDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const agent = await this.findScopedAgent(ctx, active, id, opts);
    const bindings = await this.loadBindings(agent.id);

    return {
      ...mapAgentDetail(agent, bindings),
      // O agente pode ter sido criado em outro Business Mode; vale o do contexto.
      businessModeKey: active.businessModeKey,
      attendanceBusinessMode: active.isCustomBusinessMode
        ? null
        : active.businessModeKey,
      attendanceOffers: registeredOffers(
        active.settings.companyContextPublished,
      ),
      attendanceAccess: {
        companyLocked: active.settings.clientAttendanceLocked === true,
        companyScoped: Boolean(active.companyContextId),
      },
      handoffPolicy: resolveHandoffPolicyForType(
        agent.type,
        agent.handoffPolicy,
      ),
    };
  }

  private async findScopedAgent(
    ctx: RequestContext,
    active: ActiveContext,
    id: string,
    opts?: { withDeleted?: boolean },
  ): Promise<LeadFlowAgentEntity> {
    const agent = await this.agentsRepository.findOne({
      where: { ...this.scopeWhere(ctx, active), id },
      withDeleted: opts?.withDeleted ?? false,
    });

    if (!agent) {
      throw new NotFoundException('Agente não encontrado neste contexto.');
    }

    return agent;
  }

  private scopeWhere(ctx: RequestContext, active: ActiveContext) {
    return {
      tenantId: ctx.tenantId,
      workspaceId: this.requireWorkspaceId(ctx),
      contextType: active.contextType,
      agencyClientId: active.agencyClientId ?? IsNull(),
      companyContextId: active.companyContextId ?? IsNull(),
    };
  }

  private async resolveActiveContext(
    ctx: RequestContext,
  ): Promise<ActiveContext> {
    const scope = resolveCompanyAwareScope(ctx);
    const workspaceId = scope.workspaceId;
    const managedClientId = scope.agencyClientId;

    const settings = managedClientId
      ? await this.settingsRepository.findOne({
          where: {
            tenantId: ctx.tenantId,
            workspaceId,
            contextType: LeadFlowSettingsContextType.Client,
            agencyClientId: managedClientId,
            companyContextId: scope.companyContextId ?? IsNull(),
          },
        })
      : await this.settingsRepository.findOne({
          where: {
            tenantId: ctx.tenantId,
            workspaceId,
            contextType: LeadFlowSettingsContextType.Agency,
            agencyClientId: IsNull(),
            companyContextId: IsNull(),
          },
        });

    if (!settings) {
      throw new NotFoundException(
        'Configure o LeadFlow Settings deste contexto antes de usar os Agentes.',
      );
    }

    return {
      settings,
      contextType: settings.contextType,
      agencyClientId: settings.agencyClientId,
      companyContextId: settings.companyContextId,
      businessModeKey: settings.businessModeKey,
      isCustomBusinessMode: this.presetService.isCustomBusinessMode(
        settings.businessModeKey,
      ),
    };
  }

  private async createDefaultBindings(
    agent: LeadFlowAgentEntity,
    settings: LeadFlowClientSettingsEntity,
  ): Promise<void> {
    const integrations = settings.enabledIntegrations ?? {};
    const allowedChannels: string[] = [];
    const bindings: LeadFlowAgentChannelBindingEntity[] = [];

    for (const [channelKey, rawConfig] of Object.entries(integrations)) {
      if (!this.isRecord(rawConfig) || rawConfig.enabled === false) {
        continue;
      }

      const provider =
        typeof rawConfig.provider === 'string'
          ? rawConfig.provider
          : channelKey;
      const connections = Array.isArray(rawConfig.connections)
        ? rawConfig.connections
        : [];
      const firstConnection = connections.find((item) => this.isRecord(item));
      const externalRef =
        firstConnection && typeof firstConnection.id === 'string'
          ? firstConnection.id
          : null;

      allowedChannels.push(channelKey);
      bindings.push(
        this.bindingsRepository.create({
          tenantId: agent.tenantId,
          workspaceId: agent.workspaceId,
          agentId: agent.id,
          channelKey,
          provider,
          externalRef,
          status: externalRef
            ? LeadFlowAgentChannelStatus.Pending
            : LeadFlowAgentChannelStatus.Unbound,
          config: {},
        }),
      );
    }

    if (bindings.length) {
      await this.bindingsRepository.save(bindings);
    }

    agent.channelPolicy = {
      ...agent.channelPolicy,
      allowedChannels,
      defaultChannel: allowedChannels[0] ?? null,
    };
    await this.agentsRepository.save(agent);
  }

  private async loadBindings(
    agentId: string,
  ): Promise<LeadFlowAgentChannelBindingEntity[]> {
    return this.bindingsRepository.find({
      where: { agentId },
      order: { channelKey: 'ASC' },
    });
  }

  private async loadBindingsByAgent(
    agentIds: string[],
  ): Promise<Map<string, LeadFlowAgentChannelBindingEntity[]>> {
    const map = new Map<string, LeadFlowAgentChannelBindingEntity[]>();
    if (!agentIds.length) {
      return map;
    }

    const bindings = await this.bindingsRepository.find({
      where: agentIds.map((agentId) => ({ agentId })),
      order: { channelKey: 'ASC' },
    });

    for (const binding of bindings) {
      const list = map.get(binding.agentId) ?? [];
      list.push(binding);
      map.set(binding.agentId, list);
    }

    return map;
  }

  private async nextVersionNumber(agentId: string): Promise<number> {
    const latest = await this.versionsRepository.findOne({
      where: { agentId },
      order: { version: 'DESC' },
    });

    return (latest?.version ?? 0) + 1;
  }

  private computeReadiness(
    agent: LeadFlowAgentEntity,
    settings: LeadFlowClientSettingsEntity | null,
    bindings: LeadFlowAgentChannelBindingEntity[],
  ): LeadFlowAgentReadiness {
    // Single source of truth, shared with the runtime contract, so the
    // readiness we persist and the readiness a runtime reads never disagree.
    return computeAgentReadiness(agent, settings, bindings);
  }

  private async assertDeveloper(ctx: RequestContext): Promise<void> {
    const allowed = await this.can(
      ctx,
      LEADFLOW_AGENTS_PERMISSIONS.developerManage,
    );
    if (!allowed) {
      throw new ForbiddenException(
        'Requer permissão de developer para configuração avançada ou prompt bruto.',
      );
    }
  }

  private async assertChannelManage(ctx: RequestContext): Promise<void> {
    const allowed = await this.can(
      ctx,
      LEADFLOW_AGENTS_PERMISSIONS.channelManage,
    );
    if (!allowed) {
      throw new ForbiddenException(
        'Requer permissão para gerenciar canais dos agentes.',
      );
    }
  }

  private safeActivationPolicy(): NonNullable<
    LeadFlowAgentChannelPolicy['activationPolicy']
  > {
    return {
      version: 1,
      trigger: 'manual',
      keywords: [],
      keywordMode: 'word',
      adFilters: {},
      expiresAfterMinutes: 1440,
      afterHandoff: 'require_explicit_return',
      automaticEffects: { reply: false, crm: false, followUp: false },
    };
  }

  /**
   * Troca o papel de um agente já provisionado.
   *
   * Mantém tudo que é escolha do operador (nome, descrição, avatar, tom,
   * canais e responsáveis nominais) e ajusta só o que o papel governa: ações
   * permitidas e defaults de handoff. Um agente que veio de um preset deixa de
   * ser aquele preset — continuar apontando para ele diria que este é o modelo
   * "Recepção" da Lyra quando ele passou a ser um agente de vendas.
   */
  private applyTypeChange(
    agent: LeadFlowAgentEntity,
    type: LeadFlowAgentType,
  ): void {
    if (agent.type === type) return;

    agent.type = type;
    agent.handoffPolicy = {
      ...agent.handoffPolicy,
      ...getHandoffPolicyDefaultsForType(type),
    };
    agent.metadata = {
      ...agent.metadata,
      allowedActions: getAllowedActionsForType(type),
    };

    if (agent.presetKey || agent.isProtected || agent.isSystem) {
      const originPresetKey =
        agent.presetKey ??
        (typeof agent.metadata?.presetKey === 'string'
          ? agent.metadata.presetKey
          : null);
      agent.presetKey = null;
      agent.isSystem = false;
      agent.isCustom = true;
      agent.isProtected = false;
      agent.metadata = {
        ...agent.metadata,
        source: 'custom',
        derivedFromPresetKey: originPresetKey,
        presetKey: null,
      };
    }
  }

  /**
   * Ids de usuário do handoff: UUIDs, em número sensato. Repetição não é erro
   * — a lista vem de uma seleção na tela — mas é guardada uma vez só, para o
   * destinatário não receber a mesma notificação duas vezes.
   */
  /**
   * Rotas de transferência ("quando o contato quiser X → pessoa Y"). Estrutura
   * pelo catálogo; cada pessoa precisa ser membro ativo do mesmo workspace.
   * Uma rota que o agente já tinha, igual, é mantida mesmo que a pessoa tenha
   * saído da equipe — senão salvar qualquer outra coisa ficaria bloqueado; o
   * runtime ignora essa rota e cai no handoff de sempre.
   */
  private async validateHandoffRoutes(
    ctx: RequestContext,
    stored: LeadFlowAgentEntity['handoffPolicy'],
    incoming: NonNullable<PatchAgentDto['handoffPolicy']>,
  ): Promise<{
    routes?: LeadFlowJsonObject[];
    defaultRouteId?: string | null;
  }> {
    if (incoming.routes === undefined && incoming.defaultRouteId === undefined)
      return {};
    const previous = readHandoffRoutes(stored);
    let normalized: HandoffRoutes;
    try {
      normalized = normalizeHandoffRoutes({
        routes: incoming.routes ?? previous.routes,
        defaultRouteId:
          incoming.defaultRouteId === undefined
            ? previous.defaultRouteId
            : incoming.defaultRouteId,
      });
    } catch (error) {
      if (error instanceof HandoffRoutesError) {
        throw new BadRequestException(
          `Handoff routes are invalid: ${error.code}.`,
        );
      }
      throw error;
    }
    const keyOf = (route: {
      id: string;
      targetId: string;
      stageId?: string | null;
    }) => `${route.id}:${route.targetId}:${route.stageId ?? ''}`;
    const retained = new Set(previous.routes.map(keyOf));
    const toCheck = [
      ...new Set(
        normalized.routes
          .filter(
            (route) =>
              route.targetType === 'user' && !retained.has(keyOf(route)),
          )
          .map((route) => route.targetId),
      ),
    ];
    // A Área do Cliente já prova o vínculo na própria camada de escopo.
    if (toCheck.length && ctx.role !== CLIENT_AREA_ACTOR_ROLE) {
      const members = await this.workspaceUsersRepository.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: this.requireWorkspaceId(ctx),
          userId: In(toCheck),
          status: 'active',
        },
      });
      const active = new Set<string | null>(
        members.map((member) => member.userId),
      );
      if (toCheck.some((userId) => !active.has(userId))) {
        throw new BadRequestException(
          'Handoff routes are invalid: route_target_not_member.',
        );
      }
    }
    // Pipeline novo: precisa existir neste tenant e workspace, estar ativo, e o
    // estágio de entrada (se houver) precisa ser dele. O envio confere de novo.
    const pipelinesToCheck = normalized.routes.filter(
      (route) => route.targetType === 'pipeline' && !retained.has(keyOf(route)),
    );
    if (pipelinesToCheck.length && ctx.role !== CLIENT_AREA_ACTOR_ROLE) {
      const workspaceId = this.requireWorkspaceId(ctx);
      const manager = this.agentsRepository.manager;
      for (const route of pipelinesToCheck) {
        const pipeline = await manager
          .getRepository(CrmPipelineEntity)
          .findOneBy({
            id: route.targetId,
            tenantId: ctx.tenantId,
            workspaceId,
          });
        if (!pipeline || pipeline.status !== 'active') {
          throw new BadRequestException(
            'Handoff routes are invalid: route_target_not_pipeline.',
          );
        }
        if (route.stageId) {
          const stage = await manager.getRepository(CrmStageEntity).findOneBy({
            id: route.stageId,
            tenantId: ctx.tenantId,
            workspaceId,
            pipelineId: pipeline.id,
          });
          if (!stage) {
            throw new BadRequestException(
              'Handoff routes are invalid: route_stage_not_in_pipeline.',
            );
          }
        }
      }
    }
    return {
      routes: normalized.routes as unknown as LeadFlowJsonObject[],
      defaultRouteId: normalized.defaultRouteId,
    };
  }

  private validateHandoffTargetUserIds(value: unknown): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > 20) {
      throw new BadRequestException('Handoff target users are invalid.');
    }
    if (value.some((item) => typeof item !== 'string')) {
      throw new BadRequestException('Handoff target users are invalid.');
    }

    const ids = [...new Set(value as string[])];
    if (ids.some((id) => !UUID_PATTERN.test(id))) {
      throw new BadRequestException('Handoff target users are invalid.');
    }

    return ids;
  }

  /**
   * Regras de ativação por canal. As chaves são ids de canal do Inbox; o valor
   * passa pela mesma validação da regra padrão, então nenhuma delas pode
   * introduzir keyword com regex ou efeito automático.
   */
  private validateChannelActivationPolicies(
    value: LeadFlowAgentChannelPolicy['channelActivationPolicies'],
  ): Record<string, LeadFlowAgentActivationPolicy> {
    if (!value) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new BadRequestException('Channel activation policies are invalid.');
    }

    const entries = Object.entries(value);
    if (entries.length > 50) {
      throw new BadRequestException('Channel activation policies are invalid.');
    }

    const result: Record<string, LeadFlowAgentActivationPolicy> = {};
    for (const [channelId, policy] of entries) {
      if (!UUID_PATTERN.test(channelId)) {
        throw new BadRequestException(
          'Channel activation policies are invalid.',
        );
      }
      result[channelId] = this.validateActivationPolicy(policy);
    }

    return result;
  }

  /** Channel ids are configuration only; ownership is still proved server-side. */
  private async assertChannelPoliciesInScope(
    policy: LeadFlowAgentChannelPolicy,
    active: ActiveContext,
  ): Promise<void> {
    const ids = Object.keys(policy.channelActivationPolicies ?? {});
    if (!ids.length) return;
    if (!this.channelsRepository) {
      throw new BadRequestException('Channel activation policies are invalid.');
    }
    const channels = await this.channelsRepository.find({
      where: {
        id: In(ids),
        tenantId: active.settings.tenantId,
        workspaceId: active.settings.workspaceId,
        agencyClientId: active.agencyClientId ?? IsNull(),
        companyContextId: active.companyContextId ?? IsNull(),
      },
    });
    if (channels.length !== ids.length) {
      throw new BadRequestException('Channel activation policies are invalid.');
    }
  }

  private validateActivationPolicy(
    value: LeadFlowAgentChannelPolicy['activationPolicy'],
  ) {
    if (!value) return this.safeActivationPolicy();
    if (
      !['manual', 'every_eligible', 'keywords', 'ad_referral'].includes(
        value.trigger,
      )
    ) {
      throw new BadRequestException('Activation trigger is invalid.');
    }
    const keywords = value.keywords ?? [];
    if (
      keywords.length > 50 ||
      keywords.some(
        (item) => typeof item !== 'string' || !item.trim() || item.length > 80,
      )
    ) {
      throw new BadRequestException('Activation keywords are invalid.');
    }
    if (keywords.some((item) => /[.*+?^${}()|[\]\\]/.test(item))) {
      throw new BadRequestException(
        'Regular expressions are not allowed in activation keywords.',
      );
    }
    return {
      ...this.safeActivationPolicy(),
      ...value,
      version: 1 as const,
      keywords: keywords.map((item) => item.trim()),
      automaticEffects: {
        reply: false as const,
        crm: false as const,
        followUp: false as const,
      },
      afterHandoff: 'require_explicit_return' as const,
    };
  }

  /**
   * IX3 (D-IX-6): comments answer only to a specific rule. `every_eligible`
   * is refused here and in the evaluator — an agent answering every comment
   * is spam in Meta's eyes (RK-IX-9).
   */
  private validateCommentActivationPolicy(
    value: LeadFlowAgentCommentActivationPolicy | null | undefined,
  ): LeadFlowAgentCommentActivationPolicy {
    const off: LeadFlowAgentCommentActivationPolicy = {
      version: 1,
      trigger: 'manual',
      keywords: [],
      keywordMode: 'word',
      adFilters: {},
      publicReplyText: null,
    };
    if (value === undefined || value === null) return off;
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new BadRequestException('Comment activation policy is invalid.');
    }
    if ((value.trigger as string) === 'every_eligible') {
      throw new BadRequestException(
        'Comment activation cannot answer every comment.',
      );
    }
    if (!['manual', 'keywords', 'ad_referral'].includes(value.trigger)) {
      throw new BadRequestException('Comment activation trigger is invalid.');
    }
    const keywords = value.keywords ?? [];
    if (
      !Array.isArray(keywords) ||
      keywords.length > 50 ||
      keywords.some(
        (item) => typeof item !== 'string' || !item.trim() || item.length > 80,
      )
    ) {
      throw new BadRequestException('Comment activation keywords are invalid.');
    }
    if (keywords.some((item) => /[.*+?^${}()|[\]\\]/.test(item))) {
      throw new BadRequestException(
        'Regular expressions are not allowed in activation keywords.',
      );
    }
    if (value.trigger === 'keywords' && keywords.length === 0) {
      throw new BadRequestException('Comment activation keywords are invalid.');
    }
    const adFilters: NonNullable<
      LeadFlowAgentCommentActivationPolicy['adFilters']
    > = {};
    const rawFilters =
      value.adFilters && typeof value.adFilters === 'object'
        ? value.adFilters
        : {};
    for (const key of ['accountId', 'campaignId', 'adId'] as const) {
      const list = rawFilters[key];
      if (list === undefined) continue;
      if (
        !Array.isArray(list) ||
        list.length > 50 ||
        list.some(
          (item) =>
            typeof item !== 'string' || !/^[A-Za-z0-9_.:-]{1,180}$/.test(item),
        )
      ) {
        throw new BadRequestException(
          'Comment activation ad filters are invalid.',
        );
      }
      adFilters[key] = list;
    }
    const publicReplyText =
      typeof value.publicReplyText === 'string'
        ? value.publicReplyText.trim()
        : '';
    if (publicReplyText.length > 280) {
      throw new BadRequestException('Comment public reply text is too long.');
    }
    return {
      version: 1,
      trigger: value.trigger,
      keywords: keywords.map((item) => item.trim()),
      keywordMode:
        value.keywordMode === 'phrase_contains' ? 'phrase_contains' : 'word',
      adFilters,
      publicReplyText: publicReplyText || null,
    };
  }

  private validateBehaviorConfig(
    value: LeadFlowAgentBehaviorConfig,
    businessMode?: string | null,
  ) {
    // What the screen has always sent and the runtime assumes when absent.
    const introduction = value.introductionPolicy ?? 'first_reply';
    if (!['never', 'first_reply', 'when_asked'].includes(introduction)) {
      throw new BadRequestException('Agent introduction policy is invalid.');
    }
    const disclosure =
      typeof value.aiDisclosure === 'string'
        ? value.aiDisclosure.trim()
        : 'Sou um assistente virtual.';
    if (!disclosure || disclosure.length > 240)
      throw new BadRequestException('AI disclosure is invalid.');
    const forbiddenHumanClaim =
      /\b(sou|como)\s+(uma?\s+)?(pessoa|humano|humana|funcion[aá]ri[oa])\b/i;
    if (forbiddenHumanClaim.test(disclosure))
      throw new BadRequestException(
        'Agent cannot claim to be human or an employee.',
      );
    let attendance: AgentAttendance | undefined;
    try {
      attendance = normalizeAgentAttendance(value.attendance, {
        businessMode,
        requireCompleteFlow: true,
      });
    } catch (error) {
      throw new BadRequestException(
        error instanceof AgentAttendanceInvalidError
          ? `Agent attendance is invalid: ${error.message}`
          : 'Agent attendance is invalid.',
      );
    }
    const rest = { ...value };
    delete rest.attendance;
    return {
      ...rest,
      ...(attendance
        ? { attendance: attendance as unknown as LeadFlowJsonObject }
        : {}),
      introductionPolicy: introduction,
      aiDisclosure: disclosure,
    };
  }

  private async can(
    ctx: RequestContext,
    permissionKey: string,
  ): Promise<boolean> {
    // Only the Manager-bound exposed patch calls channel management. Its company and nested
    // channel ids were proved by the bridge; developer powers never cross this surface.
    if (ctx.role === CLIENT_AREA_ACTOR_ROLE)
      return (
        permissionKey === LEADFLOW_AGENTS_PERMISSIONS.channelManage &&
        ctx.managedContext?.productKey === 'leadflow' &&
        ctx.managedContext.operatingMode === 'client' &&
        !!ctx.managedContext.clientId &&
        !!ctx.managedContext.companyContextId
      );
    if (!ctx.userId || !ctx.role) {
      return false;
    }

    const context: PermissionContext = {
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      role: ctx.role,
    };

    return this.permissionService.can(context, permissionKey);
  }

  private requireWorkspaceId(ctx: RequestContext): string {
    if (!ctx.workspaceId) {
      throw new BadRequestException('Workspace context is required.');
    }

    return ctx.workspaceId;
  }

  private isRecord(value: unknown): value is LeadFlowJsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}

function mapAgentDetailSummary(
  agent: LeadFlowAgentEntity,
  bindings: LeadFlowAgentChannelBindingEntity[],
) {
  // The list endpoint returns the richer detail shape so cards can render
  // config-derived fields without an extra round-trip.
  return mapAgentDetail(agent, bindings);
}

/**
 * Campos voláteis ou derivados: comparar qualquer um deles diria que toda
 * configuração mudou. `generatedAt` é o carimbo da chamada, `readiness` é
 * consequência calculada do resto do contrato e `publishedVersionId` é a
 * autorreferência da publicação anterior — nenhum deles é configuração.
 */
const SNAPSHOT_VOLATILE_KEYS = new Set([
  'generatedAt',
  'readiness',
  'publishedVersionId',
]);

/**
 * Serialização estável da fotografia do agente, para responder "a configuração
 * mudou?".
 *
 * As chaves são ordenadas porque o snapshot vindo do Postgres é `jsonb`, que
 * não preserva a ordem de inserção: sem isso, a versão lida do banco nunca
 * casaria com a recém-construída em memória.
 */
function comparableSnapshot(snapshot: unknown): string {
  return JSON.stringify(stableValue(snapshot, true));
}

function stableValue(value: unknown, isRoot = false): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stableValue(item));
  }
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (isRoot && SNAPSHOT_VOLATILE_KEYS.has(key)) continue;
      result[key] = stableValue(source[key]);
    }
    return result;
  }
  return value;
}

/** The parts of the channel policy that decide who takes a conversation. */
function routingRules(agent: LeadFlowAgentEntity): string {
  return comparableSnapshot({
    activation: agent.channelPolicy?.activationPolicy ?? null,
    channels: agent.channelPolicy?.channelActivationPolicies ?? null,
    comments: agent.channelPolicy?.commentActivationPolicy ?? null,
  });
}

function telemetryErrorCode(error: unknown) {
  const message = error instanceof Error ? error.message : 'unknown_error';
  return /^[a-z0-9_.: -]{1,120}$/i.test(message)
    ? message
    : 'telemetry_publish_failed';
}

import {
  readFulfillmentTracking,
  type FulfillmentKind,
} from '../../crm/catalog/fulfillment-status.catalog';
import { CrmService } from '../../crm/crm.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Optional,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { resolveCompanyAwareScope } from '../../../common/context/company-aware-scope';
import { LeadFlowClientSettingsEntity } from '../../leadflow-settings/entities';
import { InboxChannelEntity } from '../../inbox/entities/inbox-channel.entity';
import { AgencyWorkspaceEmailSettingsEntity } from '../../agency/entities/agency-settings.entities';
import {
  PLATFORM_WHATSAPP_NOTIFICATION_CONFIG,
  type PlatformWhatsAppNotificationConfigProvider,
} from '../../notifications/platform-whatsapp/platform-whatsapp-notification.config';
import {
  LEADFLOW_HOT_LEAD_TEMPLATE_KEY,
  LEADFLOW_LEAD_DISTRIBUTED_TEMPLATE_KEY,
  LEADFLOW_OPPORTUNITY_SUMMARY_TEMPLATE_KEY,
  resolvePlatformWhatsAppTemplate,
} from '../../notifications/platform-whatsapp/platform-whatsapp-notification.catalog';
import { LeadFlowSettingsContextType } from '../../leadflow-settings/enums/leadflow-settings-context-type.enum';
import { PlatformPermissionService } from '../../permissions';
import type { PermissionContext } from '../../permissions';
import { appointmentMessageCopy } from '../catalog/appointment-message-copy.catalog';
import {
  FOLLOWUP_IDLE_LEAD_RECIPE_KEY,
  FULFILLMENT_RECIPE_KEYS,
  GOVERNED_STAGE_ADVANCE_RECIPE_KEY,
  isFulfillmentRecipe,
  NOTIFICATION_CHANNEL_RECIPE_KEYS,
  type LeadFlowAutomationRecipeCatalogItem,
} from '../catalog/automation-recipes.catalog';
import {
  enabledFollowupSteps,
  isInConversationStep,
} from '../catalog/followup-plan.catalog';
import { CrmStageTransitionPolicyService } from '../../crm/services/crm-stage-transition-policy.service';
import {
  DryRunAutomationDto,
  LeadFlowAutomationDetailResponse,
  LeadFlowAutomationCatalogResponse,
  LeadFlowAutomationListResponse,
  LeadFlowAutomationRecipeListResponse,
  buildAutomationCatalogItems,
  paginateAutomationCatalog,
  LeadFlowAutomationRunDetailResponse,
  LeadFlowAutomationRunListResponse,
  mapAutomationDetail,
  mapAutomationRecipe,
  mapAutomationSummary,
  mapRun,
  mapRunDetail,
  PatchAutomationDto,
  PublishAutomationDto,
  ProvisionAutomationDto,
} from '../dto';
import type {
  LeadFlowAutomationDryRunResponse,
  LeadFlowAutomationLogsResponse,
  LeadFlowAutomationRuntimeConfigResponse,
  LeadFlowAutomationsRuntimeConfigResponse,
} from '../dto/leadflow-automation-runtime-config-response.dto';
import type { LeadFlowNotificationChannelCapabilities } from '../dto/leadflow-automation-response.dto';
import {
  isInheritableConfigField,
  type LeadFlowAutomationConfigAudience,
  type LeadFlowAutomationConfigSection,
} from '../catalog/automation-config-schemas.catalog';
import { isRuntimeAvailable } from '../catalog/automation-dependencies.registry';
import {
  LeadFlowAutomationEntity,
  LeadFlowAutomationVersionEntity,
} from '../entities';
import { LeadFlowAutomationReadinessState } from '../enums/leadflow-automation-readiness-state.enum';
import {
  LeadFlowAutomationRunMode,
  LeadFlowAutomationRunStatus,
} from '../enums/leadflow-automation-run.enums';
import { LeadFlowAutomationStatus } from '../enums/leadflow-automation-status.enum';
import { LeadFlowAutomationVersionStatus } from '../enums/leadflow-automation-version-status.enum';
import { unavailableExecutors } from '../executors';
import { LEADFLOW_AUTOMATIONS_PERMISSIONS } from '../leadflow-automations.permissions';
import type {
  LeadFlowAutomationReadiness,
  LeadFlowAutomationGlobalDefaultsSnapshot,
  LeadFlowJsonObject,
} from '../types/leadflow-automation.types';
import {
  LeadFlowAutomationConfigSchemaService,
  type LeadFlowAutomationConfigError,
} from './leadflow-automation-config-schema.service';
import { LeadFlowAutomationContextService } from './leadflow-automation-context.service';
import { LeadFlowAutomationEvaluationService } from './leadflow-automation-evaluation.service';
import {
  LeadFlowAutomationLifecycleService,
  type LeadFlowAutomationLifecycle,
} from './leadflow-automation-lifecycle.service';
import { LeadFlowAutomationRecipeService } from './leadflow-automation-recipe.service';
import { LeadFlowAutomationRunService } from './leadflow-automation-run.service';
import { LeadFlowAutomationRuntimeConfigService } from './leadflow-automation-runtime-config.service';
import { LeadFlowAutomationGlobalConfigService } from './leadflow-automation-global-config.service';

const AGENCY_CONNECTION = 'agency';

/** Actions that reach out to the lead and therefore need a channel to be ready. */
const OUTBOUND_ACTIONS = new Set(['send_message', 'schedule_followup']);

/** Each alerting recipe carries its own approved WhatsApp template. */
const WHATSAPP_TEMPLATE_BY_RECIPE: Record<string, string> = {
  hot_lead_notification: LEADFLOW_HOT_LEAD_TEMPLATE_KEY,
  lead_distribution: LEADFLOW_LEAD_DISTRIBUTED_TEMPLATE_KEY,
  daily_opportunity_summary: LEADFLOW_OPPORTUNITY_SUMMARY_TEMPLATE_KEY,
};

/** How the operator hears about a template Meta has not approved yet. */
const WHATSAPP_TEMPLATE_LABELS: Record<string, string> = {
  [LEADFLOW_HOT_LEAD_TEMPLATE_KEY]: 'Template de lead quente',
  [LEADFLOW_LEAD_DISTRIBUTED_TEMPLATE_KEY]: 'Template de lead atribuído',
  [LEADFLOW_OPPORTUNITY_SUMMARY_TEMPLATE_KEY]:
    'Template de resumo de oportunidades',
};

/**
 * Keeps a stale review from silently creating a newer immutable snapshot.
 * Exported for the narrow contract test; the service remains the only caller
 * that reads the current version from persistence.
 */
export function assertExpectedPublicationVersion(
  expectedVersion: number | undefined,
  currentVersion: number,
): void {
  if (expectedVersion === undefined || expectedVersion === currentVersion) {
    return;
  }

  throw new ConflictException({
    code: 'AUTOMATION_PUBLICATION_VERSION_CONFLICT',
    message:
      'Uma versão mais recente foi publicada. Recarregue a revisão antes de publicar novamente.',
    expectedVersion,
    currentVersion,
  });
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
export class LeadFlowAutomationService {
  constructor(
    @InjectRepository(LeadFlowAutomationEntity, AGENCY_CONNECTION)
    private readonly automationsRepository: Repository<LeadFlowAutomationEntity>,
    @InjectRepository(LeadFlowAutomationVersionEntity, AGENCY_CONNECTION)
    private readonly versionsRepository: Repository<LeadFlowAutomationVersionEntity>,
    @InjectRepository(LeadFlowClientSettingsEntity, AGENCY_CONNECTION)
    private readonly settingsRepository: Repository<LeadFlowClientSettingsEntity>,
    @InjectRepository(InboxChannelEntity, AGENCY_CONNECTION)
    private readonly inboxChannelsRepository: Repository<InboxChannelEntity>,
    @InjectRepository(AgencyWorkspaceEmailSettingsEntity, AGENCY_CONNECTION)
    private readonly workspaceEmailSettingsRepository: Repository<AgencyWorkspaceEmailSettingsEntity>,
    private readonly recipeService: LeadFlowAutomationRecipeService,
    private readonly runtimeConfigService: LeadFlowAutomationRuntimeConfigService,
    private readonly globalConfigService: LeadFlowAutomationGlobalConfigService,
    private readonly configSchemaService: LeadFlowAutomationConfigSchemaService,
    private readonly lifecycleService: LeadFlowAutomationLifecycleService,
    private readonly evaluationService: LeadFlowAutomationEvaluationService,
    private readonly contextService: LeadFlowAutomationContextService,
    private readonly runService: LeadFlowAutomationRunService,
    private readonly permissionService: PlatformPermissionService,
    private readonly transitionPolicies: CrmStageTransitionPolicyService,
    private readonly configService: ConfigService,
    @Inject(PLATFORM_WHATSAPP_NOTIFICATION_CONFIG)
    private readonly platformWhatsAppConfig: PlatformWhatsAppNotificationConfigProvider,
    @Optional() private readonly crmService?: CrmService,
  ) {}

  async list(ctx: RequestContext): Promise<LeadFlowAutomationListResponse> {
    const active = await this.resolveActiveContext(ctx);
    const automations = await this.automationsRepository.find({
      where: this.scopeWhere(ctx, active),
      order: { createdAt: 'ASC' },
    });
    // Every instance in this response shares the same settings context. Resolve
    // the global snapshot once so inherited required fields are evaluated
    // consistently without turning the list into one query per automation.
    const globalDefaults = automations.length
      ? await this.globalConfigService.getCurrent(active.settings)
      : undefined;

    return {
      businessModeKey: active.businessModeKey,
      isCustomBusinessMode: active.isCustomBusinessMode,
      runtimeAvailable: isRuntimeAvailable(),
      items: await Promise.all(
        automations.map(async (automation) => ({
          ...mapAutomationSummary(automation),
          lifecycle: await this.lifecycleWithChannelAvailability(
            automation,
            active,
            globalDefaults,
          ),
        })),
      ),
    };
  }

  async getGlobalDefaults(
    ctx: RequestContext,
  ): Promise<LeadFlowAutomationGlobalDefaultsSnapshot> {
    const active = await this.resolveActiveContext(ctx);
    return this.globalConfigService.getCurrent(active.settings);
  }

  async updateGlobalDefaults(
    ctx: RequestContext,
    input: { config: unknown; expectedVersion?: number },
  ): Promise<LeadFlowAutomationGlobalDefaultsSnapshot> {
    const active = await this.resolveActiveContext(ctx);
    return this.globalConfigService.createVersion(
      active.settings,
      input.config,
      input.expectedVersion,
      ctx.userId,
    );
  }

  async listRecipes(
    ctx: RequestContext,
  ): Promise<LeadFlowAutomationRecipeListResponse> {
    const active = await this.resolveActiveContext(ctx);
    const canDeveloper = await this.can(
      ctx,
      LEADFLOW_AUTOMATIONS_PERMISSIONS.developerManage,
    );

    const recipes = this.recipeService
      .listRecipes()
      // Developer-only recipes are hidden from users without the developer
      // permission — governance parity with the detail Developer Mode.
      .filter((recipe) => !recipe.isDeveloperOnly || canDeveloper);

    return {
      businessModeKey: active.businessModeKey,
      isCustomBusinessMode: active.isCustomBusinessMode,
      runtimeAvailable: isRuntimeAvailable(),
      items: recipes.map((recipe) =>
        mapAutomationRecipe(recipe, active.businessModeKey),
      ),
    };
  }

  /**
   * Catalog projection used by the Business Mode discovery surface. It makes a
   * single scoped instance read for the requested recipe page, then keeps the
   * recipe contract and each instance's effective lifecycle side by side.
   */
  async listCatalog(
    ctx: RequestContext,
    pagination: { page?: number; pageSize?: number } = {},
  ): Promise<LeadFlowAutomationCatalogResponse> {
    const active = await this.resolveActiveContext(ctx);
    const canDeveloper = await this.can(
      ctx,
      LEADFLOW_AUTOMATIONS_PERMISSIONS.developerManage,
    );
    const recipes = this.recipeService
      .listRecipes()
      .filter((recipe) => !recipe.isDeveloperOnly || canDeveloper);
    const page = paginateAutomationCatalog(recipes, pagination);
    const pageRecipes = page.items;
    const recipeKeys = pageRecipes.map((recipe) => recipe.key);
    const automations = recipeKeys.length
      ? await this.automationsRepository.find({
          where: { ...this.scopeWhere(ctx, active), recipeKey: In(recipeKeys) },
          order: { createdAt: 'ASC' },
        })
      : [];
    const globalDefaults = automations.length
      ? await this.globalConfigService.getCurrent(active.settings)
      : undefined;
    const instances = await Promise.all(
      automations.map(async (automation) => ({
        ...mapAutomationSummary(automation),
        lifecycle: await this.lifecycleWithChannelAvailability(
          automation,
          active,
          globalDefaults,
        ),
      })),
    );

    return {
      businessModeKey: active.businessModeKey,
      isCustomBusinessMode: active.isCustomBusinessMode,
      runtimeAvailable: isRuntimeAvailable(),
      page: page.page,
      pageSize: page.pageSize,
      total: page.total,
      items: buildAutomationCatalogItems(
        pageRecipes,
        instances,
        active.businessModeKey,
      ),
    };
  }

  async provision(
    ctx: RequestContext,
    dto: ProvisionAutomationDto,
  ): Promise<LeadFlowAutomationDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const recipe = this.recipeService.getRecipe(dto.recipeKey);
    if (!recipe) {
      throw new BadRequestException('Receita de automação desconhecida.');
    }

    if (recipe.deprecated) {
      throw new BadRequestException(
        'Esta receita foi descontinuada e não pode mais ser provisionada.',
      );
    }

    if (recipe.isDeveloperOnly) {
      await this.assertDeveloper(ctx);
    }

    const automation = this.automationsRepository.create({
      tenantId: ctx.tenantId,
      workspaceId,
      settingsId: active.settings.id,
      contextType: active.contextType,
      agencyClientId: active.agencyClientId,
      companyContextId: active.companyContextId,
      businessModeKey: active.businessModeKey,
      status: LeadFlowAutomationStatus.Draft,
      createdById: ctx.userId ?? null,
      updatedById: ctx.userId ?? null,
    });

    this.applyRecipe(automation, recipe, dto);
    automation.readiness = await this.computeReadiness(
      automation,
      active,
      recipe,
    );

    const saved = await this.automationsRepository.save(automation);

    if (dto.activate) {
      // Same gate as the explicit activate endpoint — provisioning must not be
      // a side door around dependency checks.
      this.assertActivatable(
        await this.lifecycleWithChannelAvailability(saved, active),
      );
      saved.status = LeadFlowAutomationStatus.Active;
      await this.automationsRepository.save(saved);
    }

    return this.detail(ctx, saved.id);
  }

  /**
   * Keeps the single CRM-managed stage automation aligned with the movement
   * rules configured in CRM Settings. The automation is provisioned, published
   * and activated after the first real rule; removing the last rule pauses it.
   * Its destination stays null on purpose because the executor resolves the
   * eligible next stage from the CRM policies at run time.
   */
  async syncGovernedStageAdvance(
    ctx: RequestContext,
    pipelineId: string,
  ): Promise<{
    enabled: boolean;
    automationId: string | null;
    status: LeadFlowAutomationStatus | null;
  }> {
    const active = await this.resolveActiveContext(ctx);
    const configured =
      await this.transitionPolicies.hasConfiguredAutomationRules(
        ctx,
        pipelineId,
      );
    let automation = await this.automationsRepository.findOne({
      where: {
        ...this.scopeWhere(ctx, active),
        recipeKey: GOVERNED_STAGE_ADVANCE_RECIPE_KEY,
      },
      order: { updatedAt: 'DESC' },
    });

    if (!configured) {
      if (automation && automation.status === LeadFlowAutomationStatus.Active) {
        await this.transition(ctx, automation, LeadFlowAutomationStatus.Paused);
        automation.status = LeadFlowAutomationStatus.Paused;
      }
      return {
        enabled: false,
        automationId: automation?.id ?? null,
        status: automation?.status ?? null,
      };
    }

    if (
      !automation ||
      automation.status === LeadFlowAutomationStatus.Archived
    ) {
      const created = await this.provision(ctx, {
        recipeKey: GOVERNED_STAGE_ADVANCE_RECIPE_KEY,
        name: 'Movimentação automática do CRM',
        description:
          'Move oportunidades automaticamente conforme os requisitos definidos em CRM > Configurações > Movimentos.',
      });
      automation = await this.automationsRepository.findOneOrFail({
        where: { id: created.id },
      });
    }

    if (!automation.publishedVersionId) {
      await this.publish(ctx, automation.id);
      automation = await this.automationsRepository.findOneOrFail({
        where: { id: automation.id },
      });
    }
    if (automation.status !== LeadFlowAutomationStatus.Active) {
      await this.activate(ctx, automation.id);
      automation.status = LeadFlowAutomationStatus.Active;
    }

    return {
      enabled: true,
      automationId: automation.id,
      status: automation.status,
    };
  }

  /**
   * Keeps the two notice automations aligned with CRM > Configurações >
   * Acompanhamento, like the stage advance above: a kind tracked by any pipeline
   * of this context is published and active, otherwise it is paused.
   */
  async syncFulfillmentTracking(ctx: RequestContext): Promise<{
    items: Array<{
      kind: FulfillmentKind;
      enabled: boolean;
      automationId: string | null;
      status: LeadFlowAutomationStatus | null;
    }>;
  }> {
    const active = await this.resolveActiveContext(ctx);
    const pipelines = await this.crmService!.listPipelines(ctx);
    const tracked = new Set(
      pipelines.map(
        (pipeline) => readFulfillmentTracking(pipeline.settings)?.kind,
      ),
    );
    const items: Awaited<
      ReturnType<LeadFlowAutomationService['syncFulfillmentTracking']>
    >['items'] = [];

    for (const kind of ['order', 'reservation'] as const) {
      const recipeKey = FULFILLMENT_RECIPE_KEYS[kind];
      const instances = await this.automationsRepository.find({
        where: { ...this.scopeWhere(ctx, active), recipeKey },
        order: { updatedAt: 'DESC' },
      });
      let automation: LeadFlowAutomationEntity | null = instances[0] ?? null;

      // One instance per kind may run: a second one would send the same notice.
      for (const other of instances.slice(tracked.has(kind) ? 1 : 0)) {
        if (other.status === LeadFlowAutomationStatus.Active) {
          await this.transition(ctx, other, LeadFlowAutomationStatus.Paused);
          other.status = LeadFlowAutomationStatus.Paused;
        }
      }

      if (tracked.has(kind)) {
        if (
          !automation ||
          automation.status === LeadFlowAutomationStatus.Archived
        ) {
          const created = await this.provision(ctx, { recipeKey });
          automation = await this.automationsRepository.findOneOrFail({
            where: { id: created.id },
          });
        }
        if (!automation.publishedVersionId) {
          await this.publish(ctx, automation.id);
          automation = await this.automationsRepository.findOneOrFail({
            where: { id: automation.id },
          });
        }
        if (automation.status !== LeadFlowAutomationStatus.Active) {
          await this.activate(ctx, automation.id);
          automation.status = LeadFlowAutomationStatus.Active;
        }
      }

      items.push({
        kind,
        enabled: tracked.has(kind),
        automationId: automation?.id ?? null,
        status: automation?.status ?? null,
      });
    }

    return { items };
  }

  async getById(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAutomationDetailResponse> {
    return this.detail(ctx, id);
  }

  async patch(
    ctx: RequestContext,
    id: string,
    dto: PatchAutomationDto,
  ): Promise<LeadFlowAutomationDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const automation = await this.findScopedAutomation(ctx, active, id);

    const touchesDeveloper =
      dto.developerConfig !== undefined || dto.webhookConfig !== undefined;
    if (touchesDeveloper) {
      await this.assertDeveloper(ctx);
    }

    const recipeForValidation = this.recipeService.getRecipe(
      automation.recipeKey,
    );
    if (recipeForValidation) {
      this.assertConfigMatchesSchema(
        recipeForValidation,
        dto,
        audienceOf(active),
      );
    }

    // A governed stage-advance may only be saved with a destination the CRM
    // actually admits for automations. Validated here so an impossible
    // configuration is refused at save, not silently ignored at run time.
    await this.assertGovernedStageAdvanceConfig(ctx, automation, dto);

    if (dto.name !== undefined) automation.name = dto.name;
    if (dto.description !== undefined) automation.description = dto.description;
    if (dto.triggerConfig !== undefined) {
      automation.triggerConfig = dto.triggerConfig;
    }
    if (dto.conditionConfig !== undefined) {
      automation.conditionConfig = dto.conditionConfig;
    }
    if (dto.actionConfig !== undefined) {
      automation.actionConfig = dto.actionConfig;
    }
    if (dto.messageConfig !== undefined) {
      automation.messageConfig = dto.messageConfig;
    }
    if (dto.crmPolicy !== undefined) automation.crmPolicy = dto.crmPolicy;
    if (dto.schedulePolicy !== undefined) {
      automation.schedulePolicy = dto.schedulePolicy;
    }
    if (dto.developerConfig !== undefined) {
      automation.developerConfig = dto.developerConfig;
    }
    if (dto.webhookConfig !== undefined) {
      // Merge so an update that omits `secret` keeps the stored one instead of
      // wiping it (the secret is never echoed back to the client).
      automation.webhookConfig = {
        ...automation.webhookConfig,
        ...dto.webhookConfig,
      };
    }

    automation.updatedById = ctx.userId ?? null;
    const recipe = this.recipeService.getRecipe(automation.recipeKey);
    automation.readiness = await this.computeReadiness(
      automation,
      active,
      recipe,
    );

    await this.automationsRepository.save(automation);
    return this.detail(ctx, automation.id);
  }

  async activate(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAutomationDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const automation = await this.findScopedAutomation(ctx, active, id);

    this.assertActivatable(
      await this.lifecycleWithChannelAvailability(automation, active),
    );

    return this.transition(ctx, automation, LeadFlowAutomationStatus.Active);
  }

  async pause(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAutomationDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const automation = await this.findScopedAutomation(ctx, active, id);
    return this.transition(ctx, automation, LeadFlowAutomationStatus.Paused);
  }

  async publish(
    ctx: RequestContext,
    id: string,
    dto: PublishAutomationDto = {},
  ): Promise<LeadFlowAutomationDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const automation = await this.findScopedAutomation(ctx, active, id);

    const currentVersion = await this.currentVersionNumber(automation.id);
    assertExpectedPublicationVersion(dto.expectedVersion, currentVersion);

    const globalDefaults = await this.globalConfigService.getCurrent(
      active.settings,
    );
    const snapshot = this.runtimeConfigService.buildAutomationContract(
      automation,
      active.settings,
      globalDefaults,
      { currentVersion, nextVersion: currentVersion + 1 },
    );

    const nextVersion = currentVersion + 1;
    let version: LeadFlowAutomationVersionEntity;
    try {
      version = await this.versionsRepository.save(
        this.versionsRepository.create({
          tenantId: automation.tenantId,
          automationId: automation.id,
          version: nextVersion,
          status: LeadFlowAutomationVersionStatus.Published,
          snapshot,
          createdById: ctx.userId ?? null,
        }),
      );
    } catch (error) {
      // The unique automation/version index closes the tiny read→insert race
      // between two tabs that reviewed the same version concurrently.
      if (this.isPublicationVersionConflict(error)) {
        throw new ConflictException({
          code: 'AUTOMATION_PUBLICATION_VERSION_CONFLICT',
          message:
            'Outra publicação foi concluída antes desta. Recarregue a revisão antes de tentar novamente.',
          expectedVersion: currentVersion,
        });
      }
      throw error;
    }

    automation.publishedVersionId = version.id;
    automation.updatedById = ctx.userId ?? null;
    await this.automationsRepository.save(automation);

    return this.detail(ctx, automation.id);
  }

  async getAutomationRuntimeConfig(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAutomationRuntimeConfigResponse> {
    const active = await this.resolveActiveContext(ctx);
    const automation = await this.findScopedAutomation(ctx, active, id);

    const globalDefaults = await this.globalConfigService.getCurrent(
      active.settings,
    );
    return this.runtimeConfigService.buildAutomationContract(
      automation,
      active.settings,
      globalDefaults,
      await this.publicationPreview(automation.id),
    );
  }

  async getContextRuntimeConfig(
    ctx: RequestContext,
  ): Promise<LeadFlowAutomationsRuntimeConfigResponse> {
    const active = await this.resolveActiveContext(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const automations = await this.automationsRepository.find({
      where: {
        ...this.scopeWhere(ctx, active),
        status: LeadFlowAutomationStatus.Active,
      },
      order: { createdAt: 'ASC' },
    });

    const globalDefaults = await this.globalConfigService.getCurrent(
      active.settings,
    );
    const contracts = await Promise.all(
      automations.map(async (automation) =>
        this.runtimeConfigService.buildAutomationContract(
          automation,
          active.settings,
          globalDefaults,
          await this.publicationPreview(automation.id),
        ),
      ),
    );

    return this.runtimeConfigService.buildContextContract(
      ctx.tenantId,
      workspaceId,
      active.settings,
      active.businessModeKey,
      contracts,
      globalDefaults,
    );
  }

  /** Log view derived from persisted runs. */
  async getLogs(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAutomationLogsResponse> {
    const active = await this.resolveActiveContext(ctx);
    const automation = await this.findScopedAutomation(ctx, active, id);
    const runs = await this.runService.listRuns(ctx, automation.id);

    return {
      automationId: automation.id,
      placeholder: false,
      note:
        runs.length === 0
          ? 'Nenhum registro ainda. Execute uma simulação para ver como esta automação decidiria.'
          : 'Registros derivados das execuções e simulações desta automação.',
      items: runs.map((run) => ({
        id: run.id,
        automationId: run.automationId,
        level:
          run.status === LeadFlowAutomationRunStatus.Failed
            ? ('error' as const)
            : run.status === LeadFlowAutomationRunStatus.Skipped
              ? ('warn' as const)
              : ('info' as const),
        event: `${run.mode}.${run.status}`,
        message:
          run.errorMessage ??
          run.skipReason ??
          (run.mode === LeadFlowAutomationRunMode.DryRun
            ? 'Simulação concluída.'
            : run.mode === LeadFlowAutomationRunMode.Shadow
              ? 'Gatilho real avaliado sem executar efeitos.'
              : 'Execução concluída.'),
        createdAt: run.createdAt.toISOString(),
      })),
    };
  }

  async listRuns(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAutomationRunListResponse> {
    const active = await this.resolveActiveContext(ctx);
    const automation = await this.findScopedAutomation(ctx, active, id);
    const runs = await this.runService.listRuns(ctx, automation.id);

    return {
      automationId: automation.id,
      liveRunCount: runs.filter(
        (run) => run.mode === LeadFlowAutomationRunMode.Live,
      ).length,
      dryRunCount: runs.filter(
        (run) => run.mode === LeadFlowAutomationRunMode.DryRun,
      ).length,
      shadowRunCount: runs.filter(
        (run) => run.mode === LeadFlowAutomationRunMode.Shadow,
      ).length,
      items: runs.map(mapRun),
    };
  }

  async getRun(
    ctx: RequestContext,
    id: string,
    runId: string,
  ): Promise<LeadFlowAutomationRunDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const automation = await this.findScopedAutomation(ctx, active, id);
    const { run, attempts } = await this.runService.getRun(
      ctx,
      automation.id,
      runId,
    );

    return mapRunDetail(run, attempts);
  }

  /**
   * Evaluates the stored configuration against a simulated situation and
   * persists the result as a run with `mode = dry_run`.
   *
   * This is a real evaluation, not a preview: the same condition logic a future
   * engine will use decides the outcome. It requests no effects — no message,
   * webhook, LLM call or cross-domain write — so it is safe to run against a
   * live configuration at any time.
   */
  async dryRun(
    ctx: RequestContext,
    id: string,
    dto: DryRunAutomationDto = {},
  ): Promise<LeadFlowAutomationDryRunResponse> {
    const active = await this.resolveActiveContext(ctx);
    const automation = await this.findScopedAutomation(ctx, active, id);
    const recipe = this.recipeService.getRecipe(automation.recipeKey);

    const lifecycle = await this.lifecycleFor(automation, active);
    const blockedByDependency = lifecycle.unmetDependencies.length > 0;

    // A simulation is explicitly hypothetical, so an operator may assert
    // signals the platform cannot observe — but only by stating them. Anything
    // left blank stays unresolved instead of acquiring a plausible value.
    const resolution = this.contextService.resolveForSimulation(
      automation,
      dto,
    );
    const evaluation = this.evaluationService.evaluate(
      automation,
      recipe,
      resolution.context,
      resolution.gaps,
    );

    const { run } = await this.runService.recordDryRun(
      ctx,
      automation,
      recipe,
      evaluation,
      { blockedByDependency, contextSnapshot: resolution.snapshot },
    );

    return {
      automationId: automation.id,
      runId: run.id,
      wouldAct: evaluation.wouldAct,
      status: evaluation.status,
      skipReason: evaluation.skipReason,
      blockedByDependency,
      note: blockedByDependency
        ? 'Simulação sem efeitos colaterais. Mesmo que as condições passem, esta automação ainda não pode ser executada pela plataforma.'
        : 'Simulação sem efeitos colaterais. Nenhuma mensagem, webhook ou IA é executada.',
      simulatedTrigger:
        (automation.triggerConfig?.type as string) ??
        recipe?.trigger ??
        'unknown',
      plannedActions: evaluation.plannedActions,
      checks: evaluation.checks,
      context: evaluation.context as unknown as Record<string, unknown>,
      readiness: automation.readiness ?? {},
      generatedAt: new Date().toISOString(),
    };
  }

  private async transition(
    ctx: RequestContext,
    automation: LeadFlowAutomationEntity,
    status: LeadFlowAutomationStatus,
  ): Promise<LeadFlowAutomationDetailResponse> {
    // Confirmation retries and double-clicks must not create a second state
    // transition or rewrite its timestamp.
    if (automation.status === status) {
      return this.detail(ctx, automation.id);
    }

    automation.status = status;
    automation.updatedById = ctx.userId ?? null;
    await this.automationsRepository.save(automation);

    return this.detail(ctx, automation.id);
  }

  private applyRecipe(
    automation: LeadFlowAutomationEntity,
    recipe: LeadFlowAutomationRecipeCatalogItem,
    dto: ProvisionAutomationDto,
  ): void {
    automation.recipeKey = recipe.key;
    automation.name = dto.name ?? recipe.name;
    automation.description = dto.description ?? recipe.description;
    automation.category = recipe.category;
    automation.triggerConfig = clearInheritedConfigFields(
      'trigger',
      recipe.defaultTriggerConfig,
    );
    automation.conditionConfig = clearInheritedConfigFields(
      'conditions',
      recipe.defaultConditionConfig,
    );
    automation.actionConfig = clearInheritedConfigFields(
      'actions',
      recipe.defaultActionConfig,
    );
    // An order notice answers a purchase: `false` is its contract, not a blank
    // for the workspace's business hours to fill.
    if (isFulfillmentRecipe(recipe.key)) {
      automation.conditionConfig.businessHoursOnly = false;
    }
    // The niche writes the first draft. It is a default and nothing more: the
    // text lands on the instance and the operator owns it from there, so
    // changing the copy catalog never rewrites an automation already in use.
    const nicheCopy = appointmentMessageCopy(
      recipe.key,
      automation.businessModeKey,
    );
    automation.messageConfig = clearInheritedConfigFields(
      'message',
      nicheCopy
        ? { ...recipe.defaultMessageConfig, baseMessage: nicheCopy }
        : recipe.defaultMessageConfig,
    );
    automation.crmPolicy = { ...recipe.defaultCrmPolicy };
    automation.schedulePolicy = clearInheritedConfigFields(
      'schedulePolicy',
      recipe.defaultSchedulePolicy,
    );
    automation.developerConfig = { enabled: false, dryRunEnabled: false };
    automation.webhookConfig = recipe.isDeveloperOnly
      ? {
          enabled: false,
          direction: 'outgoing',
          method: 'POST',
          events: [],
          payloadFields: {},
          expectJsonResponse: false,
          retryPolicy: { maxRetries: 3, backoffSeconds: 30 },
        }
      : {};
    automation.templateVersion = recipe.templateVersion;
    automation.metadata = {
      tier: recipe.tier,
      source: 'recipe',
      recipeKey: recipe.key,
      templateVersion: recipe.templateVersion,
      safetyRules: [...recipe.safetyRules],
    };
  }

  /**
   * Rejects a configuration patch that does not match the recipe schema.
   * Closed by default: unknown keys and edits to structural fields are refused
   * rather than silently persisted into jsonb.
   */
  private assertConfigMatchesSchema(
    recipe: LeadFlowAutomationRecipeCatalogItem,
    dto: PatchAutomationDto,
    audience: LeadFlowAutomationConfigAudience,
  ): void {
    const sections: Array<
      [LeadFlowAutomationConfigSection, unknown, Record<string, unknown>]
    > = [
      ['trigger', dto.triggerConfig, recipe.defaultTriggerConfig],
      ['conditions', dto.conditionConfig, recipe.defaultConditionConfig],
      ['actions', dto.actionConfig, recipe.defaultActionConfig],
      ['message', dto.messageConfig, recipe.defaultMessageConfig],
      ['crmPolicy', dto.crmPolicy, recipe.defaultCrmPolicy],
      ['schedulePolicy', dto.schedulePolicy, recipe.defaultSchedulePolicy],
    ];

    const errors: LeadFlowAutomationConfigError[] = [];
    for (const [section, value, defaults] of sections) {
      if (value === undefined) continue;
      errors.push(
        ...this.configSchemaService.validateSection(
          recipe,
          section,
          value,
          defaults,
          audience,
        ).errors,
      );
    }

    if (errors.length > 0) {
      throw new BadRequestException({
        code: 'AUTOMATION_CONFIG_INVALID',
        message: 'A configuração enviada não é válida para esta automação.',
        errors,
      });
    }
  }

  /**
   * Fail-closed validation for the governed stage-advance recipe.
   *
   * When the patch sets both a destination stage and a reason on this recipe,
   * the pair must correspond to a published transition policy that admits the
   * automation actor. A partial configuration (one of the two) is left to the
   * ordinary "requires configuration" lifecycle rather than blocked here.
   */
  private async assertGovernedStageAdvanceConfig(
    ctx: RequestContext,
    automation: LeadFlowAutomationEntity,
    dto: PatchAutomationDto,
  ): Promise<void> {
    if (
      automation.recipeKey !== GOVERNED_STAGE_ADVANCE_RECIPE_KEY ||
      dto.crmPolicy === undefined
    ) {
      return;
    }
    const policy = dto.crmPolicy;
    const toStageId =
      typeof policy.moveStageOnComplete === 'string'
        ? policy.moveStageOnComplete
        : null;
    const reasonCode =
      typeof policy.moveStageReasonCode === 'string'
        ? policy.moveStageReasonCode
        : null;
    // Both empty is a legitimate "not configured yet"; both present is what we
    // validate. One present is caught by the required-field lifecycle.
    if (!toStageId || !reasonCode) return;

    await this.transitionPolicies.assertAutomationDestination(ctx, {
      toStageId,
      reasonCode,
    });
  }

  /** Derives the effective lifecycle state of an automation instance. */
  private async lifecycleFor(
    automation: LeadFlowAutomationEntity,
    active: ActiveContext,
    globalDefaults?: LeadFlowAutomationGlobalDefaultsSnapshot,
  ): Promise<LeadFlowAutomationLifecycle> {
    const recipe = this.recipeService.getRecipe(automation.recipeKey);

    return this.lifecycleService.evaluate({
      status: automation.status,
      recipe,
      compatibleWithBusinessMode: recipe
        ? this.recipeService.isCompatible(recipe, active.businessModeKey)
        : false,
      hasPublishedVersion: Boolean(automation.publishedVersionId),
      // The form displays effective values (recipe < global < local). Checking
      // the raw JSON here made an inherited `null` look empty even while the UI
      // showed a valid global value, producing a false incomplete-config alert.
      missingConfiguration: recipe
        ? await this.findMissingEffectiveConfiguration(
            automation,
            active,
            recipe,
            globalDefaults,
          )
        : [],
      unavailableActions: recipe
        ? unavailableExecutors(this.configuredActionKeys(automation, recipe))
        : [],
    });
  }

  private async lifecycleWithChannelAvailability(
    automation: LeadFlowAutomationEntity,
    active: ActiveContext,
    globalDefaults?: LeadFlowAutomationGlobalDefaultsSnapshot,
  ): Promise<LeadFlowAutomationLifecycle> {
    const lifecycle = await this.lifecycleFor(
      automation,
      active,
      globalDefaults,
    );

    // Only the hot-lead alert is blocked by an unavailable channel: there, the
    // notification IS the effect. The distribution still hands the lead over
    // when the notice cannot leave, so an unreachable channel must not stop it.
    if (automation.recipeKey === 'hot_lead_notification') {
      const configured = Array.isArray(
        automation.actionConfig?.notificationChannels,
      )
        ? automation.actionConfig.notificationChannels
        : [];
      const capabilities = await this.notificationChannelCapabilities(
        automation.tenantId,
        automation.workspaceId,
        LEADFLOW_HOT_LEAD_TEMPLATE_KEY,
      );
      const hasAvailableChannel = configured.some((channel) => {
        const capability =
          capabilities[
            channel as keyof LeadFlowNotificationChannelCapabilities
          ];
        return capability?.available === true;
      });

      if (
        !hasAvailableChannel &&
        !lifecycle.missingConfiguration.includes('actions.notificationChannels')
      ) {
        const recipe = this.recipeService.getRecipe(automation.recipeKey);
        return this.lifecycleService.evaluate({
          status: automation.status,
          recipe,
          compatibleWithBusinessMode: recipe
            ? this.recipeService.isCompatible(recipe, active.businessModeKey)
            : false,
          hasPublishedVersion: Boolean(automation.publishedVersionId),
          missingConfiguration: [
            ...lifecycle.missingConfiguration,
            'actions.notificationChannels',
          ],
          unavailableActions: lifecycle.unavailableActions,
        });
      }

      return lifecycle;
    }

    if (
      automation.recipeKey !== FOLLOWUP_IDLE_LEAD_RECIPE_KEY ||
      lifecycle.missingConfiguration.includes('message.followupSteps') ||
      (await this.hasProductiveFollowupChannel(automation))
    ) {
      return lifecycle;
    }

    const recipe = this.recipeService.getRecipe(automation.recipeKey);
    return this.lifecycleService.evaluate({
      status: automation.status,
      recipe,
      compatibleWithBusinessMode: recipe
        ? this.recipeService.isCompatible(recipe, active.businessModeKey)
        : false,
      hasPublishedVersion: Boolean(automation.publishedVersionId),
      missingConfiguration: [
        ...lifecycle.missingConfiguration,
        'message.followupSteps',
      ],
      unavailableActions: lifecycle.unavailableActions,
    });
  }

  private async hasProductiveFollowupChannel(
    automation: LeadFlowAutomationEntity,
  ): Promise<boolean> {
    // An attempt that answers inside the conversation declares no channel: it
    // leaves through the connection the lead already used. Requiring a
    // configured one would block a plan that is complete.
    if (
      automation.recipeKey === 'followup_idle_lead' &&
      enabledFollowupSteps(automation.messageConfig?.followupSteps).some(
        (step) => isInConversationStep(step.stepKey),
      )
    ) {
      return true;
    }

    const steps = Array.isArray(automation.messageConfig?.followupSteps)
      ? automation.messageConfig.followupSteps
      : null;
    const configured = steps
      ? steps.flatMap((step) =>
          Array.isArray(step.channels)
            ? step.channels.filter(
                (channel) =>
                  channel.enabled === true &&
                  typeof channel.connectionRef === 'string',
              )
            : [],
        )
      : [];
    const connectionRefs = configured.map(
      (channel) => channel.connectionRef as string,
    );

    const channels = await this.inboxChannelsRepository.find({
      where: {
        tenantId: automation.tenantId,
        workspaceId: automation.workspaceId,
        status: 'active',
        connectionStatus: 'connected',
        deletedAt: IsNull(),
        ...(connectionRefs.length > 0 ? { id: In(connectionRefs) } : {}),
        ...(steps ? {} : { type: 'whatsapp' }),
      },
    });

    return channels.some((channel) => {
      if (
        channel.type === 'whatsapp' &&
        channel.provider === 'meta' &&
        channel.externalPhoneNumberId &&
        channel.accessTokenEncrypted
      ) {
        return (
          !steps ||
          configured.some(
            (item) =>
              item.channel === 'whatsapp' && item.connectionRef === channel.id,
          )
        );
      }
      return (
        channel.metadata?.followupOutboundAvailable === true &&
        configured.some(
          (item) =>
            followupChannelMatchesInboxType(item.channel, channel.type) &&
            item.connectionRef === channel.id,
        )
      );
    });
  }

  private configuredActionKeys(
    automation: LeadFlowAutomationEntity,
    recipe: LeadFlowAutomationRecipeCatalogItem,
  ): string[] {
    const actions = automation.actionConfig ?? {};
    const crmPolicy = automation.crmPolicy ?? {};
    const keys = [
      typeof actions.primaryAction === 'string'
        ? actions.primaryAction
        : recipe.primaryAction,
    ];
    if (Array.isArray(crmPolicy.addTags) && crmPolicy.addTags.length > 0) {
      keys.push('add_tag');
    }
    if (crmPolicy.appendNote === true) keys.push('append_note');
    if (crmPolicy.updateScore === true) keys.push('update_opportunity_score');
    if (
      typeof crmPolicy.moveStageOnComplete === 'string' &&
      typeof crmPolicy.moveStageReasonCode === 'string'
    ) {
      keys.push('move_opportunity_stage');
    }
    if (
      typeof crmPolicy.transferToPipelineRef === 'string' &&
      typeof crmPolicy.transferToStageRef === 'string' &&
      typeof crmPolicy.transferReasonCode === 'string'
    ) {
      keys.push('transfer_opportunity_pipeline');
    }
    if (
      typeof crmPolicy.copyToPipelineRef === 'string' &&
      typeof crmPolicy.copyToStageRef === 'string' &&
      typeof crmPolicy.copyReasonCode === 'string'
    ) {
      keys.push('copy_opportunity');
    }
    return keys;
  }

  /**
   * The single gate that keeps the on/off switch honest. An automation may only
   * be switched on when the platform can genuinely execute it.
   */
  private assertActivatable(lifecycle: LeadFlowAutomationLifecycle): void {
    if (lifecycle.canActivate) {
      return;
    }

    if (lifecycle.unmetDependencies.length > 0) {
      throw new ConflictException({
        code: 'AUTOMATION_BLOCKED_BY_DEPENDENCY',
        message: lifecycle.blockedReason,
        state: lifecycle.state,
        unmetDependencies: lifecycle.unmetDependencies,
      });
    }

    if (lifecycle.unavailableActions.length > 0) {
      throw new ConflictException({
        code: 'AUTOMATION_EXECUTOR_UNAVAILABLE',
        message: lifecycle.blockedReason,
        state: lifecycle.state,
        unavailableActions: lifecycle.unavailableActions,
      });
    }

    throw new BadRequestException({
      code: 'AUTOMATION_NOT_ACTIVATABLE',
      message:
        lifecycle.blockedReason ??
        'A automação não está pronta para ativar. Ajuste a configuração pendente.',
      state: lifecycle.state,
      missingConfiguration: lifecycle.missingConfiguration,
    });
  }

  private async detail(
    ctx: RequestContext,
    id: string,
  ): Promise<LeadFlowAutomationDetailResponse> {
    const active = await this.resolveActiveContext(ctx);
    const automation = await this.findScopedAutomation(ctx, active, id);

    const recipe = this.recipeService.getRecipe(automation.recipeKey);
    const detail = mapAutomationDetail(automation);
    detail.capabilities = {
      developer: await this.can(
        ctx,
        LEADFLOW_AUTOMATIONS_PERMISSIONS.developerManage,
      ),
    };
    if (NOTIFICATION_CHANNEL_RECIPE_KEYS.includes(automation.recipeKey)) {
      detail.notificationChannelCapabilities =
        await this.notificationChannelCapabilities(
          automation.tenantId,
          automation.workspaceId,
          WHATSAPP_TEMPLATE_BY_RECIPE[automation.recipeKey] ??
            LEADFLOW_HOT_LEAD_TEMPLATE_KEY,
        );
    }
    detail.lifecycle = await this.lifecycleWithChannelAvailability(
      automation,
      active,
    );
    detail.configSchema = recipe
      ? this.configSchemaService.buildSchema(recipe, audienceOf(active))
      : null;
    return detail;
  }

  private async notificationChannelCapabilities(
    tenantId: string,
    workspaceId: string,
    whatsappTemplateKey: string,
  ): Promise<LeadFlowNotificationChannelCapabilities> {
    const pushAvailable =
      Boolean(this.configService.get<string>('WEB_PUSH_VAPID_PUBLIC_KEY')) &&
      Boolean(this.configService.get<string>('WEB_PUSH_VAPID_PRIVATE_KEY'));
    const globalEmailAvailable =
      Boolean(this.configService.get<string>('SMTP_HOST')) &&
      Boolean(this.configService.get<string>('SMTP_USER')) &&
      Boolean(this.configService.get<string>('SMTP_PASS')) &&
      Boolean(this.configService.get<string>('SMTP_FROM_EMAIL'));
    const workspaceEmail = globalEmailAvailable
      ? null
      : await this.workspaceEmailSettingsRepository.findOne({
          where: { tenantId, workspaceId },
          select: {
            id: true,
            smtpHost: true,
            smtpUser: true,
            smtpPasswordEncrypted: true,
            fromEmail: true,
          },
          order: { updatedAt: 'DESC' },
        });
    const emailAvailable =
      globalEmailAvailable ||
      Boolean(
        workspaceEmail?.smtpHost &&
        workspaceEmail.smtpUser &&
        workspaceEmail.smtpPasswordEncrypted &&
        workspaceEmail.fromEmail,
      );
    const platformWhatsApp = this.platformWhatsAppConfig.get();
    const templateApproved = Boolean(
      resolvePlatformWhatsAppTemplate(whatsappTemplateKey),
    );
    const platformWhatsAppAvailable =
      templateApproved && platformWhatsApp.enabled;
    const platformWhatsAppReason = !templateApproved
      ? `${WHATSAPP_TEMPLATE_LABELS[whatsappTemplateKey] ?? 'Template'} ainda não aprovado pela Meta.`
      : !platformWhatsApp.enabled
        ? 'WhatsApp não configurado para notificações da plataforma.'
        : null;

    return {
      in_app: { available: true, reason: null },
      push: {
        available: pushAvailable,
        reason: pushAvailable
          ? null
          : 'Web Push indisponível para este ambiente.',
      },
      platform_whatsapp: {
        available: platformWhatsAppAvailable,
        reason: platformWhatsAppReason,
      },
      email: {
        available: emailAvailable,
        reason: emailAvailable ? null : 'Nenhum provedor de e-mail disponível.',
      },
      sms: {
        available: false,
        reason:
          'Canal ainda não disponível. A integração com SMS será adicionada futuramente.',
      },
    };
  }

  private async findScopedAutomation(
    ctx: RequestContext,
    active: ActiveContext,
    id: string,
  ): Promise<LeadFlowAutomationEntity> {
    const automation = await this.automationsRepository.findOne({
      where: { ...this.scopeWhere(ctx, active), id },
    });

    if (!automation) {
      throw new NotFoundException('Automação não encontrada neste contexto.');
    }

    return automation;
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

    // Branch on the value itself, not on a derived boolean, so the client id
    // narrows to `string` here instead of needing an assertion.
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
        'Configure o LeadFlow Settings deste contexto antes de usar as Automações.',
      );
    }

    return {
      settings,
      contextType: settings.contextType,
      agencyClientId: settings.agencyClientId,
      companyContextId: settings.companyContextId,
      businessModeKey: settings.businessModeKey,
      isCustomBusinessMode: this.recipeService.isCustomBusinessMode(
        settings.businessModeKey,
      ),
    };
  }

  private async computeReadiness(
    automation: LeadFlowAutomationEntity,
    active: ActiveContext,
    recipe: LeadFlowAutomationRecipeCatalogItem | undefined,
  ): Promise<LeadFlowAutomationReadiness> {
    const checkedAt = new Date().toISOString();

    if (!recipe) {
      return {
        score: 40,
        level: 'partial',
        state: LeadFlowAutomationReadinessState.MissingSettings,
        missing: ['recipe'],
        checkedAt,
      };
    }

    if (!this.recipeService.isCompatible(recipe, active.businessModeKey)) {
      return {
        score: 0,
        level: 'not_ready',
        state: LeadFlowAutomationReadinessState.UnsupportedBusinessMode,
        missing: ['business_mode'],
        checkedAt,
      };
    }

    const missing: string[] = [];
    let state = LeadFlowAutomationReadinessState.Ready;

    if (recipe.isDeveloperOnly) {
      // An endpoint with no subscription is not half-configured, it is silent:
      // it would sit "active" forever and never receive anything.
      const events = automation.webhookConfig?.events;
      const webhookReady =
        Boolean(automation.webhookConfig?.url) &&
        automation.webhookConfig?.enabled === true &&
        Array.isArray(events) &&
        events.length > 0;
      if (!webhookReady) {
        missing.push('webhook');
        state = LeadFlowAutomationReadinessState.DeveloperRequired;
      }
    }

    const primaryAction =
      (automation.actionConfig?.primaryAction as string) ??
      recipe.primaryAction;
    if (state === LeadFlowAutomationReadinessState.Ready) {
      if (
        OUTBOUND_ACTIONS.has(primaryAction) &&
        !this.hasChannel(active.settings)
      ) {
        missing.push('channel');
        state = LeadFlowAutomationReadinessState.MissingChannel;
      }
    }

    // Readiness used to check only channel/webhook, so an automation with empty
    // required fields still reported "ready". Required fields now come from the
    // recipe schema, which is the same source the validator enforces.
    const missingFields = await this.findMissingEffectiveConfiguration(
      automation,
      active,
      recipe,
    );
    if (missingFields.length > 0) {
      missing.push(...missingFields);
      if (state === LeadFlowAutomationReadinessState.Ready) {
        state = LeadFlowAutomationReadinessState.MissingSettings;
      }
    }

    const score = Math.max(0, 100 - missing.length * 40);
    const level: LeadFlowAutomationReadiness['level'] =
      missing.length === 0 ? 'ready' : 'partial';

    return { score, level, state, missing, checkedAt };
  }

  /**
   * Required-field validation must use the same effective configuration the
   * runtime contract and the form expose. Keeping this resolution in one helper
   * prevents the persisted readiness score and the live lifecycle from
   * disagreeing about inherited values.
   */
  private async findMissingEffectiveConfiguration(
    automation: LeadFlowAutomationEntity,
    active: ActiveContext,
    recipe: LeadFlowAutomationRecipeCatalogItem,
    globalDefaults?: LeadFlowAutomationGlobalDefaultsSnapshot,
  ): Promise<string[]> {
    const resolvedDefaults =
      globalDefaults ??
      (await this.globalConfigService.getCurrent(active.settings));
    const effective = this.globalConfigService.resolve(resolvedDefaults, {
      template: {
        trigger: recipe.defaultTriggerConfig,
        conditions: recipe.defaultConditionConfig,
        actions: recipe.defaultActionConfig,
        message: recipe.defaultMessageConfig,
        schedulePolicy: recipe.defaultSchedulePolicy,
      },
      override: {
        trigger: automation.triggerConfig ?? {},
        conditions: automation.conditionConfig ?? {},
        actions: automation.actionConfig ?? {},
        message: automation.messageConfig ?? {},
        schedulePolicy: automation.schedulePolicy ?? {},
      },
    });

    return this.configSchemaService.findMissingRequiredFields(
      recipe,
      {
        trigger: effective.trigger,
        conditions: effective.conditions,
        actions: effective.actions,
        message: effective.message,
        crmPolicy: automation.crmPolicy ?? {},
        schedulePolicy: effective.schedulePolicy,
      },
      audienceOf(active),
    );
  }

  private hasChannel(settings: LeadFlowClientSettingsEntity): boolean {
    const integrations = settings.enabledIntegrations ?? {};
    return Object.values(integrations).some(
      (value) =>
        this.isRecord(value) && (value as LeadFlowJsonObject).enabled !== false,
    );
  }

  private async currentVersionNumber(automationId: string): Promise<number> {
    const latest = await this.versionsRepository.findOne({
      where: { automationId },
      order: { version: 'DESC' },
    });

    return latest?.version ?? 0;
  }

  private async publicationPreview(
    automationId: string,
  ): Promise<LeadFlowAutomationRuntimeConfigResponse['publication']> {
    const currentVersion = await this.currentVersionNumber(automationId);
    return { currentVersion, nextVersion: currentVersion + 1 };
  }

  private isPublicationVersionConflict(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: unknown }).code === '23505'
    );
  }

  private async assertDeveloper(ctx: RequestContext): Promise<void> {
    const allowed = await this.can(
      ctx,
      LEADFLOW_AUTOMATIONS_PERMISSIONS.developerManage,
    );
    if (!allowed) {
      throw new ForbiddenException(
        'Requer permissão de developer para configurar webhooks e opções avançadas.',
      );
    }
  }

  private async can(
    ctx: RequestContext,
    permissionKey: string,
  ): Promise<boolean> {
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

/**
 * New instances store `null` only for fields that the matrix marks as
 * inheritable. Legacy instances are never rewritten, so their published and
 * current behavior remains reproducible until an operator chooses a reset.
 */
export function clearInheritedConfigFields<T extends Record<string, unknown>>(
  section: LeadFlowAutomationConfigSection,
  values: T,
): T {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      isInheritableConfigField(section, key) ? null : value,
    ]),
  ) as T;
}

/**
 * Which audience the active context speaks for.
 *
 * Derived from the context the automation itself belongs to, never from a
 * header: an agency member who switched into a client context is asking as that
 * client, and the fields addressed to the agency are not part of that
 * conversation.
 */
function audienceOf(active: ActiveContext): LeadFlowAutomationConfigAudience {
  return active.contextType === LeadFlowSettingsContextType.Agency
    ? 'agency'
    : 'client';
}

function followupChannelMatchesInboxType(
  followupChannel: string,
  inboxType: InboxChannelEntity['type'],
): boolean {
  if (followupChannel === 'instagram_direct') return inboxType === 'instagram';
  return followupChannel === inboxType;
}

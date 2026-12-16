import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  EntityManager,
  FindOptionsWhere,
  ILike,
  In,
  MoreThanOrEqual,
  IsNull,
  Repository,
} from 'typeorm';
import { RequestContext } from '../../common/context/request-context.interface';
import { resolveCompanyAwareScope } from '../../common/context/company-aware-scope';
import { ContactEntity } from '../contacts/entities/contact.entity';
import { assertLeadFlowContactCompany } from '../contacts/leadflow-contact-company-scope';
import { purgeBlockedContactOpportunity } from './services/crm-opportunity-purge';
import { CreateCrmOpportunityDto } from './dto/create-crm-opportunity.dto';
import { CreateCrmPipelineDto } from './dto/create-crm-pipeline.dto';
import { CreateCrmStageDto } from './dto/create-crm-stage.dto';
import { AssignCrmOpportunityTagDto } from './dto/assign-crm-opportunity-tag.dto';
import { CreateCrmOpportunityEventDto } from './dto/create-crm-opportunity-event.dto';
import { CreateCrmTagDto } from './dto/create-crm-tag.dto';
import { PatchCrmOpportunityCardColorDto } from './dto/patch-crm-opportunity-card-color.dto';
import { PatchCrmOpportunityAutonomyModeDto } from './dto/patch-crm-opportunity-autonomy-mode.dto';
import { PatchCrmOpportunityFollowDto } from './dto/patch-crm-opportunity-follow.dto';
import {
  writeOpportunityFollowUp,
  type CrmOpportunityFollowMode,
} from './services/crm-opportunity-follow-up';
import { PatchCrmOpportunityVisibilityDto } from './dto/patch-crm-opportunity-visibility.dto';
import { PatchCrmStageFoldDto } from './dto/patch-crm-stage-fold.dto';
import { PatchCrmTagDto } from './dto/patch-crm-tag.dto';
import { ReorderCrmOpportunitiesDto } from './dto/reorder-crm-opportunities.dto';
import { ReorderCrmStagesDto } from './dto/reorder-crm-stages.dto';
import { PatchCrmOpportunityDto } from './dto/patch-crm-opportunity.dto';
import { PatchCrmOpportunityStageDto } from './dto/patch-crm-opportunity-stage.dto';
import { PatchCrmOpportunityStatusDto } from './dto/patch-crm-opportunity-status.dto';
import { PatchCrmPipelineDto } from './dto/patch-crm-pipeline.dto';
import { PatchCrmStageDto } from './dto/patch-crm-stage.dto';
import { TransferCrmOpportunityDto } from './dto/transfer-crm-opportunity.dto';
import { CopyCrmOpportunityDto } from './dto/copy-crm-opportunity.dto';
import { ReconvertCrmOpportunityDto } from './dto/reconvert-crm-opportunity.dto';
import {
  keepFulfillment,
  normalizeFulfillmentTracking,
} from './catalog/fulfillment-status.catalog';
import { PatchCrmOpportunityFulfillmentDto } from './dto/patch-crm-opportunity-fulfillment.dto';
import { CrmOpportunityEntity } from './entities/crm-opportunity.entity';
import { CrmPipelineEntity } from './entities/crm-pipeline.entity';
import {
  CRM_UNIQUE_STAGE_ROLES,
  CrmStageEntity,
  type CrmStageRole,
} from './entities/crm-stage.entity';
import { CrmOpportunityEventEntity } from './entities/crm-opportunity-event.entity';
import { CrmOpportunityTagEntity } from './entities/crm-opportunity-tag.entity';
import { CrmTagEntity } from './entities/crm-tag.entity';
import { SalesNotificationPublisher } from './sales-notification.publisher';
import {
  CrmCommandOptions,
  CrmOpportunityCommandService,
} from './services/crm-opportunity-command.service';
import {
  automaticLossSource,
  RECENT_AUTOMATIC_LOSS_MS,
} from './services/crm-automatic-loss';
import { CrmStageTransitionPolicyService } from './services/crm-stage-transition-policy.service';

export type CrmOpportunityFilters = {
  pipelineId?: string;
  stageId?: string;
  status?: string;
  priority?: string;
  source?: string;
  businessMode?: string;
  assignedUserId?: string;
  contactId?: string;
  inboxConversationId?: string;
  search?: string;
  recentAutomaticLoss?: boolean;
};

@Injectable()
export class CrmService {
  constructor(
    @InjectRepository(CrmPipelineEntity, 'agency')
    private readonly pipelinesRepository: Repository<CrmPipelineEntity>,

    @InjectRepository(CrmStageEntity, 'agency')
    private readonly stagesRepository: Repository<CrmStageEntity>,

    @InjectRepository(CrmOpportunityEntity, 'agency')
    private readonly opportunitiesRepository: Repository<CrmOpportunityEntity>,

    @InjectRepository(CrmTagEntity, 'agency')
    private readonly tagsRepository: Repository<CrmTagEntity>,

    @InjectRepository(CrmOpportunityTagEntity, 'agency')
    private readonly opportunityTagsRepository: Repository<CrmOpportunityTagEntity>,

    @InjectRepository(CrmOpportunityEventEntity, 'agency')
    private readonly opportunityEventsRepository: Repository<CrmOpportunityEventEntity>,

    @InjectRepository(ContactEntity, 'agency')
    private readonly contactsRepository: Repository<ContactEntity>,
    private readonly opportunityCommands: CrmOpportunityCommandService,
    private readonly salesNotificationPublisher: SalesNotificationPublisher,
    private readonly transitionPolicies: CrmStageTransitionPolicyService,
  ) {}

  async listPipelines(ctx: RequestContext): Promise<CrmPipelineEntity[]> {
    await this.ensureDefaultPipeline(ctx);

    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    return this.pipelinesRepository.find({
      where: this.withCompanyScope(ctx, {
        tenantId,
        workspaceId,
        deletedAt: IsNull(),
      }),
      order: { sortOrder: 'ASC', createdAt: 'ASC' },
    });
  }

  async createPipeline(
    ctx: RequestContext,
    dto: CreateCrmPipelineDto,
  ): Promise<CrmPipelineEntity> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const pipeline = this.pipelinesRepository.create({
      tenantId,
      workspaceId,
      ...this.companyScope(ctx),
      name: dto.name,
      description: dto.description ?? null,
      businessMode: dto.businessMode ?? 'general',
      isDefault: dto.isDefault ?? false,
      status: dto.status ?? 'active',
      sortOrder: dto.sortOrder ?? 0,
      visibility: dto.visibility ?? 'workspace',
      ownerUserId: dto.ownerUserId ?? null,
      settings: await this.resolvePipelineSettings(dto.settings ?? {}),
      channels: dto.channels ?? [],
      allowedUserIds: dto.allowedUserIds ?? [],
      metadata: this.stampContext(ctx, dto.metadata ?? {}),
    });

    return this.pipelinesRepository.save(pipeline);
  }

  /**
   * 2026-12-05 — a company pipeline left on the default `general` mode answers
   * with the company's LeadFlow Business Mode (`leadflow_client_settings`, the
   * single source). The Agency already reads it from the selected context; the
   * Client Area has no other way to know it and showed every company as
   * "Agência". Response-only: the entities are copies and are never saved.
   */
  async withEffectiveBusinessMode(
    ctx: RequestContext,
    list: CrmPipelineEntity[],
  ): Promise<CrmPipelineEntity[]> {
    const pending = list.filter(
      (pipeline) =>
        pipeline.agencyClientId &&
        (!pipeline.businessMode || pipeline.businessMode === 'general'),
    );
    if (!pending.length) return list;
    const rows: Array<{
      agency_client_id: string;
      company_context_id: string | null;
      business_mode_key: string;
    }> = await this.pipelinesRepository.manager.query(
      `SELECT agency_client_id, company_context_id, business_mode_key
         FROM leadflow_client_settings
        WHERE tenant_id = $1 AND workspace_id = $2 AND context_type = 'client'
          AND agency_client_id = ANY($3::uuid[])`,
      [
        this.requireTenantId(ctx),
        this.requireWorkspaceId(ctx),
        [...new Set(pending.map((pipeline) => pipeline.agencyClientId))],
      ],
    );
    const modes = new Map(
      rows.map((row) => [
        `${row.agency_client_id}|${row.company_context_id ?? ''}`,
        row.business_mode_key,
      ]),
    );
    const resolve = (pipeline: CrmPipelineEntity) => {
      if (!pending.includes(pipeline)) return pipeline;
      const mode = modes.get(
        `${pipeline.agencyClientId}|${pipeline.companyContextId ?? ''}`,
      );
      return mode ? { ...pipeline, businessMode: mode } : pipeline;
    };
    return list.map(resolve);
  }

  async withEffectiveBusinessModeOne(
    ctx: RequestContext,
    pipeline: CrmPipelineEntity,
  ): Promise<CrmPipelineEntity> {
    const [resolved] = await this.withEffectiveBusinessMode(ctx, [pipeline]);
    return resolved;
  }

  async getPipeline(
    ctx: RequestContext,
    id: string,
  ): Promise<CrmPipelineEntity> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const pipeline = await this.pipelinesRepository.findOne({
      where: this.withCompanyScope(ctx, {
        id,
        tenantId,
        workspaceId,
        deletedAt: IsNull(),
      }),
    });

    if (!pipeline) throw new NotFoundException('CRM pipeline not found.');

    return pipeline;
  }

  async patchPipeline(
    ctx: RequestContext,
    id: string,
    dto: PatchCrmPipelineDto,
  ): Promise<CrmPipelineEntity> {
    const pipeline = await this.getPipeline(ctx, id);

    if (dto.name !== undefined) pipeline.name = dto.name;
    if (dto.description !== undefined) pipeline.description = dto.description;
    if (dto.businessMode !== undefined)
      pipeline.businessMode = dto.businessMode;
    if (dto.isDefault !== undefined) pipeline.isDefault = dto.isDefault;
    if (dto.status !== undefined) pipeline.status = dto.status;
    if (dto.sortOrder !== undefined) pipeline.sortOrder = dto.sortOrder;
    if (dto.visibility !== undefined) pipeline.visibility = dto.visibility;
    if (dto.ownerUserId !== undefined) pipeline.ownerUserId = dto.ownerUserId;
    if (dto.settings !== undefined) {
      pipeline.settings = await this.resolvePipelineSettings(
        dto.settings,
        pipeline,
      );
    }
    if (dto.channels !== undefined) pipeline.channels = dto.channels;
    if (dto.allowedUserIds !== undefined)
      pipeline.allowedUserIds = dto.allowedUserIds;
    if (dto.metadata !== undefined)
      pipeline.metadata = this.stampContext(ctx, dto.metadata);

    return this.pipelinesRepository.save(pipeline);
  }

  /**
   * F4A: validates the tracking block. A settings patch that does not carry it
   * keeps the stored one (turning it off is `mode: 'off'`), and stages that are
   * not of this pipeline leave the map.
   */
  private async resolvePipelineSettings(
    settings: Record<string, unknown>,
    pipeline?: CrmPipelineEntity,
  ): Promise<Record<string, unknown>> {
    if (settings.fulfillmentTracking === undefined) {
      const stored = pipeline?.settings?.fulfillmentTracking;
      return stored === undefined
        ? settings
        : { ...settings, fulfillmentTracking: stored };
    }
    const tracking = normalizeFulfillmentTracking(settings.fulfillmentTracking);
    const stages =
      pipeline && Object.keys(tracking.stageMap).length
        ? await this.stagesRepository.find({
            where: {
              pipelineId: pipeline.id,
              tenantId: pipeline.tenantId,
              workspaceId: pipeline.workspaceId,
              deletedAt: IsNull(),
            },
          })
        : [];
    const stageIds = new Set(stages.map((stage) => stage.id));
    return {
      ...settings,
      fulfillmentTracking: {
        ...tracking,
        stageMap: Object.fromEntries(
          Object.entries(tracking.stageMap).filter(([stageId]) =>
            stageIds.has(stageId),
          ),
        ),
      },
    };
  }

  async changeOpportunityFulfillment(
    ctx: RequestContext,
    id: string,
    dto: PatchCrmOpportunityFulfillmentDto,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    await this.getOpportunity(ctx, id);
    return this.opportunityCommands.changeFulfillment(
      ctx,
      id,
      { status: dto.status, etaMinutes: dto.etaMinutes },
      {
        ...options,
        actor: { type: 'user', userId: ctx.userId ?? null },
        expectedVersion: dto.expectedVersion,
      },
    );
  }

  async deletePipeline(
    ctx: RequestContext,
    id: string,
  ): Promise<{ deleted: true }> {
    const pipeline = await this.getPipeline(ctx, id);
    pipeline.deletedAt = new Date();
    await this.pipelinesRepository.save(pipeline);
    return { deleted: true };
  }

  async listStages(
    ctx: RequestContext,
    pipelineId?: string,
  ): Promise<CrmStageEntity[]> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    if (pipelineId) await this.getPipeline(ctx, pipelineId);
    const scope = this.companyScope(ctx);
    return this.stagesRepository
      .createQueryBuilder('stage')
      .innerJoin(CrmPipelineEntity, 'pipeline', 'pipeline.id = stage.pipeline_id')
      .where('stage.tenant_id = :tenantId', { tenantId })
      .andWhere('stage.workspace_id = :workspaceId', { workspaceId })
      .andWhere('stage.deleted_at IS NULL')
      .andWhere('pipeline.agency_client_id IS NOT DISTINCT FROM :agencyClientId', scope)
      .andWhere('pipeline.company_context_id IS NOT DISTINCT FROM :companyContextId', scope)
      .andWhere(pipelineId ? 'stage.pipeline_id = :pipelineId' : '1=1', { pipelineId })
      .orderBy('stage.sort_order', 'ASC')
      .addOrderBy('stage.created_at', 'ASC')
      .getMany();
  }

  async createStage(
    ctx: RequestContext,
    dto: CreateCrmStageDto,
  ): Promise<CrmStageEntity> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const created = await this.stagesRepository.manager.transaction(async (manager) => {
      await this.getPipelineWithManager(manager, ctx, dto.pipelineId, true);
      const repository = manager.getRepository(CrmStageEntity);
      // CC2G: stages are children of a company-scoped pipeline, and
      // `getPipelineWithManager` above already authorised this `pipelineId`
      // against the caller's company. The old `metadata->>'clientId'` filter
      // was company-blind and redundant here, so counting by the parent is
      // both narrower and correct.
      const stageCount = await repository.count({
        where: {
          tenantId,
          workspaceId,
          pipelineId: dto.pipelineId,
          deletedAt: IsNull(),
        },
      });
      const eligibleForInitial =
        (dto.type ?? 'open') === 'open' &&
        !(dto.isWonStage ?? false) &&
        !(dto.isLostStage ?? false);
      const isInitialStage =
        dto.isInitialStage ?? (stageCount === 0 && eligibleForInitial);
      const stage = repository.create({
        tenantId,
        workspaceId,
        pipelineId: dto.pipelineId,
        name: dto.name,
        description: dto.description ?? null,
        type: dto.type ?? 'open',
        color: dto.color ?? null,
        sortOrder: dto.sortOrder ?? 0,
        probability: dto.probability ?? 0,
        isWonStage: dto.isWonStage ?? false,
        isLostStage: dto.isLostStage ?? false,
        isFolded: dto.isFolded ?? false,
        isInitialStage,
        operationMode: dto.operationMode ?? 'hybrid',
        role: dto.role ?? 'custom',
        roleConfig: dto.roleConfig ?? {},
        metadata: this.stampContext(ctx, dto.metadata ?? {}),
      });

      this.assertInitialStageEligibility(stage);
      await this.assertUniqueStageRole(
        manager,
        ctx,
        dto.pipelineId,
        stage.role,
      );
      if (isInitialStage) {
        await this.clearInitialStage(manager, ctx, dto.pipelineId);
      }
      return repository.save(stage);
    });

    // A stage nobody can enter or leave is worse than no stage at all, and the
    // operator has no way to tell from the board why their card will not move.
    // Outside the transaction above because the seeding takes its own.
    await this.transitionPolicies.ensureDefaultPolicies(ctx, dto.pipelineId);

    return created;
  }

  async getStage(ctx: RequestContext, id: string): Promise<CrmStageEntity> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const stage = await this.stagesRepository.findOne({
      where: {
        id,
        tenantId,
        workspaceId,
        deletedAt: IsNull(),
      },
    });

    if (!stage) throw new NotFoundException('CRM stage not found.');

    await this.getPipeline(ctx, stage.pipelineId);

    return stage;
  }

  async patchStage(
    ctx: RequestContext,
    id: string,
    dto: PatchCrmStageDto,
  ): Promise<CrmStageEntity> {
    const currentStage = await this.getStage(ctx, id);
    return this.stagesRepository.manager.transaction(async (manager) => {
      await this.getPipelineWithManager(
        manager,
        ctx,
        currentStage.pipelineId,
        true,
      );
      const stage = await this.getStageWithManager(manager, ctx, id, true);

      if (dto.name !== undefined) stage.name = dto.name;
      if (dto.description !== undefined) stage.description = dto.description;
      if (dto.type !== undefined) stage.type = dto.type;
      if (dto.color !== undefined) stage.color = dto.color;
      if (dto.sortOrder !== undefined) stage.sortOrder = dto.sortOrder;
      if (dto.probability !== undefined) stage.probability = dto.probability;
      if (dto.isWonStage !== undefined) stage.isWonStage = dto.isWonStage;
      if (dto.isLostStage !== undefined) stage.isLostStage = dto.isLostStage;
      if (dto.isFolded !== undefined) stage.isFolded = dto.isFolded;
      if (dto.operationMode !== undefined)
        stage.operationMode = dto.operationMode;
      if (dto.role !== undefined) stage.role = dto.role;
      if (dto.roleConfig !== undefined) stage.roleConfig = dto.roleConfig;
      if (dto.metadata !== undefined)
        stage.metadata = this.stampContext(ctx, dto.metadata);

      if (dto.role !== undefined) {
        await this.assertUniqueStageRole(
          manager,
          ctx,
          stage.pipelineId,
          stage.role,
          stage.id,
        );
      }

      if (dto.isInitialStage === false && stage.isInitialStage) {
        throw new BadRequestException(
          'Select another initial stage before clearing the current one.',
        );
      }
      if (dto.isInitialStage === true) stage.isInitialStage = true;
      this.assertInitialStageEligibility(stage);

      if (dto.isInitialStage === true) {
        await this.clearInitialStage(manager, ctx, stage.pipelineId, stage.id);
      }
      return manager.getRepository(CrmStageEntity).save(stage);
    });
  }

  async deleteStage(
    ctx: RequestContext,
    id: string,
  ): Promise<{ deleted: true }> {
    const stage = await this.getStage(ctx, id);
    if (this.isProtectedStage(stage)) {
      throw new BadRequestException(
        'Entry and terminal CRM stages cannot be deleted.',
      );
    }
    const references = await this.opportunitiesRepository.count({
      where: {
        tenantId: stage.tenantId,
        workspaceId: stage.workspaceId,
        stageId: stage.id,
        deletedAt: IsNull(),
      },
    });
    if (references > 0) {
      throw new ConflictException({
        code: 'CRM_STAGE_IN_USE',
        message:
          'This stage is still used by opportunities and cannot be deleted.',
        references,
      });
    }
    stage.deletedAt = new Date();
    await this.stagesRepository.save(stage);
    return { deleted: true };
  }

  async listOpportunities(
    ctx: RequestContext,
    filters: CrmOpportunityFilters = {},
  ): Promise<CrmOpportunityEntity[]> {
    await this.ensureDefaultPipeline(ctx);

    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const where: FindOptionsWhere<CrmOpportunityEntity> = {
      tenantId,
      workspaceId,
      deletedAt: IsNull(),
    };

    if (filters.pipelineId) where.pipelineId = filters.pipelineId;
    if (filters.stageId) where.stageId = filters.stageId;
    if (filters.status) where.status = filters.status;
    if (filters.priority) where.priority = filters.priority;
    if (filters.source) where.source = filters.source;
    if (filters.businessMode) where.businessMode = filters.businessMode;
    if (filters.assignedUserId) where.assignedUserId = filters.assignedUserId;
    if (filters.contactId) where.contactId = filters.contactId;
    if (filters.inboxConversationId)
      where.inboxConversationId = filters.inboxConversationId;
    if (filters.search) where.title = ILike(`%${filters.search}%`);

    if (filters.recentAutomaticLoss) {
      where.status = 'lost';
      where.lostAt = MoreThanOrEqual(
        new Date(Date.now() - RECENT_AUTOMATIC_LOSS_MS),
      );
    }
    const opportunities = await this.opportunitiesRepository.find({
      where: this.withCompanyScope(ctx, where),
      order: {
        sortOrder: 'ASC',
        nextFollowUpAt: 'ASC',
        createdAt: 'DESC',
      },
    });
    const ids = opportunities
      .filter((card) => card.status === 'lost')
      .map((card) => card.id);
    if (!ids.length) return opportunities;
    const events = await this.opportunityEventsRepository.find({
      where: {
        tenantId,
        workspaceId,
        opportunityId: In(ids),
        eventType: 'opportunity_lost',
      },
      order: { createdAt: 'DESC', id: 'DESC' },
    });
    const sources = new Map<string, ReturnType<typeof automaticLossSource>>();
    for (const event of events) {
      if (!sources.has(event.opportunityId))
        sources.set(event.opportunityId, automaticLossSource(event));
    }
    const cards = opportunities.map((card) =>
      Object.assign(card, {
        automaticLossSource: sources.get(card.id) ?? null,
      }),
    );
    return filters.recentAutomaticLoss
      ? cards
          .filter((card) => card.automaticLossSource)
          .sort(
            (left, right) =>
              (right.lostAt?.getTime() ?? 0) - (left.lostAt?.getTime() ?? 0),
          )
      : cards;
  }

  async createOpportunity(
    ctx: RequestContext,
    dto: CreateCrmOpportunityDto,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const pipeline = dto.pipelineId
      ? await this.getPipeline(ctx, dto.pipelineId)
      : await this.ensureDefaultPipeline(ctx);

    const stage = dto.stageId
      ? await this.getStage(ctx, dto.stageId)
      : await this.getInitialStage(ctx, pipeline.id);

    if (stage.pipelineId !== pipeline.id) {
      throw new BadRequestException(
        'Stage does not belong to the selected pipeline.',
      );
    }

    const stageStatus =
      stage.isWonStage || stage.type === 'won'
        ? 'won'
        : stage.isLostStage || stage.type === 'lost'
          ? 'lost'
          : 'open';
    if (dto.status !== undefined && dto.status !== stageStatus) {
      throw new BadRequestException(
        'Opportunity status must match the selected stage lifecycle.',
      );
    }

    await this.validateContactForOpportunity(ctx, dto.contactId);

    const opportunity = this.opportunitiesRepository.create({
      tenantId,
      workspaceId,
      ...this.companyScope(ctx),
      pipelineId: pipeline.id,
      stageId: stage.id,
      contactId: dto.contactId ?? null,
      contactName: dto.contactName ?? null,
      contactEmail: dto.contactEmail ?? null,
      contactPhone: dto.contactPhone ?? null,
      inboxConversationId: dto.inboxConversationId ?? null,
      sourceOpportunityId: null,
      title: dto.title,
      description: dto.description ?? null,
      valueAmount: dto.valueAmount ?? null,
      currency: dto.currency ?? 'BRL',
      status: stageStatus,
      priority: dto.priority ?? 'normal',
      source: dto.source ?? 'manual',
      businessMode: dto.businessMode ?? pipeline.businessMode ?? 'general',
      operationalStatus: dto.operationalStatus ?? null,
      businessContext: keepFulfillment({}, dto.businessContext),
      assignedUserId: dto.assignedUserId ?? null,
      createdByUserId: ctx.userId ?? null,
      expectedCloseDate: dto.expectedCloseDate ?? null,
      nextFollowUpAt: this.toDateOrNull(dto.nextFollowUpAt),
      lastActivityAt: null,
      lostReason: dto.lostReason ?? null,
      wonAt: stageStatus === 'won' ? new Date() : null,
      lostAt: stageStatus === 'lost' ? new Date() : null,
      cardColor: dto.cardColor ?? null,
      sortOrder:
        dto.sortOrder ??
        (await this.getNextOpportunitySortOrder(ctx, pipeline.id, stage.id)),
      visibility: dto.visibility ?? 'workspace',
      // The follow-up mode follows the card's origin. A card typed into the
      // CRM has nobody waiting on a reply, so it starts with no follow-up at
      // all; one opened from a real conversation starts manual, because there
      // is a lead to come back to but no agent proposal to send. The automatic
      // mode is reserved for what the agent itself qualified — see the governed
      // action worker.
      followMode:
        dto.followMode ?? (dto.inboxConversationId ? 'manual' : 'disabled'),
      followMessage: dto.followMessage ?? null,
      followSendAutomatically: dto.followSendAutomatically ?? false,
      metadata: this.stampContext(ctx, dto.metadata ?? {}),
    });

    const saved = await this.opportunityCommands.createOpportunity(
      ctx,
      opportunity,
      options,
    );

    if (saved.assignedUserId) {
      await this.salesNotificationPublisher.publishOpportunityAssigned({
        resource: saved,
        actorUserId: this.getUserId(ctx),
        occurredAt: saved.createdAt,
        assignedUserId: saved.assignedUserId,
      });
    }

    return saved;
  }

  async getOpportunity(
    ctx: RequestContext,
    id: string,
  ): Promise<CrmOpportunityEntity> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const opportunity = await this.opportunitiesRepository.findOne({
      where: this.withCompanyScope(ctx, {
        id,
        tenantId,
        workspaceId,
        deletedAt: IsNull(),
      }),
    });

    if (!opportunity) throw new NotFoundException('CRM opportunity not found.');

    return opportunity;
  }

  async patchOpportunity(
    ctx: RequestContext,
    id: string,
    dto: PatchCrmOpportunityDto,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    const opportunity = await this.getOpportunity(ctx, id);
    const previousAssignedUserId = opportunity.assignedUserId;

    if (dto.pipelineId !== undefined || dto.stageId !== undefined) {
      throw new BadRequestException(
        'Use the dedicated stage command to move an opportunity. Pipeline transfer is not available.',
      );
    }
    if (dto.status !== undefined) {
      throw new BadRequestException(
        'Use the dedicated status command to change an opportunity status.',
      );
    }

    await this.validateContactForOpportunity(ctx, dto.contactId);

    if (dto.contactId !== undefined) opportunity.contactId = dto.contactId;
    if (dto.contactName !== undefined)
      opportunity.contactName = dto.contactName;
    if (dto.contactEmail !== undefined)
      opportunity.contactEmail = dto.contactEmail;
    if (dto.contactPhone !== undefined)
      opportunity.contactPhone = dto.contactPhone;
    if (dto.title !== undefined) opportunity.title = dto.title;
    if (dto.description !== undefined)
      opportunity.description = dto.description;
    if (dto.valueAmount !== undefined)
      opportunity.valueAmount = dto.valueAmount;
    if (dto.currency !== undefined) opportunity.currency = dto.currency;
    if (dto.priority !== undefined) {
      opportunity.priority = dto.priority;
      opportunity.businessContext = this.markHumanBusinessContextFields(
        opportunity.businessContext,
        ['urgency'],
        ctx.userId ?? null,
      );
    }
    if (dto.source !== undefined) {
      opportunity.source = dto.source;
      opportunity.metadata = {
        ...opportunity.metadata,
        sourceProvenance: 'human',
        sourceUpdatedBy: ctx.userId ?? null,
      };
    }
    if (dto.businessMode !== undefined)
      opportunity.businessMode = dto.businessMode;
    if (dto.operationalStatus !== undefined)
      opportunity.operationalStatus = dto.operationalStatus;
    if (dto.businessContext !== undefined) {
      const changedFields = Object.keys(dto.businessContext).filter(
        (key) =>
          key !== 'fieldProvenance' &&
          key !== 'fulfillment' &&
          JSON.stringify(opportunity.businessContext[key]) !==
            JSON.stringify(dto.businessContext?.[key]),
      );
      opportunity.businessContext = this.markHumanBusinessContextFields(
        {
          ...dto.businessContext,
          ...(opportunity.businessContext.fieldProvenance
            ? {
                fieldProvenance: opportunity.businessContext.fieldProvenance,
              }
            : {}),
        },
        changedFields,
        ctx.userId ?? null,
      );
    }
    if (dto.assignedUserId !== undefined)
      opportunity.assignedUserId = dto.assignedUserId;
    if (dto.expectedCloseDate !== undefined)
      opportunity.expectedCloseDate = dto.expectedCloseDate;
    if (dto.nextFollowUpAt !== undefined)
      opportunity.nextFollowUpAt = this.toDateOrNull(dto.nextFollowUpAt);
    if (dto.lostReason !== undefined) opportunity.lostReason = dto.lostReason;
    if (dto.cardColor !== undefined) opportunity.cardColor = dto.cardColor;
    if (dto.sortOrder !== undefined) opportunity.sortOrder = dto.sortOrder;
    if (dto.visibility !== undefined) opportunity.visibility = dto.visibility;
    if (dto.followMode !== undefined) opportunity.followMode = dto.followMode;
    if (dto.followMessage !== undefined)
      opportunity.followMessage = dto.followMessage;
    if (dto.followSendAutomatically !== undefined)
      opportunity.followSendAutomatically = dto.followSendAutomatically;
    if (dto.metadata !== undefined)
      opportunity.metadata = this.stampContext(ctx, dto.metadata);

    const saved = await this.opportunityCommands.updateOpportunity(
      ctx,
      opportunity,
      {
        ...options,
        expectedVersion: dto.expectedVersion ?? options.expectedVersion,
        ...(dto.followMode !== undefined && dto.followMode !== 'disabled'
          ? { reactivateFollowUp: true }
          : {}),
      },
    );

    if (
      dto.assignedUserId !== undefined &&
      saved.assignedUserId &&
      saved.assignedUserId !== previousAssignedUserId
    ) {
      await this.salesNotificationPublisher.publishOpportunityAssigned({
        resource: saved,
        actorUserId: this.getUserId(ctx),
        occurredAt: saved.updatedAt,
        assignedUserId: saved.assignedUserId,
      });
    }

    return saved;
  }

  async patchOpportunityStage(
    ctx: RequestContext,
    id: string,
    dto: PatchCrmOpportunityStageDto,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    const previous = await this.getOpportunity(ctx, id);
    const previousStageId = previous.stageId;
    const stage = await this.getStage(ctx, dto.stageId);
    if (stage.pipelineId !== previous.pipelineId) {
      throw new BadRequestException(
        'Stage does not belong to this opportunity pipeline.',
      );
    }
    const result = await this.opportunityCommands.moveStage(
      ctx,
      id,
      dto.stageId,
      {
        ...options,
        actor: dto.manualOverride
          ? { type: 'user', userId: ctx.userId ?? null }
          : options.actor,
        manualStageOverride: dto.manualOverride === true,
        expectedVersion: dto.expectedVersion ?? options.expectedVersion,
        sortOrder: dto.sortOrder,
        beforeOpportunityId: dto.beforeOpportunityId,
        reason: dto.reasonCode,
        win: { reason: dto.wonReason, note: dto.wonNote },
        loss:
          dto.lostReason !== undefined || dto.lostNote !== undefined
            ? { reason: dto.lostReason, note: dto.lostNote }
            : undefined,
      },
    );
    if (
      result.event &&
      (stage.type === 'won' ||
        stage.type === 'lost' ||
        stage.isWonStage ||
        stage.isLostStage)
    ) {
      await this.salesNotificationPublisher.publishOpportunityStageChanged({
        resource: result.opportunity,
        event: result.event,
        actorUserId: this.getUserId(ctx),
        occurredAt: result.event.createdAt,
        previousStageId,
        stageId: result.opportunity.stageId,
      });
    }
    return result.opportunity;
  }

  async setOpportunityAutonomyMode(
    ctx: RequestContext,
    id: string,
    dto: PatchCrmOpportunityAutonomyModeDto,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    return this.opportunityCommands.setAutonomyMode(ctx, id, dto.mode, {
      ...options,
      actor: { type: 'user', userId: ctx.userId ?? null },
      expectedVersion: dto.expectedVersion ?? options.expectedVersion,
    });
  }

  async transferOpportunity(
    ctx: RequestContext,
    id: string,
    dto: TransferCrmOpportunityDto,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    const result = await this.opportunityCommands.transferPipeline(
      ctx,
      id,
      dto.pipelineId,
      dto.stageId,
      {
        ...options,
        actor: { type: 'user', userId: ctx.userId ?? null },
        expectedVersion: dto.expectedVersion ?? options.expectedVersion,
        reason: dto.reasonCode,
        transferMode: 'manual',
      },
    );
    return result.opportunity;
  }

  async copyOpportunity(
    ctx: RequestContext,
    id: string,
    dto: CopyCrmOpportunityDto,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    return this.opportunityCommands.copyOpportunity(
      ctx,
      id,
      {
        pipelineId: dto.pipelineId,
        stageId: dto.stageId,
        title: dto.title,
      },
      {
        ...options,
        actor: { type: 'user', userId: ctx.userId ?? null },
        expectedVersion: dto.expectedVersion ?? options.expectedVersion,
        reason: dto.reasonCode,
      },
    );
  }

  async reconvertOpportunity(
    ctx: RequestContext,
    id: string,
    dto: ReconvertCrmOpportunityDto,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    return this.opportunityCommands.reconvertOpportunity(
      ctx,
      id,
      { pipelineId: dto.pipelineId, title: dto.title },
      {
        ...options,
        actor: { type: 'user', userId: ctx.userId ?? null },
        expectedVersion: dto.expectedVersion ?? options.expectedVersion,
        reason: dto.reasonCode,
      },
    );
  }

  async patchOpportunityStatus(
    ctx: RequestContext,
    id: string,
    dto: PatchCrmOpportunityStatusDto,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity> {
    return this.opportunityCommands.changeStatus(
      ctx,
      id,
      dto.status,
      dto.lostReason,
      {
        ...options,
        expectedVersion: dto.expectedVersion ?? options.expectedVersion,
        reason: dto.reasonCode,
        win: { reason: dto.wonReason, note: dto.wonNote },
      },
      dto.lostNote,
    );
  }

  async deleteOpportunity(
    ctx: RequestContext,
    id: string,
  ): Promise<{ deleted: true }> {
    const opportunity = await this.getOpportunity(ctx, id);
    opportunity.deletedAt = new Date();
    await this.opportunityCommands.updateOpportunity(ctx, opportunity);
    return { deleted: true };
  }

  /** Irreversible, and only for the card of a blocked contact (§8B.4). */
  async purgeOpportunity(
    ctx: RequestContext,
    id: string,
  ): Promise<{ deleted: true }> {
    const { tenantId, workspaceId } = await this.getOpportunity(ctx, id);
    await this.opportunitiesRepository.manager.transaction((manager) =>
      purgeBlockedContactOpportunity(
        manager,
        { id, tenantId, workspaceId },
        ctx.userId ?? null,
      ),
    );
    return { deleted: true };
  }

  async listTags(ctx: RequestContext): Promise<CrmTagEntity[]> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    return this.tagsRepository.find({
      where: this.withCompanyScope(ctx, {
        tenantId,
        workspaceId,
        deletedAt: IsNull(),
      }),
      order: { kind: 'ASC', name: 'ASC' },
    });
  }

  async createTag(
    ctx: RequestContext,
    dto: CreateCrmTagDto,
  ): Promise<CrmTagEntity> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const kind = dto.kind ?? 'user';
    const name = dto.name.trim();
    const slug = this.slugify(dto.slug ?? name);
    await this.assertAvailableTagSlug(ctx, slug);
    const tag = this.tagsRepository.create({
      tenantId,
      workspaceId,
      ...this.companyScope(ctx),
      name,
      slug,
      color: dto.color ?? null,
      icon: dto.icon ?? null,
      kind,
      scope: dto.scope ?? 'workspace',
      ownerUserId:
        dto.ownerUserId ?? (dto.scope === 'user' ? this.getUserId(ctx) : null),
      description: dto.description ?? null,
      isEditable: kind === 'system' ? false : true,
      metadata: this.stampContext(ctx, dto.metadata ?? {}),
    });

    return this.saveTagWithConflict(tag);
  }

  async getTag(ctx: RequestContext, id: string): Promise<CrmTagEntity> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const tag = await this.tagsRepository.findOne({
      where: this.withCompanyScope(ctx, {
        id,
        tenantId,
        workspaceId,
        deletedAt: IsNull(),
      }),
    });

    if (!tag) throw new NotFoundException('CRM tag not found.');

    return tag;
  }

  async patchTag(
    ctx: RequestContext,
    id: string,
    dto: PatchCrmTagDto,
  ): Promise<CrmTagEntity> {
    const tag = await this.getTag(ctx, id);

    if (!tag.isEditable || tag.kind === 'system') {
      throw new BadRequestException('System tags cannot be edited.');
    }

    const nextName = dto.name?.trim() ?? tag.name;
    const nextSlug = this.slugify(dto.slug ?? nextName);
    if (dto.name !== undefined || dto.slug !== undefined) {
      await this.assertAvailableTagSlug(ctx, nextSlug, tag.id);
      tag.name = nextName;
      tag.slug = nextSlug;
    }
    if (dto.color !== undefined) tag.color = dto.color;
    if (dto.icon !== undefined) tag.icon = dto.icon;
    if (dto.kind !== undefined) tag.kind = dto.kind;
    if (dto.scope !== undefined) tag.scope = dto.scope;
    if (dto.ownerUserId !== undefined) tag.ownerUserId = dto.ownerUserId;
    if (dto.description !== undefined) tag.description = dto.description;
    if (dto.isEditable !== undefined) tag.isEditable = dto.isEditable;
    if (dto.metadata !== undefined)
      tag.metadata = this.stampContext(ctx, dto.metadata);

    return this.saveTagWithConflict(tag);
  }

  async deleteTag(ctx: RequestContext, id: string): Promise<{ deleted: true }> {
    const tag = await this.getTag(ctx, id);

    if (!tag.isEditable || tag.kind === 'system') {
      throw new BadRequestException('System tags cannot be deleted.');
    }

    const references = await this.opportunityTagsRepository.count({
      where: {
        tenantId: tag.tenantId,
        workspaceId: tag.workspaceId,
        tagId: tag.id,
      },
    });
    if (references > 0) {
      throw new ConflictException({
        code: 'CRM_TAG_IN_USE',
        message:
          'This tag is still applied to opportunities and cannot be deleted.',
        references,
      });
    }

    tag.deletedAt = new Date();
    await this.tagsRepository.save(tag);
    return { deleted: true };
  }

  async listOpportunityTags(
    ctx: RequestContext,
    opportunityId: string,
  ): Promise<CrmOpportunityTagEntity[]> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.getOpportunity(ctx, opportunityId);

    return this.opportunityTagsRepository.find({
      where: { tenantId, workspaceId, opportunityId },
      order: { createdAt: 'ASC' },
    });
  }

  async assignOpportunityTag(
    ctx: RequestContext,
    opportunityId: string,
    dto: AssignCrmOpportunityTagDto,
  ): Promise<CrmOpportunityTagEntity> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.getOpportunity(ctx, opportunityId);
    await this.getTag(ctx, dto.tagId);

    const existing = await this.opportunityTagsRepository.findOne({
      where: { tenantId, workspaceId, opportunityId, tagId: dto.tagId },
    });

    if (existing) return existing;

    const assignment = this.opportunityTagsRepository.create({
      tenantId,
      workspaceId,
      opportunityId,
      tagId: dto.tagId,
      assignedByType: dto.assignedByType ?? 'user',
      assignedByUserId: this.getUserId(ctx),
      metadata: dto.metadata ?? {},
    });

    const saved = await this.opportunityTagsRepository.save(assignment);

    await this.createOpportunityEvent(ctx, opportunityId, {
      actorType: dto.assignedByType ?? 'user',
      eventType: 'tag_added',
      title: 'Tag adicionada',
      afterData: { tagId: dto.tagId },
    });

    return saved;
  }

  async removeOpportunityTag(
    ctx: RequestContext,
    opportunityId: string,
    tagId: string,
  ): Promise<{ deleted: true }> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.getOpportunity(ctx, opportunityId);
    const tag = await this.getTag(ctx, tagId);

    if (tag.kind === 'system' && !tag.isEditable) {
      throw new BadRequestException('System tags cannot be removed manually.');
    }

    await this.opportunityTagsRepository.delete({
      tenantId,
      workspaceId,
      opportunityId,
      tagId,
    });

    await this.createOpportunityEvent(ctx, opportunityId, {
      actorType: 'user',
      eventType: 'tag_removed',
      title: 'Tag removida',
      beforeData: { tagId },
    });

    return { deleted: true };
  }

  async patchOpportunityCardColor(
    ctx: RequestContext,
    id: string,
    dto: PatchCrmOpportunityCardColorDto,
  ): Promise<CrmOpportunityEntity> {
    const opportunity = await this.getOpportunity(ctx, id);
    opportunity.cardColor = dto.cardColor ?? null;
    return this.opportunityCommands.updateOpportunity(ctx, opportunity);
  }

  async patchOpportunityFollow(
    ctx: RequestContext,
    id: string,
    dto: PatchCrmOpportunityFollowDto,
  ): Promise<CrmOpportunityEntity> {
    const opportunity = await this.getOpportunity(ctx, id);

    if (dto.nextFollowUpAt !== undefined)
      opportunity.nextFollowUpAt = this.toDateOrNull(dto.nextFollowUpAt);
    if (dto.followSendAutomatically !== undefined) {
      opportunity.followSendAutomatically = dto.followSendAutomatically;
    }
    // Mode, plan and texts share one writer, because the first text lives in a
    // column and the rest in metadata. `followMessage` stays accepted on its
    // own for callers that predate the two-text cadence.
    writeOpportunityFollowUp(opportunity, {
      ...(dto.followMode
        ? { mode: dto.followMode as CrmOpportunityFollowMode }
        : {}),
      ...(dto.steps !== undefined ? { steps: dto.steps } : {}),
      ...(dto.texts !== undefined || dto.followMessage !== undefined
        ? {
            texts: {
              ...(dto.texts ?? {}),
              ...(dto.followMessage !== undefined
                ? { d0: dto.followMessage }
                : {}),
            },
            textsSource: 'manual',
          }
        : {}),
    });

    return this.opportunityCommands.updateOpportunity(ctx, opportunity, {
      ...(dto.followMode && dto.followMode !== 'disabled'
        ? { reactivateFollowUp: true }
        : {}),
    });
  }

  async patchOpportunityVisibility(
    ctx: RequestContext,
    id: string,
    dto: PatchCrmOpportunityVisibilityDto,
  ): Promise<CrmOpportunityEntity> {
    const opportunity = await this.getOpportunity(ctx, id);
    opportunity.visibility = dto.visibility;
    return this.opportunityCommands.updateOpportunity(ctx, opportunity);
  }

  async patchStageFold(
    ctx: RequestContext,
    id: string,
    dto: PatchCrmStageFoldDto,
  ): Promise<CrmStageEntity> {
    const stage = await this.getStage(ctx, id);
    stage.isFolded = dto.isFolded;
    return this.stagesRepository.save(stage);
  }

  async reorderStages(
    ctx: RequestContext,
    dto: ReorderCrmStagesDto,
  ): Promise<CrmStageEntity[]> {
    const updated: CrmStageEntity[] = [];

    for (const item of dto.stages) {
      const stage = await this.getStage(ctx, item.id);
      stage.sortOrder = item.sortOrder;
      updated.push(await this.stagesRepository.save(stage));
    }

    return updated.sort((a, b) => a.sortOrder - b.sortOrder);
  }

  async reorderOpportunities(
    ctx: RequestContext,
    dto: ReorderCrmOpportunitiesDto,
    options: CrmCommandOptions = {},
  ): Promise<CrmOpportunityEntity[]> {
    const updated = await this.opportunityCommands.reorder(
      ctx,
      dto.opportunities,
      options,
    );
    return updated.sort((first, second) => {
      if (first.stageId !== second.stageId) {
        return first.stageId.localeCompare(second.stageId);
      }

      return first.sortOrder - second.sortOrder;
    });
  }

  async listOpportunityEvents(
    ctx: RequestContext,
    opportunityId: string,
  ): Promise<CrmOpportunityEventEntity[]> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.getOpportunity(ctx, opportunityId);

    return this.opportunityEventsRepository.find({
      where: { tenantId, workspaceId, opportunityId },
      order: { createdAt: 'DESC' },
    });
  }

  async createOpportunityEvent(
    ctx: RequestContext,
    opportunityId: string,
    dto: CreateCrmOpportunityEventDto,
  ): Promise<CrmOpportunityEventEntity> {
    return this.opportunityCommands.recordEvent(ctx, opportunityId, {
      actor: {
        type: (dto.actorType ?? 'user') as
          | 'user'
          | 'ai'
          | 'automation'
          | 'system',
        userId: dto.actorUserId ?? this.getUserId(ctx),
      },
      eventType: dto.eventType,
      title: dto.title,
      description: dto.description ?? null,
      beforeData: dto.beforeData ?? {},
      afterData: dto.afterData ?? {},
      reason: dto.reason ?? null,
      confidence: dto.confidence ?? null,
      metadata: dto.metadata ?? {},
    });
  }

  private slugify(value: string): string {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  private async assertAvailableTagSlug(
    ctx: RequestContext,
    slug: string,
    excludingId?: string,
  ): Promise<void> {
    if (!slug) {
      throw new BadRequestException('CRM tag name must contain letters or numbers.');
    }
    const existing = await this.tagsRepository.findOne({
      where: this.withCompanyScope(ctx, {
        tenantId: this.requireTenantId(ctx),
        workspaceId: this.requireWorkspaceId(ctx),
        slug,
        deletedAt: IsNull(),
      }),
    });
    if (existing && existing.id !== excludingId) {
      throw new ConflictException({
        code: 'CRM_TAG_NAME_CONFLICT',
        message:
          'A tag with the same name already exists in this workspace (case and accents are ignored).',
      });
    }
  }

  private async saveTagWithConflict(tag: CrmTagEntity): Promise<CrmTagEntity> {
    try {
      return await this.tagsRepository.save(tag);
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw new ConflictException({
          code: 'CRM_TAG_NAME_CONFLICT',
          message:
            'A tag with the same name already exists in this workspace (case and accents are ignored).',
        });
      }
      throw error;
    }
  }

  private isProtectedStage(stage: CrmStageEntity): boolean {
    return (
      stage.isInitialStage ||
      stage.isWonStage ||
      stage.isLostStage ||
      stage.type === 'won' ||
      stage.type === 'lost' ||
      stage.role === 'entry' ||
      stage.role === 'won' ||
      stage.role === 'lost'
    );
  }

  private async getNextOpportunitySortOrder(
    ctx: RequestContext,
    pipelineId: string,
    stageId: string,
  ): Promise<number> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);
    const lastOpportunity = await this.opportunitiesRepository.findOne({
      where: this.withCompanyScope(ctx, {
        tenantId,
        workspaceId,
        pipelineId,
        stageId,
        deletedAt: IsNull(),
      }),
      order: { sortOrder: 'DESC' },
    });

    return (lastOpportunity?.sortOrder ?? -10) + 10;
  }

  private async ensureDefaultPipeline(
    ctx: RequestContext,
  ): Promise<CrmPipelineEntity> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const existing = await this.pipelinesRepository.findOne({
      where: this.withCompanyScope(ctx, {
        tenantId,
        workspaceId,
        isDefault: true,
        deletedAt: IsNull(),
      }),
      order: { createdAt: 'ASC' },
    });

    if (existing) {
      // Pipelines created before the default plan existed have stages and no
      // policies, so their board rejects every drag. Healing here — rather than
      // in a migration — reaches them on the next load and stays inert
      // afterwards, because it acts only on a pipeline that never had a policy.
      await this.transitionPolicies.ensureDefaultPolicies(ctx, existing.id, {
        onlyWhenUnconfigured: true,
      });
      return existing;
    }

    const pipeline = await this.pipelinesRepository.save(
      this.pipelinesRepository.create({
        tenantId,
        workspaceId,
        ...this.companyScope(ctx),
        name: 'Pipeline Comercial',
        description: 'Pipeline padrão criado automaticamente para o CRM.',
        businessMode: 'general',
        isDefault: true,
        status: 'active',
        sortOrder: 0,
        metadata: this.stampContext(ctx, { systemGenerated: true }),
      }),
    );

    const stages = [
      { name: 'Novo Lead', sortOrder: 10, probability: 10, type: 'open' },
      { name: 'Qualificado', sortOrder: 20, probability: 25, type: 'open' },
      {
        name: 'Contato / Reunião',
        sortOrder: 30,
        probability: 40,
        type: 'open',
      },
      {
        name: 'Proposta / Orçamento',
        sortOrder: 40,
        probability: 60,
        type: 'open',
      },
      { name: 'Negociação', sortOrder: 50, probability: 75, type: 'open' },
      {
        name: 'Ganho',
        sortOrder: 60,
        probability: 100,
        type: 'won',
        isWonStage: true,
      },
      {
        name: 'Perdido',
        sortOrder: 70,
        probability: 0,
        type: 'lost',
        isLostStage: true,
      },
    ];

    await this.stagesRepository.save(
      stages.map((stage) =>
        this.stagesRepository.create({
          tenantId,
          workspaceId,
          pipelineId: pipeline.id,
          name: stage.name,
          description: null,
          type: stage.type,
          color: null,
          sortOrder: stage.sortOrder,
          probability: stage.probability,
          isWonStage: stage.isWonStage ?? false,
          isLostStage: stage.isLostStage ?? false,
          isInitialStage: stage.sortOrder === 10,
          operationMode: 'hybrid',
          metadata: this.stampContext(ctx, { systemGenerated: true }),
        }),
      ),
    );

    await this.transitionPolicies.ensureDefaultPolicies(ctx, pipeline.id);

    return pipeline;
  }

  private async getInitialStage(
    ctx: RequestContext,
    pipelineId: string,
  ): Promise<CrmStageEntity> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const stages = await this.stagesRepository.find({
      where: {
        tenantId,
        workspaceId,
        pipelineId,
        isInitialStage: true,
        type: 'open',
        isWonStage: false,
        isLostStage: false,
        deletedAt: IsNull(),
      },
      take: 2,
    });

    if (stages.length !== 1) {
      throw new BadRequestException(
        'Selected pipeline must have exactly one active initial stage.',
      );
    }

    return stages[0];
  }

  private assertInitialStageEligibility(stage: CrmStageEntity): void {
    if (
      stage.isInitialStage &&
      (stage.type !== 'open' || stage.isWonStage || stage.isLostStage)
    ) {
      throw new BadRequestException(
        'The initial stage must be open and cannot be a won or lost stage.',
      );
    }
  }

  private async clearInitialStage(
    manager: EntityManager,
    ctx: RequestContext,
    pipelineId: string,
    exceptStageId?: string,
  ): Promise<void> {
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);
    const qb = manager
      .getRepository(CrmStageEntity)
      .createQueryBuilder()
      .update(CrmStageEntity)
      .set({ isInitialStage: false })
      .where('tenant_id = :tenantId', { tenantId })
      .andWhere('workspace_id = :workspaceId', { workspaceId })
      .andWhere('pipeline_id = :pipelineId', { pipelineId })
      .andWhere('is_initial_stage = true')
      .andWhere('deleted_at IS NULL');
    if (exceptStageId) qb.andWhere('id <> :exceptStageId', { exceptStageId });
    await qb.execute();
  }

  /**
   * D4: enforce that `entry`/`won`/`lost`/`handoff` appear at most once per
   * pipeline. Other roles (qualification/follow_up/contacted/custom) may
   * repeat. Independent of the legacy `is_*_stage` flags.
   */
  private async assertUniqueStageRole(
    manager: EntityManager,
    ctx: RequestContext,
    pipelineId: string,
    role: CrmStageRole,
    exceptStageId?: string,
  ): Promise<void> {
    if (!CRM_UNIQUE_STAGE_ROLES.has(role)) return;
    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);
    const qb = manager
      .getRepository(CrmStageEntity)
      .createQueryBuilder('stage')
      .where('stage.tenant_id = :tenantId', { tenantId })
      .andWhere('stage.workspace_id = :workspaceId', { workspaceId })
      .andWhere('stage.pipeline_id = :pipelineId', { pipelineId })
      .andWhere('stage.role = :role', { role })
      .andWhere('stage.deleted_at IS NULL');
    if (exceptStageId) {
      qb.andWhere('stage.id <> :exceptStageId', { exceptStageId });
    }
    if ((await qb.getCount()) > 0) {
      throw new BadRequestException({
        code: 'CRM_STAGE_ROLE_NOT_UNIQUE',
        reasonCode: 'stage_role_not_unique',
        message: `Já existe um estágio com o papel "${role}" neste pipeline. Entrada, ganho, perda e handoff permitem apenas um estágio cada.`,
      });
    }
  }

  private async getStageWithManager(
    manager: EntityManager,
    ctx: RequestContext,
    id: string,
    lock = false,
  ): Promise<CrmStageEntity> {
    const stage = await manager.getRepository(CrmStageEntity).findOne({
      where: {
        id,
        tenantId: this.requireTenantId(ctx),
        workspaceId: this.requireWorkspaceId(ctx),
        deletedAt: IsNull(),
      },
      lock: lock ? { mode: 'pessimistic_write' } : undefined,
    });
    if (!stage) throw new NotFoundException('CRM stage not found.');
    await this.getPipelineWithManager(manager, ctx, stage.pipelineId, lock);
    return stage;
  }

  private async getPipelineWithManager(
    manager: EntityManager,
    ctx: RequestContext,
    id: string,
    lock = false,
  ): Promise<CrmPipelineEntity> {
    const pipeline = await manager.getRepository(CrmPipelineEntity).findOne({
      where: this.withCompanyScope(ctx, {
        id,
        tenantId: this.requireTenantId(ctx),
        workspaceId: this.requireWorkspaceId(ctx),
        deletedAt: IsNull(),
      }),
      lock: lock ? { mode: 'pessimistic_write' } : undefined,
    });
    if (!pipeline) throw new NotFoundException('CRM pipeline not found.');
    return pipeline;
  }

  private async validatePipelineStage(
    ctx: RequestContext,
    pipelineId: string,
    stageId: string,
  ): Promise<{ pipeline: CrmPipelineEntity; stage: CrmStageEntity }> {
    const [pipeline, stage] = await Promise.all([
      this.getPipeline(ctx, pipelineId),
      this.getStage(ctx, stageId),
    ]);

    if (stage.pipelineId !== pipeline.id) {
      throw new BadRequestException(
        'Stage does not belong to the selected pipeline.',
      );
    }

    return { pipeline, stage };
  }

  private async validateContactForOpportunity(
    ctx: RequestContext,
    contactId: string | null | undefined,
  ): Promise<void> {
    if (contactId === undefined || contactId === null) return;

    const tenantId = this.requireTenantId(ctx);
    const workspaceId = this.requireWorkspaceId(ctx);

    const contact = await this.contactsRepository.findOne({
      where: { id: contactId, tenantId, workspaceId },
    });

    if (!contact) {
      throw new NotFoundException('Contact not found.');
    }

    await assertLeadFlowContactCompany(
      this.contactsRepository.manager,
      ctx,
      contactId,
      true,
    );

    if (contact.status === 'archived') {
      throw new BadRequestException(
        'Archived contacts cannot be linked to CRM opportunities.',
      );
    }
  }

  private applyOpportunityStatus(
    opportunity: CrmOpportunityEntity,
    status: string,
    lostReason?: string | null,
  ): void {
    opportunity.status = status;

    if (status === 'won') {
      opportunity.wonAt = opportunity.wonAt ?? new Date();
      opportunity.lostAt = null;
      opportunity.lostReason = null;
    }

    if (status === 'lost') {
      opportunity.lostAt = opportunity.lostAt ?? new Date();
      opportunity.wonAt = null;
      opportunity.lostReason = lostReason ?? opportunity.lostReason ?? null;
    }

    if (status === 'open') {
      opportunity.wonAt = null;
      opportunity.lostAt = null;
      opportunity.lostReason = null;
    }
  }

  private markHumanBusinessContextFields(
    context: Record<string, unknown>,
    fields: string[],
    userId: string | null,
  ) {
    const existing =
      context.fieldProvenance &&
      typeof context.fieldProvenance === 'object' &&
      !Array.isArray(context.fieldProvenance)
        ? (context.fieldProvenance as Record<string, unknown>)
        : {};
    return {
      ...context,
      fieldProvenance: {
        ...existing,
        ...Object.fromEntries(
          fields.map((field) => [
            field,
            { source: 'human', userId, updatedAt: new Date().toISOString() },
          ]),
        ),
      },
    };
  }

  private toDateOrNull(value?: string | null): Date | null {
    if (!value) return null;

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('Invalid date value.');
    }

    return date;
  }

  /** Direct persisted scope for CC2F roots. Stages and child rows inherit it. */
  private companyScope(ctx: RequestContext) {
    const scope = resolveCompanyAwareScope(ctx);
    return {
      agencyClientId: scope.agencyClientId,
      companyContextId: scope.companyContextId,
      scopeKind: scope.companyContextId
        ? ('company' as const)
        : ('agency' as const),
    };
  }

  private withCompanyScope<T>(
    ctx: RequestContext,
    where: FindOptionsWhere<T>,
  ): FindOptionsWhere<T> {
    return { ...where, ...this.companyScope(ctx) } as FindOptionsWhere<T>;
  }

  /**
   * Stamps the current LeadFlow operating context into a record's metadata.
   *
   * CC2G removed the last reader of this stamp (`withClientScope`): scope now
   * comes from the persisted `agency_client_id`/`company_context_id` columns.
   * The stamp is kept because existing rows carry it and downstream consumers
   * still read `clientName`/`operatingMode` for display.
   */
  private stampContext(
    ctx: RequestContext,
    metadata: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const managed = ctx.managedContext;

    if (!managed) return { ...metadata };

    const next: Record<string, unknown> = {
      ...metadata,
      productKey: managed.productKey,
      operatingMode: managed.operatingMode,
      clientId: managed.clientId,
      managedTenantId: managed.managedTenantId,
    };

    if (managed.clientName !== undefined && managed.clientName !== null) {
      next.clientName = managed.clientName;
    }

    return next;
  }

  private requireTenantId(ctx: RequestContext): string {
    if (!ctx.tenantId) throw new BadRequestException('Missing tenant context.');
    return ctx.tenantId;
  }

  private requireWorkspaceId(ctx: RequestContext): string {
    if (!ctx.workspaceId)
      throw new BadRequestException('Missing workspace context.');
    return ctx.workspaceId;
  }

  private getUserId(ctx: RequestContext): string | null {
    return ctx.userId ?? null;
  }
}

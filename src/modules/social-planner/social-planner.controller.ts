import { ClientAreaExposed } from '../client-area/client-area.decorators';
import type { ClientAreaRequest } from '../client-area/client-area.types';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { resolveCompanyAwareScope } from '../../common/context/company-aware-scope';
import type { Response } from 'express';
import { RequestContextData } from '../../common/context/request-context.decorator';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  DangerousAction,
  PermissionsGuard,
  RequirePermission,
  RequireProductEntitlement,
} from '../permissions';
import {
  AcceptSocialCopyProposalsDto,
  ConvertSocialContentIdeaDto,
  CreateSocialCampaignDto,
  ListCommemorativeDatesQueryDto,
  RequestSocialPlanGenerationDto,
  CreateSocialCampaignTemplateDto,
  CreateSocialContentIdeaDto,
  CreateSocialContentItemDto,
  CreateSocialEditorialPillarDto,
  CreateSocialPlanDto,
  ListSocialContentIdeasQueryDto,
  ListSocialPlanContentQueryDto,
  RejectSocialCopyProposalsDto,
  RequestSocialCopyGenerationBatchDto,
  RequestSocialCopyGenerationDto,
  SocialContentBatchDto,
  UpdateSocialCampaignDto,
  UpdateSocialCampaignTemplateDto,
  UpdateSocialContentIdeaDto,
  UpdateSocialContentItemDto,
  UpdateSocialEditorialPillarDto,
  UpdateSocialPlanDto,
  UpsertSocialContentDestinationsDto,
  CreateSocialContentRevisionDto,
  UpdateSocialPlannerSettingsDto,
  UpdateSocialPublishingCadenceDto,
} from './dto';
import {
  SocialPlannerService,
  type SocialPlannerScope,
} from './services/social-planner.service';
import { SocialCampaignService } from './services/social-campaign.service';
import { SocialContentLifecycleService } from './services/social-content-lifecycle.service';
import { SocialCopyGenerationService } from './services/social-copy-generation.service';
import { SocialPlanGenerationService } from './services/social-plan-generation.service';
import { SocialPlannerSettingsService } from './services/social-planner-settings.service';
import { SocialPublishingCadenceService } from './services/social-publishing-cadence.service';
import { SocialInsightsService } from './services/social-insights.service';
import { SocialApprovalsService } from '../social-approvals/social-approvals.service';

const SOCIAL_PLANNER_VIEW_PERMISSION = 'social.planner.calendar.view.client';

const SOCIAL_PLANNER_CREATE_PERMISSION =
  'social.planner.calendar.create.manager';

const SOCIAL_PLANNER_UPDATE_PERMISSION =
  'social.planner.calendar.update.manager';

/**
 * Owner-only and explicit, already in the catalog before this etapa — so E6
 * introduces no permission and needs no permission migration.
 */
const SOCIAL_PLANNER_DELETE_PERMISSION =
  'social.planner.calendar.delete.owner_or_admin_explicit';

/**
 * Campaigns answer to `social.campaigns.*`, not to `social.planner.*`.
 *
 * Those keys already existed in the permission catalog before this etapa,
 * which is the clearest available statement that a campaign is a Social-wide
 * object the Planner happens to be the first consumer of. Creative Studio and
 * Ads will read the same rows under the same keys.
 */
const SOCIAL_CAMPAIGN_VIEW_PERMISSION = 'social.campaigns.campaign.view.client';

const SOCIAL_CAMPAIGN_CREATE_PERMISSION =
  'social.campaigns.campaign.create.manager';

const SOCIAL_CAMPAIGN_UPDATE_PERMISSION =
  'social.campaigns.campaign.update.manager';

@Controller('social/planner')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequireProductEntitlement('social')
export class SocialPlannerController {
  constructor(
    private readonly socialPlannerService: SocialPlannerService,
    private readonly socialContentLifecycleService: SocialContentLifecycleService,
    private readonly socialPlannerSettingsService: SocialPlannerSettingsService,
    private readonly socialPublishingCadenceService: SocialPublishingCadenceService,
    private readonly socialCampaignService: SocialCampaignService,
    private readonly socialCopyGenerationService: SocialCopyGenerationService,
    private readonly socialPlanGenerationService: SocialPlanGenerationService,
    private readonly socialApprovalsService: SocialApprovalsService,
    private readonly socialInsightsService: SocialInsightsService,
  ) {}

  @ClientAreaExposed('social_planner')
  @Get('plans')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  listPlans(@RequestContextData() ctx: RequestContext) {
    return this.socialPlannerService.listPlans(this.requireScope(ctx));
  }

  @ClientAreaExposed('social_planner')
  @Post('plans')
  @RequirePermission(SOCIAL_PLANNER_CREATE_PERMISSION)
  createPlan(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateSocialPlanDto,
  ) {
    return this.socialPlannerService.createPlan(
      this.requireScope(ctx),
      ctx.userId ?? null,
      dto,
    );
  }

  @ClientAreaExposed('social_planner')
  @Get('plans/:planId')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  getPlan(
    @RequestContextData() ctx: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string,
  ) {
    return this.socialPlannerService.getPlan(this.requireScope(ctx), planId);
  }

  @ClientAreaExposed('social_planner')
  @Patch('plans/:planId')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  updatePlan(
    @RequestContextData() ctx: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string,
    @Body() dto: UpdateSocialPlanDto,
  ) {
    return this.socialPlannerService.updatePlan(
      this.requireScope(ctx),
      planId,
      ctx.userId ?? null,
      dto,
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('plans/:planId/archive')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  archivePlan(
    @RequestContextData() ctx: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string,
  ) {
    return this.socialPlannerService.archivePlan(
      this.requireScope(ctx),
      planId,
      ctx.userId ?? null,
    );
  }

  /**
   * Deletes a plan and the content under it.
   *
   * Same owner-only key and same audit stamp as deleting a single content item:
   * this removes strictly more than that endpoint does, so it cannot answer to
   * anything weaker. It is refused outright when any of the plan's content has
   * a live publication — see `SocialContentLifecycleService.removePlan`.
   *
   * 204 with no body, for the reason `removeContent` gives: there is no
   * post-delete state worth returning.
   *
   * F2 (2026-11-24): exposed to the Client Area; `@DangerousAction` keeps it
   * for the company's Owner only (the guard refuses any other account role).
   */
  @ClientAreaExposed('social_planner')
  @Delete('plans/:planId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission(SOCIAL_PLANNER_DELETE_PERMISSION)
  @DangerousAction()
  async removePlan(
    @RequestContextData() ctx: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string,
    @Req() request?: ClientAreaRequest,
  ): Promise<void> {
    const client = request?.clientAreaContext;
    await this.socialContentLifecycleService.removePlan(
      this.requireScope(ctx),
      planId,
      ctx.userId ?? null,
      { onlyClientAuthored: !!client && client.accountRole !== 'client_owner' },
    );
  }

  @ClientAreaExposed('social_planner')
  @Get('calendar/content')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  listCalendarContent(@RequestContextData() ctx: RequestContext) {
    return this.socialPlannerService.listCalendarContent(
      this.requireScope(ctx),
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('calendar/content')
  @RequirePermission(SOCIAL_PLANNER_CREATE_PERMISSION)
  createCalendarContent(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateSocialContentItemDto,
  ) {
    return this.socialPlannerService.createCalendarContent(
      this.requireScope(ctx),
      ctx.userId ?? null,
      dto,
    );
  }

  @ClientAreaExposed('social_planner')
  @Get('plans/:planId/content')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  listContent(
    @RequestContextData() ctx: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string,
    @Query() query: ListSocialPlanContentQueryDto,
  ) {
    return this.socialPlannerService.listContent(
      this.requireScope(ctx),
      planId,
      /**
       * Defaulting here rather than in the service keeps the omitted-parameter
       * behaviour identical to what every existing caller already sees.
       */
      query.archived ?? 'exclude',
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('plans/:planId/content')
  @RequirePermission(SOCIAL_PLANNER_CREATE_PERMISSION)
  createContent(
    @RequestContextData() ctx: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string,
    @Body() dto: CreateSocialContentItemDto,
  ) {
    return this.socialPlannerService.createContent(
      this.requireScope(ctx),
      planId,
      ctx.userId ?? null,
      dto,
    );
  }

  /*
   * D-CA10-BE-3 — every `content/batch/...` route is declared before the
   * `content/:contentId/...` ones: Express matches in declaration order, and
   * `content/batch/archive` would otherwise reach `archiveContent` with
   * `contentId = "batch"` (400 from ParseUUIDPipe).
   */
  // ----------------------------------------------------- batch actions (E6)

  /**
   * Batch endpoints take the ids in a body and always answer 200 with a
   * per-item verdict, including when every item failed.
   *
   * A batch is not an all-or-nothing operation, so an HTTP status cannot
   * describe it: 207-style reporting in the body is the only honest answer
   * when nine items succeeded and three were refused. The alternative — one
   * request per item — is what E6 explicitly rules out, because it gives the
   * caller no control over what happened in between.
   *
   * `POST` for delete-many rather than `DELETE`: a request body on DELETE is
   * legal but is dropped by enough proxies and clients that the selection would
   * silently arrive empty.
   */
  @ClientAreaExposed('social_planner')
  @Post('content/batch/archive')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  archiveContentBatch(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: SocialContentBatchDto,
  ) {
    return this.socialContentLifecycleService.archiveMany(
      this.requireScope(ctx),
      dto.contentIds,
      ctx.userId ?? null,
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('content/batch/restore')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  restoreContentBatch(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: SocialContentBatchDto,
  ) {
    return this.socialContentLifecycleService.restoreMany(
      this.requireScope(ctx),
      dto.contentIds,
      ctx.userId ?? null,
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('content/batch/delete')
  @RequirePermission(SOCIAL_PLANNER_DELETE_PERMISSION)
  @DangerousAction()
  removeContentBatch(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: SocialContentBatchDto,
    @Req() request?: ClientAreaRequest,
  ) {
    const client = request?.clientAreaContext;
    return this.socialContentLifecycleService.removeMany(
      this.requireScope(ctx),
      dto.contentIds,
      ctx.userId ?? null,
      // F2 — below the company's Owner, the agency's pieces are refused.
      { onlyClientAuthored: !!client && client.accountRole !== 'client_owner' },
    );
  }

  /**
   * The selection fan-out of copy generation (the plan-wide one is
   * `requestCopyGenerationForPlan`, documented below).
   */
  @ClientAreaExposed('social_planner')
  @Post('content/batch/copy-generation')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  requestCopyGenerationForSelection(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: RequestSocialCopyGenerationBatchDto,
  ) {
    return this.socialCopyGenerationService.requestForSelection(
      this.requireScope(ctx),
      ctx.userId ?? null,
      dto,
    );
  }

  @ClientAreaExposed('social_planner')
  @Get('content/:contentId')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  getContent(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
  ) {
    return this.socialPlannerService.getContent(
      this.requireScope(ctx),
      contentId,
    );
  }

  @ClientAreaExposed('social_planner')
  @Patch('content/:contentId')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  updateContent(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
    @Body() dto: UpdateSocialContentItemDto,
  ) {
    return this.socialPlannerService.updateContent(
      this.requireScope(ctx),
      contentId,
      ctx.userId ?? null,
      dto,
    );
  }

  @ClientAreaExposed('social_planner')
  @Put('content/:contentId/destinations')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  replaceDestinations(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
    @Body() dto: UpsertSocialContentDestinationsDto,
  ) {
    return this.socialPlannerService.replaceDestinations(
      this.requireScope(ctx),
      contentId,
      dto,
    );
  }

  // ------------------------------------------------- lifecycle actions (E6)

  /**
   * Duplicating creates content, so it answers to the CREATE permission — the
   * same reasoning that governs converting an idea.
   */
  @ClientAreaExposed('social_planner')
  @Post('content/:contentId/duplicate')
  @RequirePermission(SOCIAL_PLANNER_CREATE_PERMISSION)
  duplicateContent(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
  ) {
    return this.socialContentLifecycleService.duplicate(
      this.requireScope(ctx),
      contentId,
      ctx.userId ?? null,
    );
  }

  /**
   * Archive and restore are the UPDATE permission, not the delete one.
   *
   * Both are fully reversible and destroy nothing: an archived item keeps every
   * field, every destination and every revision, and any manager who may edit
   * content may tidy it away and bring it back. Charging them to the owner-only
   * delete key would make routine housekeeping need an owner.
   */
  @ClientAreaExposed('social_planner')
  @Post('content/:contentId/archive')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  archiveContent(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
  ) {
    return this.socialContentLifecycleService.archive(
      this.requireScope(ctx),
      contentId,
      ctx.userId ?? null,
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('content/:contentId/restore')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  restoreContent(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
  ) {
    return this.socialContentLifecycleService.restore(
      this.requireScope(ctx),
      contentId,
      ctx.userId ?? null,
    );
  }

  /**
   * Delete answers to `social.planner.calendar.delete.owner_or_admin_explicit`,
   * which already existed in the catalog as owner-only and explicit — so this
   * etapa adds no permission and no permission migration.
   *
   * 204 with no body: there is no post-delete state worth returning, and
   * echoing the soft-deleted row would invite a caller to keep using it.
   *
   * F2 (2026-11-24): exposed to the Client Area, Owner only (Danger Zone).
   */
  @ClientAreaExposed('social_planner')
  @Delete('content/:contentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission(SOCIAL_PLANNER_DELETE_PERMISSION)
  @DangerousAction()
  async removeContent(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
  ): Promise<void> {
    await this.socialContentLifecycleService.remove(
      this.requireScope(ctx),
      contentId,
      ctx.userId ?? null,
    );
  }

  /**
   * The Calendar creates a real content id before opening the editorial
   * screen. If the operator cancels before scheduling, discard that transient
   * draft instead of leaving a soft-deleted row behind. This route cannot
   * remove a publication: the lifecycle service requires its guard to report
   * no publication before the hard delete is attempted.
   *
   * F2 (2026-11-24): exposed to the Client Area, Owner only (Danger Zone).
   */
  @ClientAreaExposed('social_planner')
  @Delete('content/:contentId/discard')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission(SOCIAL_PLANNER_DELETE_PERMISSION)
  @DangerousAction()
  async discardContent(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
  ): Promise<void> {
    await this.socialContentLifecycleService.discard(
      this.requireScope(ctx),
      contentId,
    );
  }

  /**
   * The plan's content as CSV.
   *
   * `VIEW` permission: the export contains exactly the columns the Planning
   * table already shows to the same reader, so requiring more than reading
   * would be theatre. What keeps it safe is what the serializer leaves out and
   * neutralizes, not a stricter key.
   */
  @ClientAreaExposed('social_planner')
  @Get('plans/:planId/content/export')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  async exportPlanContent(
    @RequestContextData() ctx: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string,
    @Query() query: ListSocialPlanContentQueryDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<string> {
    const csv = await this.socialContentLifecycleService.exportPlanContentCsv(
      this.requireScope(ctx),
      planId,
      query.archived ?? 'exclude',
    );

    response.setHeader('Content-Type', 'text/csv; charset=utf-8');
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="social-planner-content-${planId}.csv"`,
    );

    return csv;
  }

  @ClientAreaExposed('social_planner')
  @Get('content/:contentId/revisions')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  listRevisions(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
  ) {
    return this.socialPlannerService.listRevisions(
      this.requireScope(ctx),
      contentId,
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('content/:contentId/revisions')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  createRevision(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
    @Body() dto: CreateSocialContentRevisionDto,
  ) {
    return this.socialPlannerService.createRevision(
      this.requireScope(ctx),
      contentId,
      ctx.userId ?? null,
      dto,
    );
  }

  /** The Planner owns the revision; Approvals receives only its immutable identity. */
  @Post('content/:contentId/revisions/:revisionId/send-for-approval')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  sendRevisionForApproval(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
    @Param('revisionId', ParseUUIDPipe) revisionId: string,
  ) {
    return this.socialApprovalsService.create(
      resolveCompanyAwareScope(ctx),
      ctx.userId,
      {
        subjectType: 'planner_content_revision',
        subjectId: contentId,
        subjectRevisionId: revisionId,
      },
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('content/:contentId/revisions/:revisionId/restore')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  restoreRevision(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
    @Param('revisionId', ParseUUIDPipe) revisionId: string,
  ) {
    return this.socialPlannerService.restoreRevision(
      this.requireScope(ctx),
      contentId,
      revisionId,
      ctx.userId ?? null,
    );
  }

  // ------------------------------------------------------- copy generation

  /**
   * Availability does not depend on an existing content item. The plan-create
   * dialog calls this before offering a paid generation path.
   */
  @ClientAreaExposed('social_planner')
  @Get('generation-availability')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  copyGenerationAvailability() {
    return this.socialCopyGenerationService.availability();
  }

  /**
   * Generation requests are writes, so they answer to the update permission
   * rather than a new AI-specific key: the effect an operator is authorized for
   * is "change the editorial text of this content", and generation is one way to
   * propose that. Adding a key would also mean a permission migration and a role
   * matrix change for no distinct capability.
   *
   * Reading runs and proposals answers to the view permission, like every other
   * read in this controller.
   */
  @ClientAreaExposed('social_planner')
  @Get('content/:contentId/copy-generation')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  listCopyGeneration(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
  ) {
    return this.socialCopyGenerationService.listForContent(
      this.requireScope(ctx),
      contentId,
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('content/:contentId/copy-generation')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  requestCopyGeneration(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
    @Body() dto: RequestSocialCopyGenerationDto,
  ) {
    return this.socialCopyGenerationService.requestForContent(
      this.requireScope(ctx),
      contentId,
      ctx.userId ?? null,
      dto,
    );
  }

  /**
   * Accepting is what actually changes content, so it is its own route and its
   * own explicit call. E8 forbids overwriting copy without confirmation, and a
   * contract where generation and application were the same request could not
   * express that.
   */
  @ClientAreaExposed('social_planner')
  @Post('content/:contentId/copy-generation/accept')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  acceptCopyProposals(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
    @Body() dto: AcceptSocialCopyProposalsDto,
  ) {
    return this.socialCopyGenerationService.acceptProposals(
      this.requireScope(ctx),
      contentId,
      ctx.userId ?? null,
      dto,
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('content/:contentId/copy-generation/reject')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  rejectCopyProposals(
    @RequestContextData() ctx: RequestContext,
    @Param('contentId', ParseUUIDPipe) contentId: string,
    @Body() dto: RejectSocialCopyProposalsDto,
  ) {
    return this.socialCopyGenerationService.rejectProposals(
      this.requireScope(ctx),
      contentId,
      ctx.userId ?? null,
      dto.proposalIds,
    );
  }

  @ClientAreaExposed('social_planner')
  @Get('copy-generation/:runId')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  getCopyGenerationRun(
    @RequestContextData() ctx: RequestContext,
    @Param('runId', ParseUUIDPipe) runId: string,
  ) {
    return this.socialCopyGenerationService.getRun(
      this.requireScope(ctx),
      runId,
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('copy-generation/:runId/cancel')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  cancelCopyGenerationRun(
    @RequestContextData() ctx: RequestContext,
    @Param('runId', ParseUUIDPipe) runId: string,
  ) {
    return this.socialCopyGenerationService.cancelRun(
      this.requireScope(ctx),
      runId,
    );
  }

  /**
   * The two fan-out entry points E8 asks for: the selection menu and the
   * plan-wide toolbar action. Both return the per-item partial result rather
   * than a single status, so a request where four of twenty items were already
   * running reports exactly that.
   */
  @ClientAreaExposed('social_planner')
  @Post('plans/:planId/copy-generation')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  requestCopyGenerationForPlan(
    @RequestContextData() ctx: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string,
    @Body() dto: RequestSocialCopyGenerationDto,
  ) {
    return this.socialCopyGenerationService.requestForPlan(
      this.requireScope(ctx),
      planId,
      ctx.userId ?? null,
      dto,
    );
  }

  // --------------------------------------------------------- plan generation

  /**
   * The commemorative dates offered by the "Novo plano" modal.
   *
   * A GET with the period as query parameters, because a rule-based catalog has
   * no dates until it is given one: "Carnaval" is a rule about a year, not a
   * date. Country and business mode default to what the Brand Kit and the
   * client's LeadFlow settings already declare.
   */
  /**
   * Social Overview insights: trending searches (day/week/month), niche news,
   * the news ticker and the next commemorative dates. Public feeds read and
   * cached server-side; the agency reads as Marketing, a client by its
   * Business Mode. Agency surface only: exposing it to the Client Area is a
   * deliberate boundary change (CA7/CA10 specs) for when that UI exists.
   */
  @Get('insights')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  getInsights(@RequestContextData() ctx: RequestContext) {
    return this.socialInsightsService.getInsights(this.requireScope(ctx));
  }

  @ClientAreaExposed('social_planner')
  @Get('commemorative-dates')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  listCommemorativeDates(
    @RequestContextData() ctx: RequestContext,
    @Query() query: ListCommemorativeDatesQueryDto,
  ) {
    return this.socialPlanGenerationService.listCommemorativeDates(
      this.requireScope(ctx),
      query,
    );
  }

  /**
   * Builds the plan's editorial grid with the model.
   *
   * Answers on the create permission, not the update one: this creates content
   * items. It is also the only generation endpoint that returns its result
   * directly rather than a run id — one provider call the operator waits for,
   * not a queue. See `SocialPlanGenerationService` for why.
   */
  @ClientAreaExposed('social_planner')
  @Post('plans/:planId/generate')
  @RequirePermission(SOCIAL_PLANNER_CREATE_PERMISSION)
  generatePlan(
    @RequestContextData() ctx: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string,
    @Body() dto: RequestSocialPlanGenerationDto,
  ) {
    return this.socialPlanGenerationService.generatePlan(
      this.requireScope(ctx),
      planId,
      ctx.userId ?? null,
      dto,
    );
  }

  // -------------------------------------------------------------- campaigns

  @ClientAreaExposed('social_planner')
  @Get('campaign-templates')
  @RequirePermission(SOCIAL_CAMPAIGN_VIEW_PERMISSION)
  listCampaignTemplates(@RequestContextData() ctx: RequestContext) {
    return this.socialCampaignService.listCampaignTemplates(
      this.requireScope(ctx),
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('campaign-templates')
  @RequirePermission(SOCIAL_CAMPAIGN_CREATE_PERMISSION)
  createCampaignTemplate(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateSocialCampaignTemplateDto,
  ) {
    return this.socialCampaignService.createCampaignTemplate(
      this.requireScope(ctx),
      ctx.userId ?? null,
      dto,
    );
  }

  @ClientAreaExposed('social_planner')
  @Patch('campaign-templates/:templateId')
  @RequirePermission(SOCIAL_CAMPAIGN_UPDATE_PERMISSION)
  updateCampaignTemplate(
    @RequestContextData() ctx: RequestContext,
    @Param('templateId', ParseUUIDPipe) templateId: string,
    @Body() dto: UpdateSocialCampaignTemplateDto,
  ) {
    return this.socialCampaignService.updateCampaignTemplate(
      this.requireScope(ctx),
      templateId,
      ctx.userId ?? null,
      dto,
    );
  }

  @ClientAreaExposed('social_planner')
  @Get('campaigns')
  @RequirePermission(SOCIAL_CAMPAIGN_VIEW_PERMISSION)
  listCampaigns(@RequestContextData() ctx: RequestContext) {
    return this.socialCampaignService.listCampaigns(this.requireScope(ctx));
  }

  @ClientAreaExposed('social_planner')
  @Post('campaigns')
  @RequirePermission(SOCIAL_CAMPAIGN_CREATE_PERMISSION)
  createCampaign(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateSocialCampaignDto,
  ) {
    return this.socialCampaignService.createCampaign(
      this.requireScope(ctx),
      ctx.userId ?? null,
      dto,
    );
  }

  @ClientAreaExposed('social_planner')
  @Patch('campaigns/:campaignId')
  @RequirePermission(SOCIAL_CAMPAIGN_UPDATE_PERMISSION)
  updateCampaign(
    @RequestContextData() ctx: RequestContext,
    @Param('campaignId', ParseUUIDPipe) campaignId: string,
    @Body() dto: UpdateSocialCampaignDto,
  ) {
    return this.socialCampaignService.updateCampaign(
      this.requireScope(ctx),
      campaignId,
      ctx.userId ?? null,
      dto,
    );
  }

  // ---------------------------------------------------------------- pillars

  @ClientAreaExposed('social_planner')
  @Get('pillars')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  listPillars(@RequestContextData() ctx: RequestContext) {
    return this.socialCampaignService.listPillars(this.requireScope(ctx));
  }

  @ClientAreaExposed('social_planner')
  @Post('pillars')
  @RequirePermission(SOCIAL_PLANNER_CREATE_PERMISSION)
  createPillar(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateSocialEditorialPillarDto,
  ) {
    return this.socialCampaignService.createPillar(
      this.requireScope(ctx),
      ctx.userId ?? null,
      dto,
    );
  }

  @ClientAreaExposed('social_planner')
  @Patch('pillars/:pillarId')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  updatePillar(
    @RequestContextData() ctx: RequestContext,
    @Param('pillarId', ParseUUIDPipe) pillarId: string,
    @Body() dto: UpdateSocialEditorialPillarDto,
  ) {
    return this.socialCampaignService.updatePillar(
      this.requireScope(ctx),
      pillarId,
      ctx.userId ?? null,
      dto,
    );
  }

  /**
   * Declared before `plans/:planId` would otherwise be reachable is not a
   * concern here: this path is `plans/:planId/pillar-coverage`, which is
   * strictly longer and cannot be shadowed by the single-segment route.
   */
  @ClientAreaExposed('social_planner')
  @Get('plans/:planId/pillar-coverage')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  getPillarCoverage(
    @RequestContextData() ctx: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string,
  ) {
    return this.socialCampaignService.getPillarCoverage(
      this.requireScope(ctx),
      planId,
    );
  }

  // ---------------------------------------------------------------- backlog

  @ClientAreaExposed('social_planner')
  @Get('ideas')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  listIdeas(
    @RequestContextData() ctx: RequestContext,
    @Query() query: ListSocialContentIdeasQueryDto,
  ) {
    return this.socialCampaignService.listIdeas(
      this.requireScope(ctx),
      query.status,
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('ideas')
  @RequirePermission(SOCIAL_PLANNER_CREATE_PERMISSION)
  createIdea(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateSocialContentIdeaDto,
  ) {
    return this.socialCampaignService.createIdea(
      this.requireScope(ctx),
      ctx.userId ?? null,
      dto,
    );
  }

  @ClientAreaExposed('social_planner')
  @Patch('ideas/:ideaId')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  updateIdea(
    @RequestContextData() ctx: RequestContext,
    @Param('ideaId', ParseUUIDPipe) ideaId: string,
    @Body() dto: UpdateSocialContentIdeaDto,
  ) {
    return this.socialCampaignService.updateIdea(
      this.requireScope(ctx),
      ideaId,
      ctx.userId ?? null,
      dto,
    );
  }

  @ClientAreaExposed('social_planner')
  @Post('ideas/:ideaId/discard')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  discardIdea(
    @RequestContextData() ctx: RequestContext,
    @Param('ideaId', ParseUUIDPipe) ideaId: string,
  ) {
    return this.socialCampaignService.discardIdea(
      this.requireScope(ctx),
      ideaId,
      ctx.userId ?? null,
    );
  }

  /**
   * Conversion creates planned content, so it requires the CREATE permission
   * rather than the update one that governs editing the idea itself.
   */
  @ClientAreaExposed('social_planner')
  @Post('ideas/:ideaId/convert')
  @RequirePermission(SOCIAL_PLANNER_CREATE_PERMISSION)
  convertIdea(
    @RequestContextData() ctx: RequestContext,
    @Param('ideaId', ParseUUIDPipe) ideaId: string,
    @Body() dto: ConvertSocialContentIdeaDto,
  ) {
    return this.socialCampaignService.convertIdea(
      this.requireScope(ctx),
      ideaId,
      ctx.userId ?? null,
      dto,
    );
  }

  /**
   * Scope comes only from server-resolved request context.
   * The request body cannot select tenant/workspace/client ownership.
   */
  private requireScope(ctx: RequestContext): SocialPlannerScope {
    return resolveCompanyAwareScope(ctx);
  }

  @ClientAreaExposed('social_planner')
  @Get('settings')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  getSettings(@RequestContextData() ctx: RequestContext) {
    return this.socialPlannerSettingsService.getSettings(
      this.requireScope(ctx),
    );
  }

  @ClientAreaExposed('social_planner')
  @Patch('settings')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  updateSettings(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: UpdateSocialPlannerSettingsDto,
  ) {
    return this.socialPlannerSettingsService.updateSettings(
      this.requireScope(ctx),
      ctx.userId ?? null,
      dto,
    );
  }

  @ClientAreaExposed('social_planner')
  @Get('cadence')
  @RequirePermission(SOCIAL_PLANNER_VIEW_PERMISSION)
  getCadence(@RequestContextData() ctx: RequestContext) {
    return this.socialPublishingCadenceService.getCadence(
      this.requireScope(ctx),
    );
  }

  @ClientAreaExposed('social_planner')
  @Patch('cadence')
  @RequirePermission(SOCIAL_PLANNER_UPDATE_PERMISSION)
  updateCadence(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: UpdateSocialPublishingCadenceDto,
  ) {
    return this.socialPublishingCadenceService.updateCadence(
      this.requireScope(ctx),
      ctx.userId ?? null,
      dto,
    );
  }
}

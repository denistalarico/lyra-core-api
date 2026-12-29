import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import { resolveCompanyAwareScope } from '../../common/context/company-aware-scope';
import type { RequestContext } from '../../common/context/request-context.interface';
import { projectAgencyPermissions } from '../client-area/client-area-agency-permission-projection';
import { toCompanyAwareScope } from '../client-area/client-area-scope';
import type {
  ClientAreaContext,
  ClientAreaModuleKey,
} from '../client-area/client-area.types';
import { LeadFlowAgendaService } from '../leadflow-agenda/leadflow-agenda.service';
import {
  LeadFlowOperationsActionAccessService,
  type LeadFlowActionRequirement,
} from '../leadflow-agents/services/leadflow-operations-action-access.service';
import { agentScopeIssue } from '../leadflow-agents/services/leadflow-operations-action-domain';
import {
  LeadFlowOperationsActionService,
  type LeadFlowActionSurface,
} from '../leadflow-agents/services/leadflow-operations-action.service';
import { LeadFlowAgentService } from '../leadflow-agents/services/leadflow-agent.service';
import { OrionConfigService } from '../orion/orion-config.service';
import type { OrionDraft, OrionProposal } from '../orion/orion.types';
import { zonedInstant } from '../orion/tools/orion-period';
import type { OrionAccess } from '../orion/tools/orion-tool-access.service';
import { PlatformPermissionService } from '../permissions/services/platform-permission.service';
import type { ListTasksQueryDto } from '../projects/dto';
import { TaskStatus } from '../projects/enums';
import {
  canSee,
  clientAreaFollowsOnly,
  followsOnly,
} from '../projects/client-area/project-visibility';
import type { ProjectRequestContext } from '../projects/client-area/projects-client-area.context';
import { TasksCrudService } from '../projects/services/tasks-crud.service';
import { ApprovalClientReviewService } from '../social-approvals/approval-client-review.service';
import { ClientApprovalBoardService } from '../social-approvals/client/client-approval-board.service';
import { clientFeedbackTargets } from '../social-approvals/client/client-approval-board.view';
import {
  isClientMade,
  isCurrentContentApproved,
} from '../social-approvals/client-content';
import { SocialApprovalFeedbackService } from '../social-approvals/social-approval-feedback.service';
import { DestinationCreativeService } from '../social-organic/publication/destination-creative.service';
import { SocialPublicationService } from '../social-organic/publication/social-publication.service';
import { SocialPlannerApprovalsService } from '../social-planner-approvals/social-planner-approvals.service';
import { SocialContentItemEntity } from '../social-planner/entities';
import { SocialPlannerService } from '../social-planner/services/social-planner.service';
import {
  OrionAssistantDataService,
  resolveAgentScope,
  type OrionAgentScope,
} from './orion-assistant-data.service';
import type { OrionWorkArgs, OrionWorkIntent } from './orion-work-rules';
import {
  CHANNEL_NAMES,
  cardIssues,
  contentShape,
  dayOf,
  editDraft,
  missingFields,
  momentOf,
  parseDay,
  shortDay,
  timeOf,
  toWorkProposal,
  type OrionWorkPayload,
  type OrionWorkRow,
} from './orion-work-view';

/**
 * The screen's route each action stands in for (D20): its permission and its
 * Client Area exposure. Approvals are the company's own decision.
 */
const ROUTES = {
  create_task: {
    product: 'projects',
    module: 'agency_projects',
    method: 'POST',
    routePath: '/agency/projects/tasks',
    key: 'agency.tasks.task.create.assigned',
    anyOf: ['agency.tasks.task.create.assigned'],
  },
  complete_task: {
    product: 'projects',
    module: 'agency_projects',
    method: 'PATCH',
    routePath: '/agency/projects/tasks/:id',
    param: 'id',
    key: 'agency.tasks.task.update.assigned',
    anyOf: [
      'agency.tasks.task.update.assigned',
      'agency.tasks.task.manage.department',
    ],
  },
  reschedule_appointment: {
    product: 'leadflow',
    module: 'leadflow_appointments',
    method: 'PATCH',
    routePath: '/leadflow/agenda/v1/appointments/:id',
    param: 'id',
    key: 'leadflow.appointments.item.update.client',
    anyOf: [
      'leadflow.appointments.item.update.assigned',
      'leadflow.appointments.item.update.client',
    ],
  },
  create_content: {
    product: 'social',
    module: 'social_planner',
    method: 'POST',
    routePath: '/social/planner/calendar/content',
    key: 'social.planner.calendar.create.manager',
    anyOf: ['social.planner.calendar.create.manager'],
  },
  send_for_approval: {
    product: 'social',
    module: 'social_planner',
    method: 'POST',
    routePath: '/social/planner/content/:contentId/send-for-approval',
    param: 'contentId',
    key: 'social.planner.calendar.update.manager',
    anyOf: ['social.planner.calendar.update.manager'],
  },
  schedule_publication: {
    product: 'social',
    module: 'social_planner',
    method: 'POST',
    routePath: '/social/publishing/publications',
    key: 'social.publishing.publication.create.manager',
    anyOf: ['social.publishing.publication.create.manager'],
  },
} as const satisfies Partial<
  Record<
    OrionWorkIntent,
    {
      product: string;
      module: ClientAreaModuleKey;
      method: 'POST' | 'PATCH';
      routePath: string;
      param?: string;
      key: string;
      anyOf: readonly string[];
    }
  >
>;

type Routed = keyof typeof ROUTES;
const isRouted = (intent: OrionWorkIntent): intent is Routed =>
  intent in ROUTES;

export type OrionWorkPermission = 'ok' | 'denied' | 'inactive' | 'unsupported';

/** Why a sentence did not become a card. */
export type OrionWorkProblem =
  | { kind: 'ask' }
  | { kind: 'not_found'; term: string }
  | { kind: 'ambiguous'; names: string[] }
  | { kind: 'denied' }
  | { kind: 'not_my_area' }
  | { kind: 'text'; text: string };

export type OrionWorkRun = {
  access: OrionAccess;
  ctx: RequestContext;
  surface: LeadFlowActionSurface;
  agent?: OrionAgentScope;
  requestText: string;
  requestKey: string;
};

type Resolved = OrionWorkPayload | { problem: OrionWorkProblem };

/** A refusal whose effect on the card has to outlive the failed click. */
class Refused extends Error {
  constructor(
    readonly change: Pick<OrionWorkPayload, 'issues' | 'scheduled'>,
    readonly reason: unknown,
  ) {
    super('refused');
  }
}

const ROUND_CHANGED =
  'A peça mudou depois deste cartão. Confira a versão nova e peça de novo.';

const COLUMNS = `id, surface, agent_id AS "agentId", intent, status, payload, result, revision`;
const OWNED = `tenant_id = $1 AND workspace_id = $2 AND agency_client_id IS NOT DISTINCT FROM $3::uuid AND company_context_id IS NOT DISTINCT FROM $4::uuid AND user_id = $5`;

/** English or coded refusals of the domain, in the person's words. */
const DOMAIN_TEXT: Record<string, string> = {
  publication_content_not_approved:
    'A peça ainda não foi aprovada, ou mudou depois da aprovação.',
  'Esta peça não aguarda mais esta ação.':
    'Esta peça não aguarda mais esta ação.',
};

const fold = (value: string) =>
  value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

const userIdOf = (access: OrionAccess) =>
  access.kind === 'client_area'
    ? access.context.userId
    : access.permission.userId;

const not = (problem: OrionWorkProblem) => ({ problem });

/**
 * F10 (D18–D24) — tasks, appointments, Planner pieces and approvals by chat.
 * A sentence becomes a row in `orion_work_actions`; the click runs the very
 * services of the screen, after proving the person's permission again. No
 * media ever passes here: the screen uploads it to the piece it created.
 */
@Injectable()
export class OrionWorkService {
  private readonly logger = new Logger(OrionWorkService.name);

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly data: OrionAssistantDataService,
    private readonly permissions: PlatformPermissionService,
    private readonly routeAccess: LeadFlowOperationsActionAccessService,
    private readonly actions: LeadFlowOperationsActionService,
    private readonly agents: LeadFlowAgentService,
    private readonly config: OrionConfigService,
    private readonly tasks: TasksCrudService,
    private readonly agenda: LeadFlowAgendaService,
    private readonly planner: SocialPlannerService,
    private readonly plannerApprovals: SocialPlannerApprovalsService,
    private readonly publications: SocialPublicationService,
    private readonly creatives: DestinationCreativeService,
    private readonly board: ClientApprovalBoardService,
    private readonly review: ApprovalClientReviewService,
    private readonly feedback: SocialApprovalFeedbackService,
  ) {}

  view(row: OrionWorkRow): OrionProposal {
    return toWorkProposal(row, this.config.timeZone);
  }

  /** Whether the person may do this at all, before any record or model. */
  async permission(
    access: OrionAccess,
    ctx: RequestContext,
    intent: OrionWorkIntent,
  ): Promise<OrionWorkPermission> {
    if (!isRouted(intent)) {
      if (access.kind === 'agency') return 'unsupported';
      const module = await this.data.clientPermission(
        access.context,
        'approvals',
      );
      if (module !== 'ok') return module;
      return access.context.permissions.has('client_area.approvals.decide')
        ? 'ok'
        : 'denied';
    }
    const route = ROUTES[intent];
    if (access.kind === 'agency') {
      if (ctx.moduleAccess?.[route.product] === null) return 'denied';
      for (const key of route.anyOf)
        if (await this.permissions.can(access.permission, key)) return 'ok';
      return 'denied';
    }
    const own = await this.data.clientPermission(access.context, route.module);
    if (own !== 'ok') return own;
    const { memberAccess, accountRole, responsibilities } = access.context;
    return projectAgencyPermissions(
      route.module,
      memberAccess![route.module].level,
      accountRole,
      responsibilities,
    ).some(
      (grant) =>
        grant.key === route.key && grant.methods.includes(route.method),
    )
      ? 'ok'
      : 'denied';
  }

  async findByKey(
    ctx: RequestContext,
    access: OrionAccess,
    requestKey: string,
  ): Promise<OrionWorkRow | null> {
    const [row] = await this.dataSource.query<OrionWorkRow[]>(
      `SELECT ${COLUMNS} FROM orion_work_actions WHERE ${OWNED} AND request_key = $6`,
      [...this.owner(ctx, access), requestKey],
    );
    return row ?? null;
  }

  async list(
    ctx: RequestContext,
    access: OrionAccess,
    ids: string[],
  ): Promise<OrionWorkRow[]> {
    if (!ids.length) return [];
    return this.dataSource.query<OrionWorkRow[]>(
      `SELECT ${COLUMNS} FROM orion_work_actions WHERE ${OWNED} AND id = ANY($6::uuid[])`,
      [...this.owner(ctx, access), ids],
    );
  }

  async propose(
    run: OrionWorkRun,
    intent: OrionWorkIntent,
    args: OrionWorkArgs,
  ): Promise<{ row: OrionWorkRow } | { problem: OrionWorkProblem }> {
    const payload = await this.resolve(run, intent, args);
    if ('problem' in payload) return payload;
    const scope = this.owner(run.ctx, run.access);
    await this.dataSource.query(
      `INSERT INTO orion_work_actions
         (tenant_id, workspace_id, agency_client_id, company_context_id, user_id, request_key, surface, agent_id, intent, request_text, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (tenant_id, workspace_id, user_id, request_key) DO NOTHING`,
      [
        ...scope,
        run.requestKey,
        run.surface,
        run.agent?.id ?? null,
        intent,
        run.requestText,
        JSON.stringify(payload),
      ],
    );
    const row = await this.findByKey(run.ctx, run.access, run.requestKey);
    return row ? { row } : not({ kind: 'ask' });
  }

  /** The click: the row is locked, so a double click runs once. */
  async confirm(
    access: OrionAccess,
    ctx: RequestContext,
    id: string,
    expectedRevision: number,
    edits?: OrionDraft,
  ): Promise<OrionWorkRow> {
    return this.locked(
      access,
      ctx,
      id,
      expectedRevision,
      'confirmed',
      async (row, manager) => {
        if ((await this.permission(access, ctx, row.intent)) !== 'ok')
          throw new ForbiddenException('Insufficient permission.');
        // After a partial publication the card's day and time are settled.
        const draft = row.payload.scheduled
          ? row.payload.draft
          : editDraft(row.intent, row.payload.draft, edits);
        const payload = { ...row.payload, draft };
        const missing = missingFields(row.intent, draft);
        if (missing.length)
          throw new BadRequestException({
            code: 'orion_action_incomplete',
            message: 'Complete os campos marcados no cartão.',
            missing,
          });
        const issues = cardIssues(row.intent, payload, this.config.timeZone);
        if (issues.length) throw this.rejected(issues);
        let result: NonNullable<OrionProposal['result']>;
        try {
          result = await this.execute(access, ctx, { ...row, payload });
        } catch (error) {
          if (!(error instanceof Refused))
            throw this.domainError(row.intent, error);
          // Committed with the card still pending; the click then fails.
          await manager.query(
            `UPDATE orion_work_actions
               SET payload = $2, revision = revision + 1
             WHERE id = $1`,
            [id, JSON.stringify({ ...payload, ...error.change })],
          );
          return this.domainError(row.intent, error.reason) as Error;
        }
        await manager.query(
          `UPDATE orion_work_actions
             SET status = 'confirmed', payload = $2, result = $3, revision = revision + 1, confirmed_at = now()
           WHERE id = $1`,
          [id, JSON.stringify(payload), JSON.stringify(result)],
        );
      },
    );
  }

  async cancel(
    access: OrionAccess,
    ctx: RequestContext,
    id: string,
    expectedRevision: number,
  ): Promise<OrionWorkRow> {
    return this.locked(
      access,
      ctx,
      id,
      expectedRevision,
      'cancelled',
      async (row, manager) => {
        await this.assertVisible(access, ctx, row);
        await manager.query(
          `UPDATE orion_work_actions
             SET status = 'cancelled', revision = revision + 1, cancelled_at = now()
           WHERE id = $1`,
          [id],
        );
      },
    );
  }

  /**
   * Whether a stored card may still be shown: the action's permission and the
   * record it names, as they are now.
   */
  async visible(
    access: OrionAccess,
    ctx: RequestContext,
    row: OrionWorkRow,
  ): Promise<boolean> {
    if ((await this.permission(access, ctx, row.intent)) !== 'ok') return false;
    try {
      await this.assertRecord(access, ctx, row);
      return true;
    } catch (error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof NotFoundException
      )
        return false;
      throw error;
    }
  }

  private async assertVisible(
    access: OrionAccess,
    ctx: RequestContext,
    row: OrionWorkRow,
  ): Promise<void> {
    if (!(await this.visible(access, ctx, row)))
      throw new ForbiddenException('Insufficient permission.');
  }

  private async assertRecord(
    access: OrionAccess,
    ctx: RequestContext,
    { id, intent, status, payload, agentId }: OrionWorkRow,
  ): Promise<void> {
    // What a creation made carries the row's id; before it, there is nothing.
    const created = intent === 'create_task' || intent === 'create_content';
    if (created && status !== 'confirmed') return;
    const recordId = created ? id : payload.targetId!;
    if (isRouted(intent) && !created)
      await this.allows(access, intent, recordId);
    switch (intent) {
      case 'create_task':
      case 'complete_task':
        await this.assertTask(access, ctx, recordId);
        return;
      case 'reschedule_appointment': {
        const item = await this.agenda.getAppointment(ctx, recordId);
        if (agentId) await this.assertAgentReach(ctx, agentId, item.contactId);
        return;
      }
      case 'create_content':
      case 'send_for_approval':
      case 'schedule_publication':
        await this.planner.getContent(resolveCompanyAwareScope(ctx), recordId);
        return;
      case 'approve':
      case 'request_changes':
        if (access.kind !== 'client_area')
          throw new ForbiddenException('Only the company decides.');
        await this.board.piece(
          toCompanyAwareScope(access.context),
          recordId,
          this.reader(access.context),
        );
    }
  }

  private async assertTask(
    access: OrionAccess,
    ctx: RequestContext,
    taskId: string,
  ): Promise<void> {
    const context = this.taskContext(access, ctx);
    if (
      followsOnly(context) &&
      !(await canSee(
        (sql, params) => this.dataSource.query(sql, params),
        context,
        'task',
        taskId,
      ))
    )
      throw new NotFoundException('Task not found');
    await this.tasks.findOne(context, taskId);
  }

  private async assertAgentReach(
    ctx: RequestContext,
    agentId: string,
    contactId: string | null | undefined,
  ): Promise<void> {
    const agent = await resolveAgentScope(this.agents, ctx, agentId);
    const reach = await this.agentContacts(
      ctx,
      agent,
      contactId ? [contactId] : [],
    );
    if (!reach?.has(contactId ?? ''))
      throw new ForbiddenException('Outside the agent scope.');
  }

  private owner(ctx: RequestContext, access: OrionAccess) {
    const scope = resolveCompanyAwareScope(ctx);
    return [
      scope.tenantId,
      scope.workspaceId,
      scope.agencyClientId,
      scope.companyContextId,
      userIdOf(access),
    ];
  }

  private async locked(
    access: OrionAccess,
    ctx: RequestContext,
    id: string,
    expectedRevision: number,
    /** The status this click leads to: repeating it changes nothing. */
    outcome: OrionWorkRow['status'],
    /** Returns what to throw once its writes are committed. */
    work: (row: OrionWorkRow, manager: EntityManager) => Promise<Error | void>,
  ): Promise<OrionWorkRow> {
    const params = [...this.owner(ctx, access), id];
    const select = `SELECT ${COLUMNS} FROM orion_work_actions WHERE ${OWNED} AND id = $6`;
    const done = await this.dataSource.transaction(async (manager) => {
      const [row] = await manager.query<OrionWorkRow[]>(
        `${select} FOR UPDATE`,
        params,
      );
      if (row?.status === outcome) {
        // A repeat hands the card out again: only to who may still see it.
        await this.assertVisible(access, ctx, row);
        return { row };
      }
      if (
        row?.status !== 'pending_confirmation' ||
        row.revision !== expectedRevision
      )
        throw new ConflictException('The proposal is no longer pending.');
      const refusal = await work(row, manager);
      const [next] = await manager.query<OrionWorkRow[]>(select, params);
      return { row: next, refusal };
    });
    if (done.refusal) throw done.refusal;
    return done.row;
  }

  private rejected(issues: string[]) {
    return new BadRequestException({
      code: 'orion_action_rejected',
      message:
        'Não consegui executar. Confira na tela do item antes de tentar de novo.',
      validationIssues: issues,
    });
  }

  /** Permission and missing records keep their kind; refusals are explained. */
  private domainError(intent: OrionWorkIntent, error: unknown): unknown {
    if (
      !(error instanceof ConflictException) &&
      !(error instanceof BadRequestException)
    )
      return error;
    const body = error.getResponse() as
      | string
      | { code?: string; message?: unknown };
    const message = typeof body === 'string' ? body : String(body.message);
    const code = typeof body === 'string' ? undefined : body.code;
    if (code?.startsWith('orion_')) return error;
    // Class and code only: messages may carry data.
    this.logger.warn(
      `orion work refused intent=${intent} code=${code ?? 'none'}`,
    );
    return this.rejected([
      DOMAIN_TEXT[message] ??
        (code?.startsWith('approval_')
          ? message
          : 'A operação não foi aceita. Confira na tela do item.'),
    ]);
  }

  // ---------------------------------------------------------------- resolve

  private async resolve(
    run: OrionWorkRun,
    intent: OrionWorkIntent,
    args: OrionWorkArgs,
  ): Promise<Resolved> {
    switch (intent) {
      case 'create_task':
        return {
          draft: compact({
            title: args.title?.slice(0, 180),
            plannedDate: args.plannedDate,
          }),
        };
      case 'create_content':
        return {
          draft: compact({
            title: args.title?.slice(0, 180),
            caption: args.caption,
            channels: args.channels,
            format: args.format,
            plannedDate: args.plannedDate,
            plannedTime: args.plannedTime,
          }),
        };
      case 'complete_task':
        return this.resolveTask(run, args);
      case 'reschedule_appointment':
        return this.resolveAppointment(run, args);
      case 'send_for_approval':
      case 'schedule_publication':
        return this.resolveContent(run, intent, args);
      case 'approve':
      case 'request_changes':
        return this.resolvePiece(run, intent, args);
    }
  }

  /** The person may act on this very record, as on its screen. */
  private async allows(
    access: OrionAccess,
    intent: Routed,
    id: string | null,
  ): Promise<void> {
    const route = ROUTES[intent];
    const params: Record<string, string> =
      id && 'param' in route ? { [route.param]: id } : {};
    const base = {
      method: route.method,
      routePath: route.routePath,
      params,
    };
    const requirement: LeadFlowActionRequirement = {
      agency: { ...base, anyOf: route.anyOf },
      clientArea: { ...base, module: route.module, key: route.key },
    };
    await this.routeAccess.assert(access, requirement);
  }

  private async permitted(
    access: OrionAccess,
    intent: Routed,
    id: string,
  ): Promise<boolean> {
    try {
      await this.allows(access, intent, id);
      return true;
    } catch (error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof NotFoundException
      )
        return false;
      throw error;
    }
  }

  /**
   * One record out of what the person can see: by name (exact, then partial),
   * then by day. Outside their access reads as not existing.
   */
  private choose<T>(
    items: T[],
    term: string | undefined,
    day: string | undefined,
    read: {
      names: (item: T) => (string | null | undefined)[];
      day: (item: T) => string | null;
      label: (item: T) => string;
    },
  ): { item: T } | { problem: OrionWorkProblem } {
    let found = items;
    if (term) {
      const wanted = fold(term);
      const names = (item: T) =>
        read.names(item).flatMap((name) => (name ? [fold(name)] : []));
      const exact = items.filter((item) => names(item).includes(wanted));
      found = exact.length
        ? exact
        : items.filter((item) =>
            names(item).some((name) => name.includes(wanted)),
          );
    }
    if (day) found = found.filter((item) => read.day(item) === day);
    if (found.length === 1) return { item: found[0] };
    if (found.length)
      return not({
        kind: 'ambiguous',
        names: found.slice(0, 5).map(read.label),
      });
    return not(
      term || day
        ? { kind: 'not_found', term: term ?? shortDay(day) }
        : { kind: 'ask' },
    );
  }

  private taskContext(
    access: OrionAccess,
    ctx: RequestContext,
  ): RequestContext & ProjectRequestContext {
    // Both surfaces reach here with a workspace and a person.
    const context = ctx as RequestContext & ProjectRequestContext;
    return access.kind === 'client_area'
      ? {
          ...context,
          clientArea: {
            agencyClientId: access.context.agencyClientId,
            followersOnly: clientAreaFollowsOnly(access.context),
            clientOwner: access.context.accountRole === 'client_owner',
          },
        }
      : context;
  }

  private async resolveTask(
    { access, ctx }: OrionWorkRun,
    args: OrionWorkArgs,
  ): Promise<Resolved> {
    if (!args.task) return not({ kind: 'ask' });
    const clientId = resolveCompanyAwareScope(ctx).agencyClientId;
    const open = (
      await this.tasks.listWorkspaceTasks(
        this.taskContext(access, ctx),
        {} as ListTasksQueryDto,
      )
    ).filter(
      (task) =>
        task.status !== TaskStatus.Done &&
        (!clientId || task.clientId === clientId),
    );
    const chosen = this.choose(open, args.task, undefined, {
      names: (task) => [task.title],
      day: () => null,
      label: (task) => task.title,
    });
    if ('problem' in chosen) return chosen;
    if (!(await this.permitted(access, 'complete_task', chosen.item.id)))
      return not({ kind: 'denied' });
    return { draft: {}, targetId: chosen.item.id, name: chosen.item.title };
  }

  /** D24 — an agent reschedules only what its own channels brought. */
  private async agentContacts(
    ctx: RequestContext,
    agent: OrionAgentScope,
    contactIds: string[],
  ): Promise<Set<string> | null> {
    const entity = await this.agents.findScopedEntity(ctx, agent.id);
    if (agentScopeIssue('create_appointment', entity, {})) return null;
    return this.actions.agentReach(
      ctx,
      agent.channelIds,
      'contact',
      contactIds,
    );
  }

  private async resolveAppointment(
    { access, ctx, agent }: OrionWorkRun,
    args: OrionWorkArgs,
  ): Promise<Resolved> {
    const zone = this.config.timeZone;
    const since = Date.now() - 86_400_000;
    let upcoming = (await this.agenda.listAppointments(ctx)).filter(
      (item) =>
        item.status !== 'cancelled' &&
        item.startAt &&
        item.startAt.getTime() >= since,
    );
    if (agent) {
      const reach = await this.agentContacts(
        ctx,
        agent,
        upcoming.flatMap((item) => (item.contactId ? [item.contactId] : [])),
      );
      if (!reach) return not({ kind: 'not_my_area' });
      upcoming = upcoming.filter(
        (item) => item.contactId && reach.has(item.contactId),
      );
    }
    if (!args.appointment && !args.targetDate) return not({ kind: 'ask' });
    const chosen = this.choose(upcoming, args.appointment, args.targetDate, {
      names: (item) => [item.title],
      day: (item) => dayOf(item.startAt!, zone),
      label: (item) =>
        `${item.title} (${shortDay(dayOf(item.startAt!, zone))})`,
    });
    if ('problem' in chosen) return chosen;
    const item = chosen.item;
    if (!(await this.permitted(access, 'reschedule_appointment', item.id)))
      return not({ kind: 'denied' });
    // Only the day or only the time said: the other stays as it is.
    const said = args.plannedDate || args.plannedTime;
    return {
      draft: said
        ? {
            plannedDate: args.plannedDate ?? dayOf(item.startAt!, zone),
            plannedTime: args.plannedTime ?? timeOf(item.startAt!, zone),
          }
        : {},
      targetId: item.id,
      name: item.title,
      startAt: item.startAt!.toISOString(),
      durationMs: item.endAt
        ? item.endAt.getTime() - item.startAt!.getTime()
        : undefined,
      contactId: item.contactId,
    };
  }

  private async resolveContent(
    run: OrionWorkRun,
    intent: 'send_for_approval' | 'schedule_publication',
    args: OrionWorkArgs,
  ): Promise<Resolved> {
    const { access, ctx } = run;
    const scope = resolveCompanyAwareScope(ctx);
    const items = await this.dataSource.query<
      Array<{
        id: string;
        title: string;
        caption: string | null;
        plannedDate: string | null;
        createdById: string | null;
      }>
    >(
      `SELECT c.id, c.title, c.caption, to_char(c.planned_date, 'YYYY-MM-DD') AS "plannedDate", c.created_by_id AS "createdById"
         FROM social_content_items c
         JOIN social_plans p ON p.id = c.plan_id AND p.tenant_id = c.tenant_id AND p.deleted_at IS NULL
        WHERE c.tenant_id = $1 AND c.workspace_id = $2
          AND c.agency_client_id IS NOT DISTINCT FROM $3::uuid
          AND p.company_context_id IS NOT DISTINCT FROM $4::uuid
          AND c.deleted_at IS NULL
        ORDER BY c.created_at DESC
        LIMIT 500`,
      [
        scope.tenantId,
        scope.workspaceId,
        scope.agencyClientId,
        scope.companyContextId,
      ],
    );
    const label = (item: (typeof items)[number]) =>
      item.plannedDate
        ? `${item.title} (${shortDay(item.plannedDate)})`
        : item.title;
    // Nothing named ("envie essa"): the last piece this person created, never
    // somebody else's just because it is the only one.
    const unnamed = !args.content && !args.targetDate;
    const latest = items.find((item) => item.createdById === userIdOf(access));
    if (unnamed && !latest) return not({ kind: 'ask' });
    const chosen = unnamed
      ? { item: latest! }
      : this.choose(items, args.content, args.targetDate, {
          names: (item) => [item.title, item.caption],
          day: (item) => item.plannedDate,
          label,
        });
    if ('problem' in chosen) return chosen;
    const item = chosen.item;
    if (!(await this.permitted(access, intent, item.id)))
      return not({ kind: 'denied' });
    const payload: OrionWorkPayload = {
      draft: {},
      targetId: item.id,
      name: item.title,
    };
    if (intent === 'send_for_approval') {
      if (access.kind !== 'client_area') return payload;
      // What the send would refuse, said on the card.
      if (!access.context.modules.approvals)
        payload.issues = [
          'Seu acesso não inclui Aprovações, necessário para enviar.',
        ];
      else if (!(await isClientMade(this.dataSource.manager, scope, item.id)))
        payload.issues = [
          'Só peças criadas pela sua empresa são enviadas por aqui.',
        ];
      return payload;
    }
    const plan = await this.publicationPlan(access, ctx, item.id);
    const zone = this.config.timeZone;
    const planned = plan.plannedAt;
    const said = args.plannedDate || args.plannedTime;
    payload.draft = compact({
      plannedDate:
        args.plannedDate ??
        (said || planned ? (item.plannedDate ?? undefined) : undefined),
      plannedTime:
        args.plannedTime ?? (planned ? timeOf(planned, zone) : undefined),
    });
    if (plan.issues.length) payload.issues = plan.issues;
    return payload;
  }

  private reader(context: ClientAreaContext) {
    return {
      userId: context.userId,
      permissions: {
        comment: context.permissions.has('client_area.approvals.comment'),
        decide: context.permissions.has('client_area.approvals.decide'),
        editText: context.permissions.has('client_area.approvals.edit_text'),
        manage: context.permissions.has('client_area.approvals.manage'),
      },
    };
  }

  private async resolvePiece(
    { access }: OrionWorkRun,
    intent: 'approve' | 'request_changes',
    args: OrionWorkArgs,
  ): Promise<Resolved> {
    if (access.kind !== 'client_area') return not({ kind: 'denied' });
    const scope = toCompanyAwareScope(access.context);
    const reader = this.reader(access.context);
    const board = (await this.board.board(
      scope,
      { column: 'awaiting_you', limit: 50 },
      reader.permissions.manage,
    )) as {
      columns: {
        awaiting_you?: {
          items: Array<{
            id: string;
            title: string;
            plannedDate?: string | null;
          }>;
        };
      };
    };
    const waiting = board.columns.awaiting_you?.items ?? [];
    if (!waiting.length)
      return not({
        kind: 'text',
        text: 'não há nada esperando a sua aprovação.',
      });
    const chosen = this.choose(waiting, args.content, args.targetDate, {
      names: (piece) => [piece.title],
      day: (piece) => piece.plannedDate?.slice(0, 10) ?? null,
      label: (piece) => piece.title,
    });
    if ('problem' in chosen)
      return chosen.problem.kind === 'ask'
        ? not({
            kind: 'ambiguous',
            names: waiting.slice(0, 5).map((piece) => piece.title),
          })
        : chosen;
    const detail = await this.board.piece(scope, chosen.item.id, reader);
    const { decide } = clientFeedbackTargets(detail);
    if (!decide.length)
      return not({
        kind: 'text',
        text: `"${chosen.item.title}" não espera a sua aprovação.`,
      });
    return {
      draft:
        intent === 'request_changes' ? compact({ comment: args.comment }) : {},
      targetId: chosen.item.id,
      name: chosen.item.title,
      approvalIds: decide,
    };
  }

  // ---------------------------------------------------------------- execute

  /** What each destination of a piece would publish, and what stops it. */
  private async publicationPlan(
    access: OrionAccess,
    ctx: RequestContext,
    contentId: string,
  ) {
    const scope = resolveCompanyAwareScope(ctx);
    const content = await this.planner.getContent(scope, contentId);
    const { items: creatives } = await this.creatives.listForContent(
      scope,
      contentId,
    );
    const issues: string[] = [];
    const items: Array<{
      id: string;
      channel: string;
      placement: string;
      assetId: string;
      mediaAssetIds: string[];
    }> = [];
    const destinations = content.destinations ?? [];
    if (!destinations.length)
      issues.push('A peça não tem rede: escolha no Planner.');
    for (const destination of destinations) {
      const name = CHANNEL_NAMES[destination.channel] ?? destination.channel;
      const media = creatives
        .filter((creative) => creative.destinationId === destination.id)
        .sort((left, right) => left.sortOrder - right.sortOrder);
      const mediaAssetIds = media.flatMap((creative) =>
        creative.media ? [creative.media.id] : [],
      );
      if (destination.channel === 'tiktok')
        issues.push('O TikTok pede opções próprias: programe pelo Planner.');
      else if (!mediaAssetIds.length)
        issues.push(`${name} está sem mídia: anexe ou programe pelo Planner.`);
      else if (destination.placement === 'story' && mediaAssetIds.length > 1)
        issues.push(`Os Stories em sequência são programados pelo Planner.`);
      else
        items.push({
          id: destination.id,
          channel: destination.channel,
          placement: destination.placement,
          assetId: media[0].organicAssetId,
          mediaAssetIds,
        });
    }
    // F5: below Planner Manager, the Client Area publishes approved content.
    const approvedOnly =
      access.kind === 'client_area' &&
      access.context.memberAccess?.social_planner?.level !== 'manager';
    if (approvedOnly) {
      const item = await this.dataSource.manager.findOneOrFail(
        SocialContentItemEntity,
        { where: { id: contentId, tenantId: scope.tenantId } },
      );
      if (!(await isCurrentContentApproved(this.dataSource.manager, item)))
        issues.push(DOMAIN_TEXT.publication_content_not_approved);
    }
    const planned = destinations.flatMap((destination) =>
      destination.plannedAt ? [new Date(destination.plannedAt)] : [],
    )[0];
    return { issues, items, approvedOnly, plannedAt: planned ?? null };
  }

  private async execute(
    access: OrionAccess,
    ctx: RequestContext,
    row: OrionWorkRow,
  ): Promise<NonNullable<OrionProposal['result']>> {
    const { intent, payload } = row;
    const { draft } = payload;
    const zone = this.config.timeZone;
    const scope = resolveCompanyAwareScope(ctx);
    const userId = userIdOf(access);
    const targetId = payload.targetId!;
    if (isRouted(intent))
      await this.allows(access, intent, payload.targetId ?? null);

    switch (intent) {
      case 'create_task': {
        const context = this.taskContext(access, ctx);
        const existing = await this.tasks
          .findOne(context, row.id)
          .catch(missing);
        const day = parseDay(draft.plannedDate);
        if (!existing)
          await this.tasks.createWorkspaceTask(
            context,
            {
              title: draft.title!,
              assigneeId: userId,
              clientId: scope.agencyClientId ?? undefined,
              // Noon, so the day is the same in every nearby zone.
              dueDate: day
                ? zonedInstant(day, 12, 0, zone).toISOString()
                : undefined,
            },
            { id: row.id },
          );
        return { taskId: row.id };
      }
      case 'complete_task': {
        const context = this.taskContext(access, ctx);
        if (
          followsOnly(context) &&
          !(await canSee(
            (sql, params) => this.dataSource.query(sql, params),
            context,
            'task',
            targetId,
          ))
        )
          throw new NotFoundException('Task not found');
        await this.tasks.update(context, targetId, {
          status: TaskStatus.Done,
        });
        return { taskId: targetId };
      }
      case 'reschedule_appointment': {
        const start = momentOf(draft, zone)!;
        const { agentId } = row;
        await this.agenda.patchAppointment(
          ctx,
          targetId,
          {
            startAt: start.toISOString(),
            ...(payload.durationMs
              ? {
                  endAt: new Date(
                    start.getTime() + payload.durationMs,
                  ).toISOString(),
                }
              : {}),
          },
          // D24: the contact the appointment has now, not the one proposed.
          agentId
            ? (item) => this.assertAgentReach(ctx, agentId, item.contactId)
            : undefined,
        );
        return { appointmentId: targetId };
      }
      case 'create_content':
        return this.createContent(ctx, userId, row);
      case 'send_for_approval':
        if (access.kind === 'client_area')
          await this.plannerApprovals.sendContentAsClient(
            ctx,
            access.context,
            targetId,
          );
        else await this.plannerApprovals.sendContent(ctx, targetId, 'auto');
        return { contentId: targetId };
      case 'schedule_publication': {
        const plan = await this.publicationPlan(access, ctx, targetId);
        if (plan.issues.length) throw this.rejected(plan.issues);
        const scheduledAt = momentOf(draft, zone)!.toISOString();
        const labels = plan.items.map(({ channel, placement }) => {
          const name = CHANNEL_NAMES[channel] ?? channel;
          return placement === 'feed' ? name : `${name} (${placement})`;
        });
        const done = new Set(payload.scheduled?.done);
        let scheduled = 0;
        for (const [index, item] of plan.items.entries()) {
          try {
            await this.publications.create(
              scope,
              userId,
              {
                contentItemId: targetId,
                destinationId: item.id,
                assetId: item.assetId,
                mediaAssetIds: item.mediaAssetIds,
                scheduledAt,
              },
              plan.approvedOnly,
            );
            scheduled += 1;
            done.add(labels[index]);
          } catch (error) {
            // Already scheduled or published there: a retry goes on.
            if (
              error instanceof ConflictException &&
              error.message.includes('already been sent')
            )
              continue;
            if (!done.size) throw error;
            // What went out stays out: record it before anyone tries again.
            throw new Refused(
              {
                scheduled: {
                  done: [...done],
                  left: labels.slice(index).filter((name) => !done.has(name)),
                },
              },
              error,
            );
          }
        }
        if (!scheduled && !done.size)
          throw this.rejected(['Essa peça já está programada ou publicada.']);
        return {
          contentId: targetId,
          destinations: plan.items.map(({ id, channel, placement }) => ({
            id,
            channel,
            placement,
          })),
        };
      }
      case 'approve':
      case 'request_changes': {
        if (access.kind !== 'client_area')
          throw new ForbiddenException('Only the company decides.');
        const company = toCompanyAwareScope(access.context);
        const piece = await this.board.piece(
          company,
          targetId,
          this.reader(access.context),
        );
        const decision =
          intent === 'approve'
            ? { decision: 'approve' as const }
            : {
                decision: 'revise' as const,
                richBody: paragraphs(draft.comment!),
              };
        const submit = this.feedback.submit(
          company,
          { ...decision, expectedApprovalIds: payload.approvalIds ?? [] },
          [],
          clientFeedbackTargets(piece),
          {
            approve: (id, notes) =>
              this.review.approve(company, id, userId, undefined, notes),
            changes: (id, content, kind) =>
              this.review.requestChanges(
                company,
                id,
                userId,
                content,
                undefined,
                kind,
              ),
            comment: (id, content) =>
              this.review.comment(company, id, userId, content),
          },
        );
        await submit.catch((error: unknown) => {
          if (!isRoundChange(error)) throw error;
          throw new Refused(
            { issues: [ROUND_CHANGED] },
            new ConflictException({
              code: 'orion_action_changed',
              message: ROUND_CHANGED,
            }),
          );
        });
        return { pieceId: targetId };
      }
    }
  }

  /**
   * The same calls, in the same order, as "Novo conteúdo": the piece, its
   * destinations and the caption as a revision. A retry finds what exists.
   */
  private async createContent(
    ctx: RequestContext,
    userId: string,
    row: OrionWorkRow,
  ): Promise<NonNullable<OrionProposal['result']>> {
    const { draft } = row.payload;
    const scope = resolveCompanyAwareScope(ctx);
    const shape = contentShape(draft);
    const day = draft.plannedDate!;
    const title =
      draft.title ?? `Novo conteúdo — ${day.split('-').reverse().join('/')}`;
    const fields = {
      title,
      plannedDate: day,
      creativeFormat: shape.creativeFormat,
    };
    const existing = await this.planner
      .getContent(scope, row.id)
      .catch(missing);
    if (existing)
      await this.planner.updateContent(scope, row.id, userId, fields);
    else
      await this.planner.createCalendarContent(
        scope,
        userId,
        {
          ...fields,
          theme: title,
          funnelStage: 'discovery',
          contentType: 'post',
          planningStatus: 'planned',
          calendarOnly: true,
        },
        { id: row.id },
      );
    const plannedAt = momentOf(draft, this.config.timeZone)?.toISOString();
    const saved = await this.planner.replaceDestinations(scope, row.id, {
      items: shape.destinations.map((destination) => ({
        ...destination,
        ...(plannedAt ? { plannedAt } : {}),
      })),
    });
    if (draft.caption && existing?.caption !== draft.caption)
      await this.planner.createRevision(scope, row.id, userId, {
        caption: draft.caption,
        source: 'human',
      });
    return {
      contentId: row.id,
      destinations: (saved.destinations ?? []).map(
        ({ id, channel, placement }) => ({ id, channel, placement }),
      ),
    };
  }
}

const compact = (draft: OrionDraft): OrionDraft =>
  Object.fromEntries(
    Object.entries(draft).filter(([, value]) => value !== undefined),
  );

const isRoundChange = (error: unknown) =>
  error instanceof ConflictException &&
  (error.getResponse() as { code?: string }).code === 'approval_round_changed';

const missing = (error: unknown): null => {
  if (error instanceof NotFoundException) return null;
  throw error;
};

/** The comment box of the approval screen sends rich text. */
const paragraphs = (text: string) =>
  `<p>${text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>')}</p>`;

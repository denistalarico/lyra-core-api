import {
  canSee,
  followedTaskSql,
  followsOnly,
} from '../client-area/project-visibility';
import {
  clientAreaClientFilter,
  clientProjectWhere,
  isNarrowedProjectsMember,
  type ProjectRequestContext,
} from '../client-area/projects-client-area.context';
import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, IsNull, Repository } from 'typeorm';
import { ActivityEntityType } from '../../activities/enums';
import { saveWithArchivedActivities } from '../../activities/services/activity-archive';
import {
  AgencyPersonalTaskStage,
  AgencyProject,
  AgencyTask,
  AgencyProjectEvent,
  AgencyTaskStage,
  AgencyTaskAttachment,
  AgencyTaskChecklistItem,
  AgencyTaskComment,
  AgencyTaskTimeEntry,
} from '../entities';
import { TaskStatus, TaskVisibility } from '../enums';
import { CreateTaskDto, ListTasksQueryDto, UpdateTaskDto } from '../dto';
import { FilesService } from '../../../common/files/files.service';
import { TaskNotificationPublisher } from './task-notification.publisher';

type RequestContext = ProjectRequestContext;

function normalizeRole(role?: string): string {
  if (role === 'owner') return 'owner';
  if (role === 'admin' || role === 'administrator') return 'admin';
  if (role === 'manager') return 'manager';
  return 'member';
}

function isElevatedRole(role?: string): boolean {
  return ['owner', 'admin'].includes(normalizeRole(role));
}

function isCompletedTaskStatus(status: TaskStatus) {
  return status === TaskStatus.Done || status === TaskStatus.Approved;
}

@Injectable()
export class TasksCrudService {
  private readonly logger = new Logger(TasksCrudService.name);

  constructor(
    @InjectRepository(AgencyTask, 'agency')
    private readonly tasksRepository: Repository<AgencyTask>,

    @InjectRepository(AgencyProjectEvent, 'agency')
    private readonly eventsRepository: Repository<AgencyProjectEvent>,

    @InjectRepository(AgencyProject, 'agency')
    private readonly projectsRepository: Repository<AgencyProject>,

    @InjectRepository(AgencyTaskStage, 'agency')
    private readonly taskStagesRepository: Repository<AgencyTaskStage>,

    @InjectRepository(AgencyPersonalTaskStage, 'agency')
    private readonly personalTaskStagesRepository: Repository<AgencyPersonalTaskStage>,

    @InjectRepository(AgencyTaskAttachment, 'agency')
    private readonly attachmentsRepository: Repository<AgencyTaskAttachment>,

    @InjectRepository(AgencyTaskChecklistItem, 'agency')
    private readonly checklistItemsRepository: Repository<AgencyTaskChecklistItem>,

    @InjectRepository(AgencyTaskComment, 'agency')
    private readonly commentsRepository: Repository<AgencyTaskComment>,

    @InjectRepository(AgencyTaskTimeEntry, 'agency')
    private readonly timeEntriesRepository: Repository<AgencyTaskTimeEntry>,

    private readonly filesService: FilesService,
    private readonly taskNotificationPublisher: TaskNotificationPublisher,
  ) {}

  private recordProjectEvent(
    context: RequestContext,
    projectId: string,
    body: string,
  ) {
    const event = this.eventsRepository.create({
      tenantId: context.tenantId,
      workspaceId: context.workspaceId,
      projectId,
      authorId: context.userId,
      kind: 'system',
      body,
      dueAt: null,
      meta: null,
    });
    return this.eventsRepository.save(event);
  }

  private async getFirstWorkspaceTaskStageId(context: RequestContext) {
    const stage = await this.taskStagesRepository.findOne({
      where: {
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
        projectId: IsNull(),
        isArchived: false,
      },
      order: {
        position: 'ASC',
        createdAt: 'ASC',
      },
    });

    return stage?.id ?? null;
  }

  private async resolveAssigneeUserId(
    context: RequestContext,
    assigneeId: string,
  ): Promise<string | null> {
    const rows: Array<{ userId: string | null }> =
      await this.tasksRepository.manager.query(
        `SELECT user_id AS "userId"
         FROM team_members
         WHERE tenant_id = $1
           AND workspace_id = $2
           AND id = $3
         LIMIT 1`,
        [context.tenantId, context.workspaceId, assigneeId],
      );

    if (rows.length > 0) {
      return rows[0].userId;
    }

    // Some legacy and private tasks store the user id directly.
    return assigneeId;
  }

  private async getInitialPersonalTaskStageId(
    context: RequestContext,
    assigneeId: string,
  ) {
    const userId = await this.resolveAssigneeUserId(context, assigneeId);

    if (!userId) return null;

    const stage = await this.personalTaskStagesRepository.findOne({
      where: {
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
        userId,
      },
      order: {
        isDefault: 'DESC',
        position: 'ASC',
        createdAt: 'ASC',
      },
    });

    return stage?.id ?? null;
  }

  private async getProjectStageIdFromLegacyStagePayload(
    context: RequestContext,
    projectId: string | null,
    stageId: string | null | undefined,
  ): Promise<string | null | undefined> {
    if (!projectId || stageId === undefined || stageId === null)
      return undefined;

    const stage = await this.taskStagesRepository.findOne({
      where: {
        id: stageId,
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
      },
    });

    return stage?.projectId === projectId ? stage.id : undefined;
  }

  private async stopEntry(
    entry: AgencyTaskTimeEntry,
    options: { rollUpToTask?: boolean } = {},
  ) {
    if (entry.stoppedAt) return entry;

    entry.stoppedAt = new Date();
    const elapsedSeconds = Math.floor(
      (entry.stoppedAt.getTime() - entry.startedAt.getTime()) / 1000,
    );
    entry.durationMinutes = Math.max(0, Math.round(elapsedSeconds / 60));
    await this.timeEntriesRepository.save(entry);

    if (!options.rollUpToTask) return entry;

    const task = await this.tasksRepository.findOne({
      where: {
        id: entry.taskId,
        tenantId: entry.tenantId,
        workspaceId: entry.workspaceId,
      },
    });

    if (task) {
      task.trackedMinutes =
        (task.trackedMinutes ?? 0) + (entry.durationMinutes ?? 0);
      await this.tasksRepository.save(task);
    }

    return entry;
  }

  private async stopActiveTimersForTask(
    context: RequestContext,
    taskId: string,
  ) {
    const entries = await this.timeEntriesRepository.find({
      where: {
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
        taskId,
        stoppedAt: IsNull(),
      },
    });

    for (const entry of entries) {
      await this.stopEntry(entry, { rollUpToTask: !entry.checklistItemId });
    }
  }

  listWorkspaceTasks(context: RequestContext, query: ListTasksQueryDto) {
    const qb = this.tasksRepository
      .createQueryBuilder('task')
      .where('task.tenant_id = :tenantId', { tenantId: context.tenantId })
      .andWhere('task.workspace_id = :workspaceId', {
        workspaceId: context.workspaceId,
      })
      .andWhere('task.visibility = :visibility', {
        visibility: TaskVisibility.Workspace,
      });

    if (query.includeArchived !== 'true') {
      qb.andWhere('task.archived_at IS NULL');
    }

    this.applyCollectionScope(qb, context);
    this.applyFilters(qb, query);

    return qb
      .orderBy('task.updated_at', 'DESC')
      .addOrderBy('task.created_at', 'DESC')
      .getMany();
  }

  async listMyTasks(context: RequestContext, query: ListTasksQueryDto) {
    // Task assignees are stored as team-member ids; match both that and the raw
    // user id so assigning a user to a task surfaces it in their My Tasks.
    const memberRows: Array<{ id: string }> =
      await this.tasksRepository.manager.query(
        `SELECT id FROM team_members WHERE tenant_id = $1 AND user_id = $2`,
        [context.tenantId, context.userId],
      );
    const assigneeIds = Array.from(
      new Set([context.userId, ...memberRows.map((row) => row.id)]),
    );
    const qb = this.tasksRepository
      .createQueryBuilder('task')
      .where('task.tenant_id = :tenantId', { tenantId: context.tenantId })
      .andWhere('task.workspace_id = :workspaceId', {
        workspaceId: context.workspaceId,
      })
      .andWhere(
        new Brackets((subQb) => {
          subQb
            .where('task.assignee_id IN (:...assigneeIds)', { assigneeIds })
            .orWhere('task.created_by_id = :userId', {
              userId: context.userId,
            })
            .orWhere(
              `EXISTS (
                SELECT 1
                FROM agency_projects project_scope
                WHERE project_scope.tenant_id = task.tenant_id
                  AND project_scope.workspace_id = task.workspace_id
                  AND project_scope.id = task.project_id
                  AND project_scope.archived_at IS NULL
                  AND project_scope.owner_id = :userId
              )`,
              { userId: context.userId },
            )
            .orWhere(
              `EXISTS (
                SELECT 1
                FROM agency_project_followers follower_scope
                WHERE follower_scope.tenant_id = task.tenant_id
                  AND follower_scope.workspace_id = task.workspace_id
                  AND follower_scope.project_id = task.project_id
                  AND follower_scope.user_id = :userId
              )`,
              { userId: context.userId },
            );
        }),
      );

    if (query.includeArchived !== 'true') {
      qb.andWhere('task.archived_at IS NULL');
    }

    if (context.clientArea)
      qb.andWhere(
        ...clientAreaClientFilter('task.client_id', context),
      ).andWhere(
        "(task.visibility = 'workspace' OR task.created_by_id = :clientAreaUser)",
        { clientAreaUser: context.userId },
      );
    this.applyFilters(qb, query);

    return qb
      .orderBy('task.updated_at', 'DESC')
      .addOrderBy('task.created_at', 'DESC')
      .getMany();
  }

  async findOne(context: RequestContext, id: string) {
    const task = await this.tasksRepository.findOne({
      where: {
        id,
        ...clientProjectWhere(context),
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
      },
    });

    if (!task || task.archivedAt) {
      throw new NotFoundException('Task not found');
    }

    if (
      task.visibility === TaskVisibility.Private &&
      task.createdById !== context.userId
    ) {
      throw new NotFoundException('Task not found');
    }

    return task;
  }

  /**
   * 2026-12-06 — automatic followers: the creator, the responsible (team-member
   * ids resolve to their user) and the Owner of the task's client. Never fails
   * the write that triggered it.
   */
  private async followTask(
    context: RequestContext,
    task: Pick<AgencyTask, 'id' | 'clientId'>,
    userIds: Array<string | null | undefined>,
  ) {
    const ids = userIds.filter((id): id is string => Boolean(id));
    try {
      await this.tasksRepository.manager.query(
        `WITH candidate(user_id) AS (
           SELECT CASE WHEN member.id IS NOT NULL THEN member.user_id ELSE given.id END
             FROM unnest($4::uuid[]) AS given(id)
             LEFT JOIN team_members member ON member.id = given.id AND member.tenant_id = $1
           UNION
           SELECT membership.user_id FROM client_area_memberships membership
            WHERE membership.tenant_id = $1 AND membership.workspace_id = $2
              AND membership.agency_client_id = $5::uuid
              AND membership.role = 'client_owner' AND membership.status = 'active'
         )
         INSERT INTO agency_task_followers (tenant_id, workspace_id, task_id, user_id)
         SELECT $1, $2, $3, candidate.user_id FROM candidate WHERE candidate.user_id IS NOT NULL
         ON CONFLICT (task_id, user_id) DO NOTHING`,
        [
          context.tenantId,
          context.workspaceId,
          task.id,
          ids,
          task.clientId ?? null,
        ],
      );
    } catch (error) {
      this.logger.warn(
        `Seguidores automáticos da tarefa ${task.id} não gravados: ${(error as Error).message}`,
      );
    }
  }

  /**
   * A task inside a client's project belongs to that client: the Client Area
   * confines tasks by `agency_tasks.client_id` (2026-12-06).
   */
  private async getProjectClientId(
    context: RequestContext,
    projectId: string | null | undefined,
  ) {
    if (!projectId) return null;
    const project = await this.projectsRepository.findOne({
      where: {
        id: projectId,
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
      },
      select: { id: true, clientId: true },
    });
    return project?.clientId ?? null;
  }

  async createWorkspaceTask(
    context: RequestContext,
    dto: CreateTaskDto,
    /** F10: a retried chat confirmation must find the task it created. */
    options: { id?: string } = {},
  ) {
    const projectId = dto.projectId ?? null;
    const narrowed = isNarrowedProjectsMember(context);
    if (narrowed && projectId) {
      await this.assertCanSeeProject(context, projectId);
    }
    // A Member's task is always theirs (Settings > Users).
    const assigneeId = narrowed ? context.userId : (dto.assigneeId ?? null);
    const legacyProjectStageId =
      await this.getProjectStageIdFromLegacyStagePayload(
        context,
        projectId,
        dto.stageId,
      );
    const stageId =
      legacyProjectStageId !== undefined
        ? await this.getFirstWorkspaceTaskStageId(context)
        : dto.stageId !== undefined
          ? dto.stageId
          : projectId
            ? await this.getFirstWorkspaceTaskStageId(context)
            : null;
    const personalStageId = assigneeId
      ? await this.getInitialPersonalTaskStageId(context, assigneeId)
      : null;
    const task = this.tasksRepository.create({
      ...(options.id ? { id: options.id } : {}),
      tenantId: context.tenantId,
      workspaceId: context.workspaceId,
      projectId: dto.projectId ?? null,
      clientId: context.clientArea
        ? context.clientArea.agencyClientId
        : ((await this.getProjectClientId(context, dto.projectId)) ??
          dto.clientId ??
          null),
      stageId,
      projectStageId:
        dto.projectStageId !== undefined
          ? dto.projectStageId
          : (legacyProjectStageId ?? null),
      personalStageId,
      assigneeId,
      createdById: context.userId,
      title: dto.title,
      description: dto.description ?? null,
      status: dto.status ?? TaskStatus.InProgress,
      priority: dto.priority,
      taskTypeId: dto.taskTypeId ?? null,
      visibility: TaskVisibility.Workspace,
      startDate: dto.startDate ? new Date(dto.startDate) : null,
      dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
      completedAt: dto.status === TaskStatus.Done ? new Date() : null,
      estimatedMinutes: dto.estimatedMinutes ?? null,
      trackedMinutes: 0,
      isBlocked: dto.isBlocked ?? false,
      blockedReason: dto.blockedReason ?? null,
      markerIds: dto.markerIds ?? [],
      coverImageUrl: dto.coverImageUrl ?? null,
      archivedAt: null,
    });

    const saved = await this.tasksRepository.save(task);
    await this.followTask(context, saved, [context.userId, saved.assigneeId]);
    if (dto.projectId) {
      void this.recordProjectEvent(
        context,
        dto.projectId,
        `Tarefa criada: "${dto.title}"`,
      );
    }

    if (saved.assigneeId) {
      await this.taskNotificationPublisher.publishAssigned({
        task: saved,
        actorUserId: context.userId,
      });
    }

    return saved;
  }

  async createMyTask(context: RequestContext, dto: CreateTaskDto) {
    const personalStageId =
      dto.personalStageId ??
      (await this.getInitialPersonalTaskStageId(context, context.userId));
    const task = this.tasksRepository.create({
      tenantId: context.tenantId,
      workspaceId: context.workspaceId,
      projectId: dto.projectId ?? null,
      clientId: context.clientArea
        ? context.clientArea.agencyClientId
        : ((await this.getProjectClientId(context, dto.projectId)) ??
          dto.clientId ??
          null),
      stageId: null,
      projectStageId: null,
      personalStageId,
      assigneeId: context.userId,
      createdById: context.userId,
      title: dto.title,
      description: dto.description ?? null,
      status: dto.status ?? TaskStatus.InProgress,
      priority: dto.priority,
      taskTypeId: dto.taskTypeId ?? null,
      visibility: TaskVisibility.Private,
      startDate: dto.startDate ? new Date(dto.startDate) : null,
      dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
      completedAt: dto.status === TaskStatus.Done ? new Date() : null,
      estimatedMinutes: dto.estimatedMinutes ?? null,
      trackedMinutes: 0,
      isBlocked: dto.isBlocked ?? false,
      blockedReason: dto.blockedReason ?? null,
      markerIds: dto.markerIds ?? [],
      coverImageUrl: dto.coverImageUrl ?? null,
      archivedAt: null,
    });

    const saved = await this.tasksRepository.save(task);
    await this.followTask(context, saved, [context.userId]);
    return saved;
  }

  async update(context: RequestContext, id: string, dto: UpdateTaskDto) {
    const task = await this.findOne(context, id);
    const previousAssigneeId = task.assigneeId;
    const previousClientId = task.clientId;
    const previousStatus = task.status;
    const previousBlocked = this.isTaskBlocked(task);

    if (
      isNarrowedProjectsMember(context) &&
      dto.assigneeId !== undefined &&
      dto.assigneeId !== previousAssigneeId
    ) {
      throw new ForbiddenException(
        'Somente um Manager pode trocar o responsável da tarefa.',
      );
    }

    if (dto.title !== undefined) task.title = dto.title;
    if (dto.description !== undefined) task.description = dto.description;
    if (dto.projectId !== undefined) task.projectId = dto.projectId;
    if (dto.clientId !== undefined && !context.clientArea)
      task.clientId = dto.clientId;
    if (
      !context.clientArea &&
      (dto.projectId !== undefined || dto.clientId !== undefined)
    ) {
      // The project's client wins: it is what confines the Client Area.
      task.clientId =
        (await this.getProjectClientId(context, task.projectId)) ??
        task.clientId;
    }
    if (dto.stageId !== undefined) {
      const legacyProjectStageId =
        await this.getProjectStageIdFromLegacyStagePayload(
          context,
          task.projectId,
          dto.stageId,
        );

      if (legacyProjectStageId !== undefined) {
        task.projectStageId = legacyProjectStageId;
      } else {
        task.stageId = dto.stageId;
      }
    }
    if (dto.projectStageId !== undefined)
      task.projectStageId = dto.projectStageId;
    if (dto.personalStageId !== undefined)
      task.personalStageId = dto.personalStageId;
    if (dto.assigneeId !== undefined) {
      task.assigneeId = dto.assigneeId;

      if (
        dto.personalStageId === undefined &&
        dto.assigneeId !== previousAssigneeId
      ) {
        task.personalStageId = dto.assigneeId
          ? await this.getInitialPersonalTaskStageId(context, dto.assigneeId)
          : null;
      }
    }
    if (dto.priority !== undefined) task.priority = dto.priority;
    if (dto.taskTypeId !== undefined) task.taskTypeId = dto.taskTypeId;
    if (dto.visibility !== undefined) task.visibility = dto.visibility;
    if (dto.estimatedMinutes !== undefined)
      task.estimatedMinutes = dto.estimatedMinutes;
    if (dto.trackedMinutes !== undefined)
      task.trackedMinutes = dto.trackedMinutes;
    if (dto.isBlocked !== undefined) task.isBlocked = dto.isBlocked;
    if (dto.blockedReason !== undefined) task.blockedReason = dto.blockedReason;
    if (dto.color !== undefined) task.color = dto.color;
    if (dto.coverImageUrl !== undefined) task.coverImageUrl = dto.coverImageUrl;
    if (dto.markerIds !== undefined) task.markerIds = dto.markerIds;

    if (dto.startDate !== undefined) {
      task.startDate = dto.startDate ? new Date(dto.startDate) : null;
    }

    if (dto.dueDate !== undefined) {
      task.dueDate = dto.dueDate ? new Date(dto.dueDate) : null;
    }

    if (dto.status !== undefined) {
      task.status = dto.status;

      if (dto.status === TaskStatus.Done && !task.completedAt) {
        task.completedAt = new Date();
      }

      if (dto.status !== TaskStatus.Done) {
        task.completedAt = null;
      }
    }

    if (dto.status === TaskStatus.Archived) {
      this.assertCanDeleteTask(context, task);
      task.archivedAt = new Date();
    }
    let saved =
      dto.status === TaskStatus.Archived
        ? await saveWithArchivedActivities(
            this.tasksRepository,
            task,
            ActivityEntityType.Task,
            ActivityEntityType.Subtask,
          )
        : await this.tasksRepository.save(task);

    if (
      dto.status !== undefined &&
      dto.status !== previousStatus &&
      isCompletedTaskStatus(dto.status)
    ) {
      await this.stopActiveTimersForTask(context, task.id);
      saved =
        (await this.tasksRepository.findOne({
          where: {
            id: task.id,
            tenantId: context.tenantId,
            workspaceId: context.workspaceId,
          },
        })) ?? saved;
    }

    if (
      task.projectId &&
      dto.status !== undefined &&
      dto.status !== previousStatus
    ) {
      void this.recordProjectEvent(
        context,
        task.projectId,
        `Tarefa "${task.title}": status alterado para "${dto.status}"`,
      );
    }

    await this.publishUpdateNotifications(context, saved, {
      previousAssigneeId,
      previousBlocked,
      previousStatus,
    });
    if (
      task.assigneeId !== previousAssigneeId ||
      task.clientId !== previousClientId
    )
      await this.followTask(context, task, [task.assigneeId]);

    return saved;
  }

  async uploadCover(
    context: RequestContext,
    id: string,
    file: Express.Multer.File,
  ) {
    const task = await this.findOne(context, id);
    const stored = await this.filesService.uploadImageAsset({
      file,
      path: `tenants/${context.tenantId}/workspaces/${context.workspaceId}/tasks/${id}/cover-${Date.now()}.webp`,
      maxDimension: 1200,
    });

    task.coverImageUrl = stored.url;
    task.coverImageAssetKey = stored.path;

    return this.tasksRepository.save(task);
  }

  async archive(context: RequestContext, id: string) {
    const task = await this.findOne(context, id);
    this.assertCanDeleteTask(context, task);

    task.status = TaskStatus.Archived;
    task.archivedAt = new Date();

    const saved = await saveWithArchivedActivities(
      this.tasksRepository,
      task,
      ActivityEntityType.Task,
      ActivityEntityType.Subtask,
    );

    if (task.projectId) {
      void this.recordProjectEvent(
        context,
        task.projectId,
        `Tarefa arquivada: "${task.title}"`,
      );
    }

    return saved;
  }

  /** A Member deletes only the tasks they created, even when assigned. */
  assertCanDeleteTask(context: RequestContext, task: AgencyTask) {
    if (
      isNarrowedProjectsMember(context) &&
      task.createdById !== context.userId
    ) {
      throw new ForbiddenException(
        'Você só pode excluir tarefas criadas por você.',
      );
    }
  }

  /** A Member works only inside projects they own or follow. */
  async assertCanSeeProject(context: RequestContext, projectId: string) {
    const visible = await canSee(
      (sql, params) => this.tasksRepository.manager.query(sql, params),
      context,
      'project',
      projectId,
    );
    if (!visible) {
      throw new ForbiddenException(
        'Você só pode criar tarefas em projetos que segue.',
      );
    }
  }

  async remove(context: RequestContext, id: string) {
    const task = await this.tasksRepository.findOne({
      where: {
        id,
        ...clientProjectWhere(context),
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
      },
    });

    if (!task) {
      throw new NotFoundException('Task not found');
    }

    await this.checklistItemsRepository.delete({ taskId: id });
    await this.commentsRepository.delete({ taskId: id });
    await this.timeEntriesRepository.delete({ taskId: id });
    await this.attachmentsRepository.delete({ taskId: id });

    await this.tasksRepository.delete(task.id);

    if (task.projectId) {
      void this.recordProjectEvent(
        context,
        task.projectId,
        `Tarefa excluída permanentemente: "${task.title}"`,
      );
    }

    return { deleted: true };
  }

  private applyFilters(
    qb: ReturnType<Repository<AgencyTask>['createQueryBuilder']>,
    query: ListTasksQueryDto,
  ) {
    if (query.search) {
      qb.andWhere('task.title ILIKE :search', { search: `%${query.search}%` });
    }

    if (query.projectId) {
      qb.andWhere('task.project_id = :projectId', {
        projectId: query.projectId,
      });
    }

    if (query.clientId) {
      qb.andWhere('task.client_id = :clientId', { clientId: query.clientId });
    }

    if (query.stageId) {
      qb.andWhere('task.stage_id = :stageId', { stageId: query.stageId });
    }

    if (query.projectStageId) {
      qb.andWhere('task.project_stage_id = :projectStageId', {
        projectStageId: query.projectStageId,
      });
    }

    if (query.personalStageId) {
      qb.andWhere('task.personal_stage_id = :personalStageId', {
        personalStageId: query.personalStageId,
      });
    }

    if (query.assigneeId) {
      qb.andWhere('task.assignee_id = :assigneeId', {
        assigneeId: query.assigneeId,
      });
    }

    if (query.status) {
      qb.andWhere('task.status = :status', { status: query.status });
    }

    if (query.priority) {
      qb.andWhere('task.priority = :priority', { priority: query.priority });
    }

    if (query.visibility) {
      qb.andWhere('task.visibility = :visibility', {
        visibility: query.visibility,
      });
    }
  }

  private applyCollectionScope(
    qb: ReturnType<Repository<AgencyTask>['createQueryBuilder']>,
    context: RequestContext,
  ) {
    if (context.clientArea)
      qb.andWhere(
        ...clientAreaClientFilter('task.client_id', context),
      ).andWhere(
        "(task.visibility = 'workspace' OR task.created_by_id = :clientAreaUser)",
        { clientAreaUser: context.userId },
      );
    if (!followsOnly(context)) return;
    if (!context.userId) {
      qb.andWhere('1 = 0');
      return;
    }
    // A Member sees the tasks they follow (project-visibility.ts).
    qb.andWhere(followedTaskSql('task'), { visUserId: context.userId });
  }

  private async publishUpdateNotifications(
    context: RequestContext,
    task: AgencyTask,
    previous: {
      previousAssigneeId: string | null;
      previousBlocked: boolean;
      previousStatus: TaskStatus;
    },
  ) {
    if (previous.previousAssigneeId !== task.assigneeId && task.assigneeId) {
      if (previous.previousAssigneeId) {
        await this.taskNotificationPublisher.publishReassigned({
          task,
          actorUserId: context.userId,
          previousAssigneeId: previous.previousAssigneeId,
        });
      } else {
        await this.taskNotificationPublisher.publishAssigned({
          task,
          actorUserId: context.userId,
        });
      }
    }

    if (
      previous.previousStatus !== TaskStatus.Done &&
      task.status === TaskStatus.Done
    ) {
      await this.taskNotificationPublisher.publishCompleted({
        task,
        actorUserId: context.userId,
      });
    }

    if (
      previous.previousStatus === TaskStatus.Done &&
      task.status !== TaskStatus.Done &&
      task.status !== TaskStatus.Archived &&
      task.status !== TaskStatus.Cancelled
    ) {
      await this.taskNotificationPublisher.publishReopened({
        task,
        actorUserId: context.userId,
      });
    }

    const currentBlocked = this.isTaskBlocked(task);

    if (previous.previousBlocked !== currentBlocked) {
      const projectOwnerId = await this.findProjectOwnerId(task);

      if (currentBlocked) {
        await this.taskNotificationPublisher.publishBlocked({
          task,
          actorUserId: context.userId,
          projectOwnerId,
        });
      } else {
        await this.taskNotificationPublisher.publishUnblocked({
          task,
          actorUserId: context.userId,
          projectOwnerId,
        });
      }
    }
  }

  private isTaskBlocked(task: AgencyTask) {
    return task.isBlocked || task.status === TaskStatus.Blocked;
  }

  private async findProjectOwnerId(task: AgencyTask) {
    if (!task.projectId) {
      return null;
    }

    const project = await this.projectsRepository.findOne({
      where: {
        id: task.projectId,
        tenantId: task.tenantId,
        workspaceId: task.workspaceId,
      },
      select: ['id', 'ownerId'],
    });

    return project?.ownerId ?? null;
  }
}

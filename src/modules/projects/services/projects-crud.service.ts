import {
  followedProjectSql,
  followsOnly,
} from '../client-area/project-visibility';
import {
  clientAreaClientFilter,
  clientProjectWhere,
  type ProjectRequestContext,
} from '../client-area/projects-client-area.context';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ActivityEntityType } from '../../activities/enums';
import { saveWithArchivedActivities } from '../../activities/services/activity-archive';
import {
  AgencyProject,
  AgencyProjectAttachment,
  AgencyProjectEvent,
  AgencyProjectFollower,
  AgencyTask,
} from '../entities';
import { ProjectStatus } from '../enums';
import {
  CreateProjectDto,
  ListProjectsQueryDto,
  UpdateProjectDto,
} from '../dto';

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

@Injectable()
export class ProjectsCrudService {
  constructor(
    @InjectRepository(AgencyProject, 'agency')
    private readonly projectsRepository: Repository<AgencyProject>,

    @InjectRepository(AgencyProjectEvent, 'agency')
    private readonly eventsRepository: Repository<AgencyProjectEvent>,

    @InjectRepository(AgencyTask, 'agency')
    private readonly tasksRepository: Repository<AgencyTask>,

    @InjectRepository(AgencyProjectFollower, 'agency')
    private readonly followersRepository: Repository<AgencyProjectFollower>,

    @InjectRepository(AgencyProjectAttachment, 'agency')
    private readonly attachmentsRepository: Repository<AgencyProjectAttachment>,
  ) {}

  private recordEvent(
    context: RequestContext,
    projectId: string,
    body: string,
    meta?: Record<string, unknown>,
  ) {
    const event = this.eventsRepository.create({
      tenantId: context.tenantId,
      workspaceId: context.workspaceId,
      projectId,
      authorId: context.userId,
      kind: 'system',
      body,
      dueAt: null,
      meta: meta ?? null,
    });
    return this.eventsRepository.save(event);
  }

  list(context: RequestContext, query: ListProjectsQueryDto) {
    const qb = this.projectsRepository
      .createQueryBuilder('project')
      .where('project.tenant_id = :tenantId', { tenantId: context.tenantId })
      .andWhere('project.workspace_id = :workspaceId', {
        workspaceId: context.workspaceId,
      });

    if (query.includeArchived !== 'true') {
      qb.andWhere('project.archived_at IS NULL');
    }

    this.applyCollectionScope(qb, context);

    if (query.clientId) {
      qb.andWhere('project.client_id = :clientId', { clientId: query.clientId });
    }
    if (query.stageId) {
      qb.andWhere('project.stage_id = :stageId', { stageId: query.stageId });
    }
    if (query.ownerId) {
      qb.andWhere('project.owner_id = :ownerId', { ownerId: query.ownerId });
    }
    if (query.status) {
      qb.andWhere('project.status = :status', { status: query.status });
    }
    if (query.priority) {
      qb.andWhere('project.priority = :priority', { priority: query.priority });
    }
    if (query.search) {
      qb.andWhere('project.name ILIKE :search', {
        search: `%${query.search}%`,
      });
    }

    return qb
      .orderBy('project.updated_at', 'DESC')
      .addOrderBy('project.created_at', 'DESC')
      .getMany();
  }

  private applyCollectionScope(
    qb: ReturnType<Repository<AgencyProject>['createQueryBuilder']>,
    context: RequestContext,
  ) {
    if (context.clientArea)
      qb.andWhere(...clientAreaClientFilter('project.client_id', context));
    if (!followsOnly(context)) return;
    if (!context.userId) {
      qb.andWhere('1 = 0');
      return;
    }
    // A Member sees what they own or follow (project-visibility.ts).
    qb.andWhere(followedProjectSql('project'), { visUserId: context.userId });
  }

  async findOne(context: RequestContext, id: string) {
    const project = await this.projectsRepository.findOne({
      where: {
        id,
        ...clientProjectWhere(context),
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
      },
    });

    if (!project || project.archivedAt) {
      throw new NotFoundException('Project not found');
    }

    return project;
  }

  async findPublicOne(id: string) {
    const project = await this.projectsRepository.findOne({ where: { id } });

    if (!project || project.archivedAt) {
      throw new NotFoundException('Project not found');
    }

    return project;
  }

  create(context: RequestContext, dto: CreateProjectDto) {
    const project = this.projectsRepository.create({
      tenantId: context.tenantId,
      workspaceId: context.workspaceId,
      clientId: context.clientArea
        ? context.clientArea.agencyClientId
        : (dto.clientId ?? null),
      stageId: dto.stageId ?? null,
      ownerId: dto.ownerId ?? context.userId,
      name: dto.name,
      description: dto.description ?? null,
      status: dto.status ?? ProjectStatus.Active,
      priority: dto.priority,
      startDate: dto.startDate ? new Date(dto.startDate) : null,
      dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
      progress: dto.progress ?? 0,
      markerIds: dto.markerIds ?? [],
      archivedAt: null,
      completedAt: dto.status === ProjectStatus.Completed ? new Date() : null,
    });

    return this.projectsRepository.save(project);
  }

  async update(context: RequestContext, id: string, dto: UpdateProjectDto) {
    const project = await this.findOne(context, id);

    // Capture previous values BEFORE any mutation so event diffs are correct
    const prev = {
      name: project.name,
      clientId: project.clientId,
      ownerId: project.ownerId,
      priority: project.priority,
      status: project.status,
      dueDate: project.dueDate ? project.dueDate.toISOString().slice(0, 10) : null,
    };

    if (dto.name !== undefined) project.name = dto.name;
    if (dto.description !== undefined) project.description = dto.description;
    if (dto.clientId !== undefined && !context.clientArea)
      project.clientId = dto.clientId;
    if (dto.stageId !== undefined) project.stageId = dto.stageId;
    if (dto.ownerId !== undefined) project.ownerId = dto.ownerId;
    if (dto.priority !== undefined) project.priority = dto.priority;
    if (dto.progress !== undefined) project.progress = dto.progress;
    if (dto.markerIds !== undefined) project.markerIds = dto.markerIds;
    if (dto.color !== undefined) project.color = dto.color;
    if (dto.isPublicPageEnabled !== undefined) {
      project.isPublicPageEnabled = dto.isPublicPageEnabled;
    }
    if (dto.publicPagePassword !== undefined) {
      project.publicPagePassword = dto.publicPagePassword;
    }
    if (dto.startDate !== undefined) {
      project.startDate = dto.startDate ? new Date(dto.startDate) : null;
    }
    if (dto.dueDate !== undefined) {
      project.dueDate = dto.dueDate ? new Date(dto.dueDate) : null;
    }

    if (dto.status !== undefined) {
      project.status = dto.status;

      if (dto.status === ProjectStatus.Completed && !project.completedAt) {
        project.completedAt = new Date();
        project.progress = 100;
      }

      if (dto.status !== ProjectStatus.Completed) {
        project.completedAt = null;
      }
    }

    if (dto.status === ProjectStatus.Archived) {
      project.archivedAt = new Date();
    }
    const saved =
      dto.status === ProjectStatus.Archived
        ? await saveWithArchivedActivities(
            this.projectsRepository,
            project,
            ActivityEntityType.Project,
          )
        : await this.projectsRepository.save(project);

    // Record events using captured prev values
    if (dto.status !== undefined && dto.status !== prev.status) {
      void this.recordEvent(
        context, id,
        `Status: ${prev.status} → ${dto.status}`,
        { field: 'status', from: prev.status, to: dto.status },
      );
    }
    if (dto.priority !== undefined && dto.priority !== prev.priority) {
      void this.recordEvent(
        context, id,
        `Prioridade: ${prev.priority ?? '–'} → ${dto.priority}`,
        { field: 'priority', from: prev.priority, to: dto.priority },
      );
    }
    if (dto.ownerId !== undefined && dto.ownerId !== prev.ownerId) {
      void this.recordEvent(
        context, id,
        `Responsável atualizado`,
        { field: 'ownerId', from: prev.ownerId ?? null, to: dto.ownerId ?? null },
      );
    }
    if (dto.dueDate !== undefined) {
      const newDate = dto.dueDate ? new Date(dto.dueDate).toISOString().slice(0, 10) : null;
      if (prev.dueDate !== newDate) {
        void this.recordEvent(
          context, id,
          `Data limite: ${prev.dueDate ?? 'sem data'} → ${newDate ?? 'sem data'}`,
          { field: 'dueDate', from: prev.dueDate, to: newDate },
        );
      }
    }
    if (dto.clientId !== undefined && dto.clientId !== prev.clientId) {
      // The tasks follow the project's client (Client Area scope), and the
      // client's Owner follows them (2026-12-06).
      if (saved.clientId) {
        await this.tasksRepository.update(
          {
            tenantId: context.tenantId,
            workspaceId: context.workspaceId,
            projectId: id,
          },
          { clientId: saved.clientId },
        );
        await this.tasksRepository.manager.query(
          `INSERT INTO agency_task_followers (tenant_id, workspace_id, task_id, user_id)
           SELECT DISTINCT task.tenant_id, task.workspace_id, task.id, membership.user_id
             FROM agency_tasks task
             JOIN client_area_memberships membership
               ON membership.tenant_id = task.tenant_id
              AND membership.workspace_id = task.workspace_id
              AND membership.agency_client_id = task.client_id
              AND membership.role = 'client_owner'
              AND membership.status = 'active'
            WHERE task.tenant_id = $1 AND task.workspace_id = $2 AND task.project_id = $3
           ON CONFLICT (task_id, user_id) DO NOTHING`,
          [context.tenantId, context.workspaceId, id],
        );
      }
      void this.recordEvent(
        context, id,
        `Cliente atualizado`,
        { field: 'clientId', from: prev.clientId ?? null, to: dto.clientId ?? null },
      );
    }
    if (dto.name !== undefined && dto.name !== prev.name) {
      void this.recordEvent(
        context, id,
        `Nome: "${prev.name}" → "${dto.name}"`,
        { field: 'name', from: prev.name, to: dto.name },
      );
    }

    return saved;
  }

  async archive(context: RequestContext, id: string) {
    const project = await this.findOne(context, id);

    project.status = ProjectStatus.Archived;
    project.archivedAt = new Date();

    const saved = await saveWithArchivedActivities(
      this.projectsRepository,
      project,
      ActivityEntityType.Project,
    );
    void this.recordEvent(context, id, 'Projeto arquivado');

    return saved;
  }

  async remove(context: RequestContext, id: string) {
    const project = await this.projectsRepository.findOne({
      where: {
        id,
        ...clientProjectWhere(context),
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
      },
    });

    if (!project) {
      throw new NotFoundException('Project not found');
    }

    const remainingTasks = await this.tasksRepository.count({
      where: {
        projectId: id,
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
      },
    });

    if (remainingTasks > 0) {
      throw new BadRequestException(
        'Não é possível excluir o projeto enquanto houver tarefas vinculadas. Exclua ou mova as tarefas primeiro.',
      );
    }

    await this.eventsRepository.delete({ projectId: id });
    await this.followersRepository.delete({ projectId: id });
    await this.attachmentsRepository.delete({ projectId: id });

    await this.projectsRepository.delete(project.id);

    return { deleted: true };
  }
}

import { Injectable, NotFoundException } from '@nestjs/common';
import { ActivitiesService } from '../../activities/services/activities.service';
import {
  ActivityEntityType,
  ActivityRelationType,
  ActivityVisibility,
} from '../../activities/enums';
import type { ProjectRequestContext } from '../client-area/projects-client-area.context';
import type {
  CompleteProjectActivityDto,
  CreateProjectActivityDto,
} from '../dto';
import { ProjectsCrudService } from './projects-crud.service';

/**
 * 2026-12-03 — the activities of one project, for the project's Atividades
 * tab in the Client Area. The project is read through `ProjectsCrudService`,
 * which confines it to the client (404 otherwise); an activity is reached only
 * through its link to that project. The general `/agency/activities` routes
 * stay internal.
 */
@Injectable()
export class ProjectActivitiesService {
  constructor(
    private readonly projects: ProjectsCrudService,
    private readonly activities: ActivitiesService,
  ) {}

  private async linked(context: ProjectRequestContext, projectId: string) {
    await this.projects.findOne(context, projectId);
    const rows = await this.activities.listByContext(
      context,
      ActivityEntityType.Project,
      projectId,
    );
    // A private activity is only its author's (or assignee's).
    return rows.filter(
      (row) =>
        row.visibility !== ActivityVisibility.Private ||
        row.createdById === context.userId ||
        row.assignedToId === context.userId,
    );
  }

  list(context: ProjectRequestContext, projectId: string) {
    return this.linked(context, projectId);
  }

  async create(
    context: ProjectRequestContext,
    projectId: string,
    dto: CreateProjectActivityDto,
  ) {
    await this.projects.findOne(context, projectId);
    return this.activities.create(context, {
      type: dto.type,
      summary: dto.summary,
      note: dto.note ?? null,
      dueAt: dto.dueAt ?? null,
      ...(dto.priority ? { priority: dto.priority } : {}),
      sourceModule: 'projects',
      visibility: ActivityVisibility.Workspace,
      metadata: { projectId },
      entityType: ActivityEntityType.Project,
      entityId: projectId,
      relationType: ActivityRelationType.RelatedTo,
    });
  }

  async complete(
    context: ProjectRequestContext,
    projectId: string,
    activityId: string,
    dto: CompleteProjectActivityDto,
  ) {
    const rows = await this.linked(context, projectId);
    if (!rows.some((row) => row.id === activityId))
      throw new NotFoundException('Activity not found');
    return this.activities.complete(context, activityId, {
      feedback: dto.feedback ?? null,
    });
  }
}

import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ClientAreaExposed } from '../../client-area/client-area.decorators';
import { PermissionsGuard, RequirePermission } from '../../permissions';
import { ProjectsClientAreaInterceptor } from '../client-area/projects-client-area.interceptor';
import { ProjectVisibilityInterceptor } from '../client-area/project-visibility.interceptor';
import {
  AuthorizedContext,
  type AuthorizedRequestContext,
} from '../client-area/projects-client-area.context';
import { CompleteProjectActivityDto, CreateProjectActivityDto } from '../dto';
import { ProjectActivitiesService } from '../services/project-activities.service';

/**
 * 2026-12-03 — the project's Atividades tab in the Client Area: list, create
 * and complete the activities linked to one project. Read like the project;
 * writing follows the task grants (Operator and Manager levels).
 */
@UseGuards(JwtAuthGuard, PermissionsGuard)
@UseInterceptors(ProjectVisibilityInterceptor, ProjectsClientAreaInterceptor)
@Controller('agency/projects/:projectId/activities')
export class ProjectActivitiesController {
  constructor(private readonly projectActivities: ProjectActivitiesService) {}

  @Get()
  @RequirePermission('agency.projects.project.view.assigned')
  @ClientAreaExposed('agency_projects')
  list(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
  ) {
    return this.projectActivities.list(context, projectId);
  }

  @Post()
  @RequirePermission('agency.tasks.task.create.assigned')
  @ClientAreaExposed('agency_projects')
  create(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() dto: CreateProjectActivityDto,
  ) {
    return this.projectActivities.create(context, projectId, dto);
  }

  @Post(':activityId/complete')
  @RequirePermission('agency.tasks.task.update.assigned')
  @ClientAreaExposed('agency_projects')
  complete(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('activityId', ParseUUIDPipe) activityId: string,
    @Body() dto: CompleteProjectActivityDto,
  ) {
    return this.projectActivities.complete(context, projectId, activityId, dto);
  }
}

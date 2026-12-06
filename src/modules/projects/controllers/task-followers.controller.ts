import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ClientAreaExposed } from '../../client-area/client-area.decorators';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import {
  PermissionsGuard,
  RequireAnyPermission,
  RequirePermission,
} from '../../permissions';
import {
  AuthorizedContext,
  type AuthorizedRequestContext,
} from '../client-area/projects-client-area.context';
import { ProjectVisibilityInterceptor } from '../client-area/project-visibility.interceptor';
import { ProjectsClientAreaInterceptor } from '../client-area/projects-client-area.interceptor';
import { FollowersService } from '../services/followers.service';

/** 2026-12-06 — followers of a task; who may change them is decided by FollowersService. */
@UseGuards(JwtAuthGuard, PermissionsGuard)
@UseInterceptors(ProjectVisibilityInterceptor, ProjectsClientAreaInterceptor)
@Controller('agency/projects/tasks/:taskId/followers')
export class TaskFollowersController {
  constructor(private readonly followers: FollowersService) {}

  @Get()
  @RequirePermission('agency.projects.project.view.assigned')
  @ClientAreaExposed('agency_projects')
  list(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('taskId') taskId: string,
  ) {
    return this.followers.list(context, 'task', taskId);
  }

  @Get('candidates')
  @RequirePermission('agency.projects.project.view.assigned')
  @ClientAreaExposed('agency_projects')
  candidates(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('taskId') taskId: string,
  ) {
    return this.followers.candidates(context, 'task', taskId);
  }

  @Post()
  @RequirePermission('agency.tasks.task.manage.department')
  @ClientAreaExposed('agency_projects')
  add(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('taskId') taskId: string,
    @Body() body: { userId: string; userName?: string },
  ) {
    return this.followers.add(
      context,
      'task',
      taskId,
      body?.userId,
      body?.userName ?? '',
    );
  }

  /** 2026-12-06 — the caller stops following (declared before `:followerId`). */
  @Delete('me')
  @RequireAnyPermission(
    'agency.projects.project.view.assigned',
    'agency.tasks.task.update.assigned',
  )
  @ClientAreaExposed('agency_projects')
  leave(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('taskId') taskId: string,
  ) {
    return this.followers.leave(context, 'task', taskId);
  }

  @Delete(':followerId')
  @RequirePermission('agency.tasks.task.manage.department')
  @ClientAreaExposed('agency_projects')
  remove(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('taskId') taskId: string,
    @Param('followerId') followerId: string,
  ) {
    return this.followers.remove(context, 'task', taskId, followerId);
  }
}

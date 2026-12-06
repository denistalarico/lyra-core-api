import { ClientAreaExposed } from '../../client-area/client-area.decorators';
import { ProjectsClientAreaInterceptor } from '../client-area/projects-client-area.interceptor';
import { ProjectVisibilityInterceptor } from '../client-area/project-visibility.interceptor';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import {
  DangerousAction,
  PermissionsGuard,
  RequireAnyPermission,
  RequirePermission,
} from '../../permissions';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';

const ATTACHMENT_UPLOAD_OPTIONS = {
  storage: memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
};
import { ProjectFollowersAttachmentsService } from '../services/project-followers-attachments.service';
import { FollowersService } from '../services/followers.service';
import {
  AuthorizedContext,
  type AuthorizedRequestContext,
} from '../client-area/projects-client-area.context';

@UseGuards(JwtAuthGuard, PermissionsGuard)
@UseInterceptors(ProjectVisibilityInterceptor, ProjectsClientAreaInterceptor)
@Controller('agency/projects/:projectId')
export class ProjectFollowersAttachmentsController {
  constructor(
    private readonly svc: ProjectFollowersAttachmentsService,
    private readonly followers: FollowersService,
  ) {}

  // ── Followers (2026-12-06: rules in FollowersService) ──────────────────────

  @Get('followers')
  @RequirePermission('agency.projects.project.view.assigned')
  @ClientAreaExposed('agency_projects')
  listFollowers(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('projectId') projectId: string,
  ) {
    return this.followers.list(context, 'project', projectId);
  }

  @Get('followers/candidates')
  @RequirePermission('agency.projects.project.view.assigned')
  @ClientAreaExposed('agency_projects')
  listFollowerCandidates(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('projectId') projectId: string,
  ) {
    return this.followers.candidates(context, 'project', projectId);
  }

  @Post('followers')
  @RequirePermission('agency.projects.project.update.department')
  @ClientAreaExposed('agency_projects')
  addFollower(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('projectId') projectId: string,
    @Body() body: { userId: string; userName?: string },
  ) {
    return this.followers.add(
      context,
      'project',
      projectId,
      body?.userId,
      body?.userName ?? '',
    );
  }

  /** 2026-12-06 — the caller stops following (declared before `:followerId`). */
  @Delete('followers/me')
  @RequireAnyPermission(
    'agency.projects.project.view.assigned',
    'agency.tasks.task.update.assigned',
  )
  @ClientAreaExposed('agency_projects')
  leaveFollowers(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('projectId') projectId: string,
  ) {
    return this.followers.leave(context, 'project', projectId);
  }

  @Delete('followers/:followerId')
  @RequireAnyPermission(
    'agency.projects.project.archive.department',
    'agency.projects.project.archive.own',
  )
  @ClientAreaExposed('agency_projects')
  removeFollower(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('projectId') projectId: string,
    @Param('followerId') followerId: string,
  ) {
    return this.followers.remove(context, 'project', projectId, followerId);
  }

  // ── Attachments ────────────────────────────────────────────────────────────

  @Get('attachments')
  @RequirePermission('agency.projects.project.view.assigned')
  @ClientAreaExposed('agency_projects')
  listAttachments(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('projectId') projectId: string,
  ) {
    return this.svc.listAttachments(context, projectId);
  }

  @Post('attachments')
  @RequirePermission('agency.projects.project.update.department')
  @UseInterceptors(FileInterceptor('file', ATTACHMENT_UPLOAD_OPTIONS))
  @ClientAreaExposed('agency_projects')
  uploadAttachment(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('projectId') projectId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('No file provided');
    return this.svc.uploadAttachment(context, projectId, file);
  }

  @Delete('attachments/:attachmentId')
  @RequireAnyPermission(
    'agency.projects.project.archive.department',
    'agency.projects.project.archive.own',
  )
  @DangerousAction()
  deleteAttachment(
    @AuthorizedContext() context: AuthorizedRequestContext,
    @Param('projectId') projectId: string,
    @Param('attachmentId') attachmentId: string,
  ) {
    return this.svc.deleteAttachment(context, projectId, attachmentId);
  }
}

import {
  Injectable,
  NotFoundException,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Observable } from 'rxjs';
import { DataSource } from 'typeorm';
import { getAuthorizedContext } from '../../../common/context/authorized-context.decorator';
import {
  isUuid,
  type ClientAreaRequest,
} from '../../client-area/client-area.types';
import { projectClientRoutePath } from './projects-client-area-scope.service';
import type { ProjectRequestContext } from './projects-client-area.context';
import {
  canSee,
  clientAreaFollowsOnly,
  followsOnly,
} from './project-visibility';

/**
 * 2026-12-06 — the single gate for a Member opening a project or a task by id
 * (Agency and Client Area): what they do not follow answers 404, as if it did
 * not exist. Lists are narrowed by each service (`project-visibility.ts`).
 * The agency in its own Client Area (self-context) is its Owner: no gate.
 */
@Injectable()
export class ProjectVisibilityInterceptor implements NestInterceptor {
  constructor(@InjectDataSource('agency') private readonly db: DataSource) {}

  async intercept(
    execution: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const request = execution.switchToHttp().getRequest<ClientAreaRequest>();
    const context = this.context(request);
    if (context && followsOnly(context)) {
      const path = projectClientRoutePath(
        (request.route as { path?: string } | undefined)?.path ?? '',
      );
      const params = (request.params ?? {}) as Record<
        string,
        string | undefined
      >;
      const body = (
        request.body && typeof request.body === 'object' ? request.body : {}
      ) as Record<string, unknown>;
      const taskId =
        params.taskId ??
        (/^\/agency\/projects\/tasks\/:id(\/|$)/.test(path)
          ? params.id
          : undefined);
      const projectIds = [
        params.projectId ??
          (/^\/agency\/projects\/:id(\/|$)/.test(path) ? params.id : undefined),
        request.method !== 'GET' && typeof body.projectId === 'string'
          ? body.projectId
          : undefined,
      ];
      const query = (sql: string, values: unknown[]) =>
        this.db.query<unknown[]>(sql, values);
      if (isUuid(taskId) && !(await canSee(query, context, 'task', taskId)))
        throw new NotFoundException('Task not found');
      for (const projectId of projectIds)
        if (
          isUuid(projectId) &&
          !(await canSee(query, context, 'project', projectId))
        )
          throw new NotFoundException('Project not found');
    }
    return next.handle();
  }

  private context(request: ClientAreaRequest): ProjectRequestContext | null {
    if (request.clientAreaSelfContext) return null;
    const client = request.clientAreaContext;
    if (client)
      return {
        tenantId: client.tenantId,
        workspaceId: client.workspaceId,
        userId: client.userId,
        clientArea: {
          agencyClientId: client.agencyClientId,
          followersOnly: clientAreaFollowsOnly(client),
        },
      };
    return getAuthorizedContext(request);
  }
}

import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { extractLoginContext } from '../../auth/utils/login-context.util';
import { ADMIN_PERMISSIONS_METADATA } from '../decorators/require-admin-permissions.decorator';
import { AdminAccessService } from '../services/admin-access.service';
import { AdminAuditService } from '../services/admin-audit.service';
import type {
  AdminPrincipal,
  PlatformAdminPermission,
} from '../types/admin-access.types';

export type AdminAuthenticatedRequest = Request & {
  adminPrincipal?: AdminPrincipal;
};

@Injectable()
export class AdminAccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly accessService: AdminAccessService,
    @Optional() private readonly auditService?: AdminAuditService,
  ) {}

  private readonly logger = new Logger(AdminAccessGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<AdminAuthenticatedRequest>();
    const principal = request.adminPrincipal;

    if (!principal) {
      throw new UnauthorizedException('Administrative principal is required.');
    }

    if (principal.sessionContext !== 'admin') {
      throw new ForbiddenException('Invalid administrative session context.');
    }

    const required =
      this.reflector.getAllAndOverride<
        readonly PlatformAdminPermission[] | undefined
      >(ADMIN_PERMISSIONS_METADATA, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];

    if (
      !this.accessService.hasAllPermissions(principal.permissions, required)
    ) {
      this.auditDenied(request, principal, required);
      throw new ForbiddenException('Administrative permission denied.');
    }

    return true;
  }

  /** Best effort: a failed audit write must never turn a 403 into a 500. */
  private auditDenied(
    request: AdminAuthenticatedRequest,
    principal: AdminPrincipal,
    required: readonly PlatformAdminPermission[],
  ): void {
    if (!this.auditService) return;
    let ipAddress: string | null = null;
    let userAgent: string | null = null;
    try {
      const client = extractLoginContext(request);
      ipAddress = client.ipAddress;
      userAgent = client.userAgent;
    } catch {
      // Context unavailable (non-HTTP caller); audit without it.
    }
    void this.auditService
      .record({
        actorAdminId: principal.adminId,
        actorUserId: principal.userId,
        action: 'admin.access.denied',
        targetType: 'admin_route',
        targetId: `${request.method ?? 'GET'} ${
          (request.route as { path?: string } | undefined)?.path ??
          request.path ??
          ''
        }`.slice(0, 160),
        outcome: 'denied',
        ipAddress,
        userAgent,
        metadata: {
          reason: 'missing_permission',
          requiredPermissions: [...required],
        },
      })
      .catch(() => this.logger.warn('Could not record the access denial.'));
  }
}

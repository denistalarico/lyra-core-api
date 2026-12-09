import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { RequireAdminPermissions } from '../decorators/require-admin-permissions.decorator';
import { ListAdminAuditEventsQueryDto } from '../dto/admin-customers.dto';
import {
  AdminAccessGuard,
  type AdminAuthenticatedRequest,
} from '../guards/admin-access.guard';
import { AdminAuthenticationGuard } from '../guards/admin-authentication.guard';
import { AdminBrowserOriginGuard } from '../guards/admin-browser-origin.guard';
import { AdminAuditQueryService } from '../services/admin-audit-query.service';

@Controller('admin/audit-events')
@UseGuards(AdminBrowserOriginGuard, AdminAuthenticationGuard, AdminAccessGuard)
export class AdminAuditEventsController {
  constructor(private readonly auditQuery: AdminAuditQueryService) {}

  @Get()
  @RequireAdminPermissions('admin.audit.read')
  list(
    @Query() query: ListAdminAuditEventsQueryDto,
    @Req() request: AdminAuthenticatedRequest,
  ) {
    return this.auditQuery.list(request.adminPrincipal!, query);
  }
}

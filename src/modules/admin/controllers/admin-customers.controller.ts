import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { extractLoginContext } from '../../auth/utils/login-context.util';
import { RequireAdminPermissions } from '../decorators/require-admin-permissions.decorator';
import { ListAdminCustomersQueryDto } from '../dto/admin-customers.dto';
import {
  AdminAccessGuard,
  type AdminAuthenticatedRequest,
} from '../guards/admin-access.guard';
import { AdminAuthenticationGuard } from '../guards/admin-authentication.guard';
import { AdminBrowserOriginGuard } from '../guards/admin-browser-origin.guard';
import { AdminCustomersService } from '../services/admin-customers.service';

@Controller('admin/customers')
@UseGuards(AdminBrowserOriginGuard, AdminAuthenticationGuard, AdminAccessGuard)
export class AdminCustomersController {
  constructor(private readonly customers: AdminCustomersService) {}

  @Get()
  @RequireAdminPermissions('admin.customers.read')
  list(@Query() query: ListAdminCustomersQueryDto) {
    return this.customers.list(query);
  }

  @Get(':tenantId')
  @RequireAdminPermissions('admin.customers.read')
  detail(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Req() request: AdminAuthenticatedRequest,
  ) {
    const context = extractLoginContext(request);
    return this.customers.detail(request.adminPrincipal!, tenantId, {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
    });
  }
}

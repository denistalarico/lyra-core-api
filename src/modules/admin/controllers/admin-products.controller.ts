import { Controller, Get, UseGuards } from '@nestjs/common';
import { RequireAdminPermissions } from '../decorators/require-admin-permissions.decorator';
import { AdminAccessGuard } from '../guards/admin-access.guard';
import { AdminAuthenticationGuard } from '../guards/admin-authentication.guard';
import { AdminBrowserOriginGuard } from '../guards/admin-browser-origin.guard';
import { AdminProductsService } from '../services/admin-products.service';

@Controller('admin/products')
@UseGuards(AdminBrowserOriginGuard, AdminAuthenticationGuard, AdminAccessGuard)
export class AdminProductsController {
  constructor(private readonly products: AdminProductsService) {}

  @Get()
  @RequireAdminPermissions('admin.products.read')
  list() {
    return this.products.list();
  }
}

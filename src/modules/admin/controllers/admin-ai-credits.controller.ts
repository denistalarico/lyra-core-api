import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  AiCreditPeriodQueryDto,
  AiCreditStatementQueryDto,
  aiCreditPeriod,
} from '../../ai-credits/ai-credit-query.dto';
import { AiCreditWalletService } from '../../ai-credits/ai-credit-wallet.service';
import { extractLoginContext } from '../../auth/utils/login-context.util';
import { RequireAdminPermissions } from '../decorators/require-admin-permissions.decorator';
import {
  AdjustAiCreditsDto,
  GrantAiCreditsDto,
  ReverseAiCreditsDto,
} from '../dto/admin-ai-credits.dto';
import {
  AdminAccessGuard,
  type AdminAuthenticatedRequest,
} from '../guards/admin-access.guard';
import { AdminAuthenticationGuard } from '../guards/admin-authentication.guard';
import { AdminBrowserOriginGuard } from '../guards/admin-browser-origin.guard';
import { AdminAiCreditsService } from '../services/admin-ai-credits.service';

/** `:tenantId` is the beneficiary, as in `admin/customers`. */
@Controller('admin/ai-credits/wallets/:tenantId')
@UseGuards(AdminBrowserOriginGuard, AdminAuthenticationGuard, AdminAccessGuard)
export class AdminAiCreditsController {
  constructor(
    private readonly credits: AdminAiCreditsService,
    private readonly wallets: AiCreditWalletService,
  ) {}

  @Get()
  @RequireAdminPermissions('admin.ai_credits.read')
  wallet(@Param('tenantId', new ParseUUIDPipe()) tenantId: string) {
    return this.credits.wallet(tenantId);
  }

  @Get('entries')
  @RequireAdminPermissions('admin.ai_credits.read')
  entries(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Query() query: AiCreditStatementQueryDto,
  ) {
    return this.wallets.statement(tenantId, {
      before: query.before,
      limit: query.limit,
      audit: true,
    });
  }

  @Get('consumption')
  @RequireAdminPermissions('admin.ai_credits.read')
  consumption(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Query() query: AiCreditPeriodQueryDto,
  ) {
    return this.wallets.consumption(tenantId, aiCreditPeriod(query));
  }

  @Post('grants')
  @HttpCode(200)
  @RequireAdminPermissions('admin.ai_credits.manage')
  grant(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Body() dto: GrantAiCreditsDto,
    @Req() request: AdminAuthenticatedRequest,
  ) {
    return this.credits.grant(
      request.adminPrincipal!,
      tenantId,
      dto,
      extractLoginContext(request),
    );
  }

  @Post('adjustments')
  @HttpCode(200)
  @RequireAdminPermissions('admin.ai_credits.manage')
  adjust(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Body() dto: AdjustAiCreditsDto,
    @Req() request: AdminAuthenticatedRequest,
  ) {
    return this.credits.adjust(
      request.adminPrincipal!,
      tenantId,
      dto,
      extractLoginContext(request),
    );
  }

  @Post('reversals')
  @HttpCode(200)
  @RequireAdminPermissions('admin.ai_credits.manage')
  reverse(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Body() dto: ReverseAiCreditsDto,
    @Req() request: AdminAuthenticatedRequest,
  ) {
    return this.credits.reverse(
      request.adminPrincipal!,
      tenantId,
      dto,
      extractLoginContext(request),
    );
  }
}

import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuthenticatedUser } from '../auth/decorators/authenticated-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthTokenPayload } from '../auth/types/auth-token-payload.type';
import { PermissionsGuard, RequirePermission } from '../permissions';
import {
  AiCreditPeriodQueryDto,
  AiCreditStatementQueryDto,
  aiCreditPeriod,
} from './ai-credit-query.dto';
import { AiCreditWalletService } from './ai-credit-wallet.service';

/**
 * The agency's OWN wallet, read only. The beneficiary is the token's tenant,
 * never a parameter: the wallets of its clients are theirs.
 */
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('agency/ai-credits')
export class AgencyAiCreditsController {
  constructor(private readonly wallets: AiCreditWalletService) {}

  @Get()
  @RequirePermission('agency.settings.billing.view.owner_only')
  balance(@AuthenticatedUser() user: AuthTokenPayload) {
    return this.wallets.balance(user.tenantId);
  }

  @Get('entries')
  @RequirePermission('agency.settings.billing.view.owner_only')
  entries(
    @AuthenticatedUser() user: AuthTokenPayload,
    @Query() query: AiCreditStatementQueryDto,
  ) {
    return this.wallets.statement(user.tenantId, {
      before: query.before,
      limit: query.limit,
    });
  }

  @Get('consumption')
  @RequirePermission('agency.settings.billing.view.owner_only')
  consumption(
    @AuthenticatedUser() user: AuthTokenPayload,
    @Query() query: AiCreditPeriodQueryDto,
  ) {
    return this.wallets.consumption(user.tenantId, aiCreditPeriod(query));
  }
}

import {
  Controller,
  ForbiddenException,
  Get,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  AiCreditPeriodQueryDto,
  AiCreditStatementQueryDto,
  aiCreditPeriod,
} from '../../ai-credits/ai-credit-query.dto';
import { AiCreditWalletService } from '../../ai-credits/ai-credit-wallet.service';
import { ClientAreaContextData } from '../client-area.decorators';
import type { ClientAreaContext } from '../client-area.types';
import {
  ClientAreaAuthGuard,
  ClientAreaEnabledGuard,
  ClientAreaMembershipGuard,
} from '../guards/client-area.guards';

/**
 * AI-ECO-E3.1 — the client's own wallet, read only, for the company's Owner.
 * The beneficiary comes from the membership, never from the request. No
 * provider cost, admin reason or agency user ever leaves here.
 */
@Controller('client-area/companies/:companyContextId/ai-credits')
@UseGuards(
  ClientAreaEnabledGuard,
  ClientAreaAuthGuard,
  ClientAreaMembershipGuard,
)
export class ClientAreaAiCreditsController {
  constructor(private readonly wallets: AiCreditWalletService) {}

  @Get()
  async balance(@ClientAreaContextData() ctx: ClientAreaContext) {
    return this.wallets.balance(await this.beneficiary(ctx));
  }

  @Get('entries')
  async entries(
    @ClientAreaContextData() ctx: ClientAreaContext,
    @Query() query: AiCreditStatementQueryDto,
  ) {
    return this.wallets.statement(await this.beneficiary(ctx), {
      before: query.before,
      limit: query.limit,
    });
  }

  @Get('consumption')
  async consumption(
    @ClientAreaContextData() ctx: ClientAreaContext,
    @Query() query: AiCreditPeriodQueryDto,
  ) {
    return this.wallets.consumption(
      await this.beneficiary(ctx),
      aiCreditPeriod(query),
    );
  }

  private beneficiary(ctx: ClientAreaContext): Promise<string | null> {
    if (ctx.role !== 'client_owner')
      throw new ForbiddenException('Only the Owner can see the AI credits.');
    return this.wallets.beneficiaryOfClient(ctx.tenantId, ctx.agencyClientId);
  }
}

import { Controller, Get, UseGuards } from '@nestjs/common';
import type {
  ClientAreaContext,
  ClientAreaSelfContext,
} from '../client-area/client-area.types';
import {
  ClientAreaContextData,
  ClientAreaSelfContextData,
  RequireClientAreaModule,
} from '../client-area/client-area.decorators';
import {
  ClientAreaAuthGuard,
  ClientAreaMembershipGuard,
  ClientAreaSelfContextGuard,
} from '../client-area/guards/client-area.guards';
import { ClientAreaOverviewService } from './client-area-overview.service';
import { SocialInsightsService } from '../social-planner/services/social-insights.service';
import { toCompanyAwareScope } from '../client-area/client-area-scope';

/**
 * 2026-12-03 — the Overview header strip (news ticker) and, for a company
 * with the Planner, the Social Overview's "O que está em alta" and "Datas
 * comemorativas". Public feeds only; the niche follows the company's Business
 * Mode (the agency's own area reads as Marketing). A company without the
 * Planner gets the ticker alone.
 */
function insightsForOverview<T extends { ticker: unknown; segment: unknown; generatedAt: string; trends: unknown; trendsCollectingSince: unknown; dates: unknown }>(
  insights: T,
  withSocial: boolean,
) {
  return withSocial
    ? insights
    : { generatedAt: insights.generatedAt, segment: insights.segment, ticker: insights.ticker };
}
@Controller('client-area/companies/:companyContextId/overview')
@UseGuards(ClientAreaAuthGuard, ClientAreaMembershipGuard)
@RequireClientAreaModule('overview')
export class ClientAreaOverviewController {
  constructor(
    private readonly overview: ClientAreaOverviewService,
    private readonly insights: SocialInsightsService,
  ) {}
  @Get() get(@ClientAreaContextData() context: ClientAreaContext) {
    return this.overview.get(context);
  }
  @Get('insights')
  async getInsights(@ClientAreaContextData() context: ClientAreaContext) {
    const planner = context.memberAccess?.social_planner;
    return insightsForOverview(
      await this.insights.getInsights(toCompanyAwareScope(context)),
      Boolean(planner?.available && planner.level),
    );
  }
}

@Controller('client-area/self/unified-overview')
@UseGuards(ClientAreaAuthGuard, ClientAreaSelfContextGuard)
@RequireClientAreaModule('overview')
export class ClientAreaSelfOverviewController {
  constructor(
    private readonly overview: ClientAreaOverviewService,
    private readonly insights: SocialInsightsService,
  ) {}
  @Get() get(@ClientAreaSelfContextData() context: ClientAreaSelfContext) {
    return this.overview.getSelf(context);
  }
  @Get('insights')
  async getInsights(@ClientAreaSelfContextData() context: ClientAreaSelfContext) {
    const planner = context.memberAccess?.social_planner;
    return insightsForOverview(
      await this.insights.getInsights({
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
        agencyClientId: null,
        companyContextId: null,
      }),
      Boolean(planner?.available && planner.level),
    );
  }
}

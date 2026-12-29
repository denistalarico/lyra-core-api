import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { resolveCompanyAwareScope } from '../../../common/context/company-aware-scope';
import { RequestContextData } from '../../../common/context/request-context.decorator';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ClientAreaExposed } from '../../client-area/client-area.decorators';
import {
  PermissionsGuard,
  RequirePermission,
  RequireProductEntitlement,
} from '../../permissions';
import { SelectSocialOrganicAssetsDto } from './dto/select-social-organic-assets.dto';
import {
  StartSocialOrganicConnectionDto,
  type SocialOrganicConnectionMode,
} from './dto/start-social-organic-connection.dto';
import { UpdateSocialOrganicAssetTimezoneDto } from './dto/update-social-organic-asset-timezone.dto';
import { DisconnectSocialOrganicConnectionQueryDto } from './dto/disconnect-social-organic-connection.query.dto';
import { SocialOrganicConnectionService } from './social-organic-connection.service';
import { SocialOrganicYoutubeService } from './social-organic-youtube.service';
import { SelectYoutubeChannelDto } from './dto/select-youtube-channel.dto';
import { SocialOrganicOAuthService } from './social-organic-oauth.service';
import { MetaOrganicHealthService } from '../providers/meta/meta-organic-health.service';
import { RequestSocialOrganicSyncDto } from '../analytics/dto/request-social-organic-sync.dto';
import { SocialOrganicSyncRunService } from '../analytics/social-organic-sync-run.service';
import { TiktokCreatorInfoService } from '../providers/tiktok/tiktok-creator-info.service';

const SOCIAL_INTEGRATIONS_PERMISSION =
  'social.settings.integrations.manage.admin';
const SOCIAL_ORGANIC_ANALYTICS_PERMISSION =
  'social.analytics.organic.view.operational';

export const CONNECTION_MODES: Record<
  SocialOrganicConnectionMode,
  { provider: string; allowedAssetTypes: string[] }
> = {
  facebook: { provider: 'meta', allowedAssetTypes: ['facebook_page'] },
  instagram_facebook: {
    provider: 'meta',
    allowedAssetTypes: ['instagram_professional'],
  },
  instagram_direct: {
    provider: 'instagram',
    allowedAssetTypes: ['instagram_professional'],
  },
  // D-I9: the generic `oauth/:provider/*` routes carry TikTok as well.
  tiktok: { provider: 'tiktok', allowedAssetTypes: ['tiktok_account'] },
  // Same TikTok channel, authorized through the TikTok for Business app.
  tiktok_business: {
    provider: 'tiktok_business',
    allowedAssetTypes: ['tiktok_business_account'],
  },
  linkedin: {
    provider: 'linkedin',
    allowedAssetTypes: ['linkedin_organization'],
  },
  // Threads use case of the Meta app: its own app ID/secret and host.
  threads: { provider: 'threads', allowedAssetTypes: ['threads_account'] },
  // X: OAuth 2.0 with PKCE; dormant until its app credentials are configured.
  x: { provider: 'x', allowedAssetTypes: ['x_account'] },
};

@Controller('social/organic')
export class SocialOrganicController {
  constructor(
    private readonly oauth: SocialOrganicOAuthService,
    private readonly connections: SocialOrganicConnectionService,
    private readonly health: MetaOrganicHealthService,
    private readonly analyticsRuns: SocialOrganicSyncRunService,
    private readonly youtube: SocialOrganicYoutubeService,
    private readonly tiktokCreator: TiktokCreatorInfoService,
  ) {}

  @Get('connections')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(SOCIAL_INTEGRATIONS_PERMISSION)
  async list(@RequestContextData() ctx: RequestContext) {
    const items = await this.connections.list(this.requireScope(ctx));
    return { items, total: items.length };
  }

  @Post('oauth/:provider/connect')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(SOCIAL_INTEGRATIONS_PERMISSION)
  connect(
    @RequestContextData() ctx: RequestContext,
    @Param('provider') provider: string,
    @Body() dto: StartSocialOrganicConnectionDto = { mode: 'facebook' },
  ) {
    const scope = this.requireScope(ctx);
    const connector = CONNECTION_MODES[dto.mode];
    if (!connector || connector.provider !== provider) {
      throw new BadRequestException('invalid_connection');
    }
    return this.oauth.start({
      ...scope,
      userId: ctx.userId ?? null,
      provider,
      connectionMode: dto.mode,
      allowedAssetTypes: connector.allowedAssetTypes,
    });
  }

  /** Public callback; the single-use, TTL'd state is its authorization. */
  @Get('oauth/:provider/callback')
  async callback(
    @Param('provider') provider: string,
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Query('error_reason') errorReason: string | undefined,
    @Query('error_description') errorDescription: string | undefined,
    @Res() response: Response,
  ) {
    const redirectUrl = await this.oauth.handleCallback({
      provider,
      code,
      state,
      error,
      errorReason,
      errorDescription,
    });
    return response.redirect(302, redirectUrl);
  }

  @Post('oauth/:provider/select')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(SOCIAL_INTEGRATIONS_PERMISSION)
  select(
    @RequestContextData() ctx: RequestContext,
    @Param('provider') provider: string,
    @Body() dto: SelectSocialOrganicAssetsDto,
  ) {
    const scope = this.requireScope(ctx);
    return this.oauth.select({
      ...scope,
      userId: ctx.userId ?? null,
      provider,
      connectionId: dto.connectionId,
      externalAssetIds: dto.externalAssetIds,
    });
  }

  /** D-I2: live `channels.list?mine=true` under the Google authorization. */
  @Get('youtube/channels')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(SOCIAL_INTEGRATIONS_PERMISSION)
  listYoutubeChannels(@RequestContextData() ctx: RequestContext) {
    return this.youtube.listChannels(this.requireScope(ctx));
  }

  @Post('youtube/select')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(SOCIAL_INTEGRATIONS_PERMISSION)
  selectYoutubeChannel(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: SelectYoutubeChannelDto,
  ) {
    return this.youtube.select({
      ...this.requireScope(ctx),
      userId: ctx.userId ?? null,
      channelId: dto.channelId,
    });
  }

  /**
   * TikTok requires `creator_info/query` before every post and that the user
   * sees these options (D-I10). Live, no cache. This route is the agency's;
   * the Client Area reads the same view through `publish-options`. Both ask for
   * the publishing key: whoever can schedule needs the options to do it.
   */
  @Get('assets/:assetId/tiktok/creator-info')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission('social.publishing.publication.create.manager')
  tiktokCreatorInfo(
    @RequestContextData() ctx: RequestContext,
    @Param('assetId', ParseUUIDPipe) assetId: string,
  ) {
    return this.tiktokCreator.read({ ...this.requireScope(ctx), assetId });
  }

  /**
   * F5 — the same read for who publishes in the Client Area: a Planner Manager
   * or a Publicador (the bridge scope adapter decides, and proves the account
   * belongs to the company).
   */
  @ClientAreaExposed('social_planner')
  @Get('assets/:assetId/tiktok/publish-options')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission('social.publishing.publication.create.manager')
  tiktokPublishOptions(
    @RequestContextData() ctx: RequestContext,
    @Param('assetId', ParseUUIDPipe) assetId: string,
  ) {
    return this.tiktokCreator.read({ ...this.requireScope(ctx), assetId });
  }

  @Delete('connections/:connectionId')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(SOCIAL_INTEGRATIONS_PERMISSION)
  disconnect(
    @RequestContextData() ctx: RequestContext,
    @Param('connectionId', ParseUUIDPipe) connectionId: string,
    @Query() query: DisconnectSocialOrganicConnectionQueryDto,
  ) {
    return this.connections.disconnect({
      ...this.requireScope(ctx),
      connectionId,
      // Absent = preserve. `cancel` is the explicit choice made in the dialog.
      scheduledPublications: query.scheduledPublications ?? 'preserve',
      actorUserId: ctx.userId ?? null,
    });
  }

  /** Confirmation preview: affected assets and their future publications. */
  @Get('connections/:connectionId/disconnect-impact')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(SOCIAL_INTEGRATIONS_PERMISSION)
  disconnectImpact(
    @RequestContextData() ctx: RequestContext,
    @Param('connectionId', ParseUUIDPipe) connectionId: string,
  ) {
    return this.connections.disconnectImpact({
      ...this.requireScope(ctx),
      connectionId,
    });
  }

  @Patch('assets/:assetId/timezone')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(SOCIAL_INTEGRATIONS_PERMISSION)
  updateAssetTimezone(
    @RequestContextData() ctx: RequestContext,
    @Param('assetId', ParseUUIDPipe) assetId: string,
    @Body() dto: UpdateSocialOrganicAssetTimezoneDto,
  ) {
    return this.connections.updateAssetTimezone({
      ...this.requireScope(ctx),
      assetId,
      timezone: dto.timezone,
    });
  }

  @Post('assets/:assetId/analytics/sync')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(SOCIAL_ORGANIC_ANALYTICS_PERMISSION)
  requestAnalyticsSync(
    @RequestContextData() ctx: RequestContext,
    @Param('assetId', ParseUUIDPipe) assetId: string,
    @Body() dto: RequestSocialOrganicSyncDto,
  ) {
    return this.analyticsRuns.request({
      ...this.requireScope(ctx),
      assetId,
      fromDate: dto.fromDate,
      toDate: dto.toDate,
    });
  }

  @Post('assets/:assetId/health')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(SOCIAL_INTEGRATIONS_PERMISSION)
  async checkAssetHealth(
    @RequestContextData() ctx: RequestContext,
    @Param('assetId', ParseUUIDPipe) assetId: string,
  ) {
    const result = await this.health.checkAsset({
      ...this.requireScope(ctx),
      assetId,
    });

    return {
      assetId: result.assetId,
      status: result.status,
      reason: result.reason,
      checkedAt: result.checkedAt.toISOString(),
    };
  }

  private requireScope(ctx: RequestContext) {
    return resolveCompanyAwareScope(ctx);
  }
}

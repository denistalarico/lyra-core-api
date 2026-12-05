import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { ClientAreaOAuthBinding } from '../../common/client-area-bridge/client-area-settings.registry';
import { toCompanyAwareScope } from '../client-area/client-area-scope';
import type { ClientAreaContext } from '../client-area/client-area.types';
import {
  CLIENT_AREA_GOOGLE_PROVIDERS,
  type ClientAreaGoogleProvider,
} from '../client-area/controllers/client-area-product-settings.controller';
import { Ga4SyncService } from '../social-ga4/ga4-sync.service';
import { SocialGoogleAuthorizationService } from '../social-google/social-google-authorization.service';
import { SocialGoogleOAuthService } from '../social-google/social-google-oauth.service';
import { SocialGoogleSelectionService } from '../social-google/social-google-selection.service';
import { SocialAdConnectionService } from '../social-integrations/services/social-ad-connection.service';
import { SocialAdSyncRunService } from '../social-integrations/services/social-ad-sync-run.service';
import { SocialOrganicConnectionService } from '../social-organic/connections/social-organic-connection.service';
import { SocialOrganicYoutubeService } from '../social-organic/connections/social-organic-youtube.service';

type Asset = {
  id: string;
  assetType: string;
  displayName: string | null;
  username: string | null;
  avatarUrl: string | null;
  status: string;
};
type Candidate = {
  externalAssetId: string;
  assetType: string;
  displayName: string | null;
  username: string | null;
};

/**
 * 2026-12-05 — Google Ads, GA4 and YouTube on the Client Area facade.
 *
 * Google keeps one authorization per identity and the products it backs, so
 * the card's "connection" is the product's authorization (its id is the
 * `connectionId`), the chosen account/property/channel are its assets, and an
 * authorized product with nothing chosen offers the candidates. Every step
 * is the canonical Google service on the company's scope; the OAuth attempt
 * itself is bound to this Client Area session (`client_area_binding`).
 */
@Injectable()
export class ClientAreaGoogleIntegrations {
  private readonly logger = new Logger(ClientAreaGoogleIntegrations.name);

  constructor(
    private readonly oauth: SocialGoogleOAuthService,
    private readonly authorizations: SocialGoogleAuthorizationService,
    private readonly selection: SocialGoogleSelectionService,
    private readonly youtube: SocialOrganicYoutubeService,
    private readonly organic: SocialOrganicConnectionService,
    private readonly ads: SocialAdConnectionService,
    private readonly adSync: SocialAdSyncRunService,
    private readonly ga4Sync: Ga4SyncService,
  ) {}

  async connect(
    ctx: ClientAreaContext,
    provider: ClientAreaGoogleProvider,
    clientAreaBinding: ClientAreaOAuthBinding,
  ) {
    const { authorizationUrl } = await this.oauth.start({
      scope: toCompanyAwareScope(ctx),
      userId: ctx.userId,
      product: CLIENT_AREA_GOOGLE_PROVIDERS[provider],
      clientAreaBinding,
    });
    return { authorizationUrl };
  }

  async confirm(
    ctx: ClientAreaContext,
    provider: ClientAreaGoogleProvider,
    sessionId: string,
  ) {
    await this.oauth.confirm({
      scope: toCompanyAwareScope(ctx),
      userId: ctx.userId,
      sessionId,
      clientAreaSessionId: ctx.sessionId,
    });
    return this.list(ctx, provider);
  }

  async list(ctx: ClientAreaContext, provider: ClientAreaGoogleProvider) {
    const scope = toCompanyAwareScope(ctx);
    const product = CLIENT_AREA_GOOGLE_PROVIDERS[provider];
    const status = await this.authorizations.getStatus(scope);
    const item = status.products.find((entry) => entry.product === product);
    if (!item || item.status !== 'connected' || !item.authorizationId)
      return { items: [] };
    const reauth = item.reauthRequired || !item.scopeGranted;

    let assets: Asset[];
    if (product === 'youtube') {
      assets = (
        await this.organic.list({
          ...scope,
          clientAreaSessionId: ctx.sessionId,
        })
      )
        .filter(
          (row) => row.provider === 'youtube' && row.state === 'connected',
        )
        .flatMap((row) => row.assets)
        .filter((asset) => asset.status === 'active')
        .map((asset) => ({
          id: asset.id,
          assetType: asset.assetType,
          displayName: asset.displayName,
          username: asset.username,
          avatarUrl: asset.avatarUrl,
          status: asset.status,
        }));
    } else {
      assets = item.selection.selected.map((resource) => ({
        id: resource.id,
        assetType: product === 'ads' ? 'google_ads_account' : 'ga4_property',
        displayName: resource.name,
        username: null,
        avatarUrl: null,
        status: 'active',
      }));
    }
    const awaiting = !reauth && assets.length === 0;
    return {
      items: [
        {
          id: item.authorizationId,
          provider,
          connectionMode: product,
          state: reauth
            ? 'error'
            : awaiting
              ? 'awaiting_selection'
              : 'connected',
          status: reauth ? 'error' : 'active',
          hasCredential: true,
          tokenExpiresAt: null,
          assets,
          availableAssets: awaiting
            ? await this.candidates(scope, product)
            : undefined,
        },
      ],
    };
  }

  async select(
    ctx: ClientAreaContext,
    provider: ClientAreaGoogleProvider,
    connectionId: string,
    externalIds: string[],
  ) {
    if (externalIds.length !== 1)
      throw new BadRequestException('Select one resource.');
    await this.assertAuthorization(ctx, provider, connectionId);
    const scope = toCompanyAwareScope(ctx);
    const [id] = externalIds;
    const product = CLIENT_AREA_GOOGLE_PROVIDERS[provider];
    if (product === 'youtube')
      await this.youtube.select({
        ...scope,
        userId: ctx.userId,
        channelId: id,
      });
    else if (product === 'ads') {
      const known = new Set(
        (await this.googleAdsConnections(ctx)).map((row) => row.id),
      );
      await this.selection.selectAdsAccount({
        scope,
        userId: ctx.userId,
        customerId: id,
      });
      await this.firstAdsSync(ctx, known);
    } else {
      await this.selection.selectGa4Property({
        scope,
        userId: ctx.userId,
        propertyId: id,
      });
      await this.firstGa4Sync(ctx, id);
    }
    return this.list(ctx, provider);
  }

  /** "Desconectar" takes the whole product off this company; other products keep the account. */
  async disconnect(
    ctx: ClientAreaContext,
    provider: ClientAreaGoogleProvider,
    connectionId: string,
  ) {
    await this.assertAuthorization(ctx, provider, connectionId);
    const scope = toCompanyAwareScope(ctx);
    const product = CLIENT_AREA_GOOGLE_PROVIDERS[provider];
    if (product === 'youtube') {
      const channels = (
        await this.organic.list({
          ...scope,
          clientAreaSessionId: ctx.sessionId,
        })
      ).filter((row) => row.provider === 'youtube');
      for (const channel of channels)
        await this.organic.disconnect({ ...scope, connectionId: channel.id });
    }
    await this.authorizations.disconnectProduct({
      scope,
      userId: ctx.userId,
      product,
    });
    return this.list(ctx, provider);
  }

  private async assertAuthorization(
    ctx: ClientAreaContext,
    provider: ClientAreaGoogleProvider,
    connectionId: string,
  ) {
    const { items } = await this.list(ctx, provider);
    if (!items.some((item) => item.id === connectionId))
      throw new NotFoundException('Connection is unavailable.');
  }

  private async candidates(
    scope: ReturnType<typeof toCompanyAwareScope>,
    product: 'ads' | 'ga4' | 'youtube',
  ): Promise<Candidate[]> {
    if (product === 'youtube')
      return (await this.youtube.listChannels(scope)).channels
        .filter((channel) => !channel.selected)
        .map((channel) => ({
          externalAssetId: channel.channelId,
          assetType: 'youtube_channel',
          displayName: channel.title,
          username: channel.customUrl,
        }));
    if (product === 'ads')
      return (await this.selection.listAdsCandidates(scope)).candidates
        .filter((customer) => !customer.isManager)
        .map((customer) => ({
          externalAssetId: customer.customerId,
          assetType: 'google_ads_account',
          displayName: `${customer.name} · ${customer.customerId}`,
          username: null,
        }));
    return (await this.selection.listGa4Candidates(scope)).candidates.map(
      (property) => ({
        externalAssetId: property.propertyId,
        assetType: 'ga4_property',
        displayName: `${property.displayName} · ${property.accountName}`,
        username: null,
      }),
    );
  }

  private async googleAdsConnections(ctx: ClientAreaContext) {
    return (
      await this.ads.list({
        ...toCompanyAwareScope(ctx),
        clientAreaSessionId: ctx.sessionId,
      })
    ).filter(
      (row) =>
        row.provider === 'google_ads' &&
        (row.state === 'connected' || row.state === 'expiring'),
    );
  }

  /**
   * The Agency starts the first read right after the pick; so does the
   * client: the new connection, else the only live one. Best effort.
   */
  private async firstAdsSync(ctx: ClientAreaContext, known: Set<string>) {
    try {
      const live = await this.googleAdsConnections(ctx);
      const target =
        live.find((row) => !known.has(row.id)) ??
        (live.length === 1 ? live[0] : null);
      if (!target) return;
      await this.adSync.request({
        ...toCompanyAwareScope(ctx),
        connectionId: target.id,
        requestedById: ctx.userId,
      });
    } catch (error) {
      this.logger.warn(
        `Google Ads first sync was not queued: ${error instanceof Error ? error.name : 'unknown_error'}`,
      );
    }
  }

  private async firstGa4Sync(ctx: ClientAreaContext, propertyId: string) {
    try {
      await this.ga4Sync.syncProperty({
        scope: toCompanyAwareScope(ctx),
        propertyId,
        trigger: 'manual',
      });
    } catch (error) {
      this.logger.warn(
        `GA4 first sync did not run: ${error instanceof Error ? error.name : 'unknown_error'}`,
      );
    }
  }
}

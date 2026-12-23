import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import type { EntityManager } from 'typeorm';
import { DataSource, IsNull, Repository } from 'typeorm';
import { SocialGoogleAuthorizationService } from '../../social-google/social-google-authorization.service';
import { googleProductForOrganicProvider } from '../credentials/social-organic-google-products';
import {
  YoutubeDataRetentionService,
  youtubeDataRetentionEnabled,
} from '../analytics/youtube/youtube-data-retention.service';
import { YOUTUBE_PROVIDER } from '../providers/youtube/youtube-capabilities';
import { SocialOrganicCredentialResolver } from '../credentials';
import {
  SocialOrganicAssetEntity,
  SocialOrganicConnectionEntity,
} from '../entities';
import { normalizeIanaTimeZone } from './social-organic-asset-timezone';
import { SocialOrganicOAuthProviderRegistry } from './social-organic-oauth.provider';
import {
  SocialOrganicAssetView,
  SocialOrganicConnectionView,
  toSocialOrganicAssetView,
  toSocialOrganicConnectionView,
} from './views/social-organic-connection.view';

export const SOCIAL_ORGANIC_PUBLICATION_CANCELLATION_HOOK = Symbol(
  'SOCIAL_ORGANIC_PUBLICATION_CANCELLATION_HOOK',
);

export type SocialOrganicConnectionScope = {
  clientAreaSessionId?: string;
  tenantId: string;
  workspaceId: string;
  agencyClientId: string | null;
  companyContextId?: string | null;
};

/**
 * What happens to the future publications of the disconnected assets.
 * `preserve` is the safe default: they stay `scheduled` and the scheduler
 * holds them while the channel cannot publish. `cancel` is only ever the
 * explicit choice of the person disconnecting in Lyra.
 */
export const SOCIAL_ORGANIC_DISCONNECT_PUBLICATION_MODES = [
  'preserve',
  'cancel',
] as const;
export type SocialOrganicDisconnectPublicationMode =
  (typeof SOCIAL_ORGANIC_DISCONNECT_PUBLICATION_MODES)[number];

export type DisconnectSocialOrganicConnectionInput =
  SocialOrganicConnectionScope & {
    connectionId: string;
    /** Defaults to `preserve`. Only a voluntary disconnect may send `cancel`. */
    scheduledPublications?: SocialOrganicDisconnectPublicationMode;
    /** Recorded as `cancelled_by_id` on the publications that are cancelled. */
    actorUserId?: string | null;
    /**
     * Explicit, separate opt-in: also revokes the provider's account-wide
     * grant (Meta: every token issued to the same Facebook user for the app).
     * Never set by the regular disconnect route, which only removes this
     * connection locally.
     */
    revokeGlobalAuthorization?: boolean;
  };

export type UpdateSocialOrganicAssetTimezoneInput =
  SocialOrganicConnectionScope & {
    assetId: string;
    timezone: string | null;
  };

export type DisconnectSocialOrganicConnectionResult =
  SocialOrganicConnectionView & {
    /** How many future publications this call cancelled (0 when preserved). */
    cancelledPublications: number;
  };

export type SocialOrganicDisconnectImpact = {
  connectionId: string;
  assets: Array<{
    id: string;
    assetType: string;
    displayName: string | null;
    username: string | null;
    pendingPublications: number;
  }>;
  pendingPublications: number;
};

/** P1 implements this contract without making F6 depend on publication code. */
export interface SocialOrganicPublicationCancellationHook {
  /** Cancels the not-yet-running publications of the assets; returns how many. */
  cancelForAssets(input: {
    manager: EntityManager;
    scope: SocialOrganicConnectionScope;
    assetIds: readonly string[];
    reason: 'connection_disconnected';
    actorUserId?: string | null;
  }): Promise<number>;
  /** Not-yet-running (`scheduled`/`queued`) publications per asset id. */
  countPendingByAsset(input: {
    manager?: EntityManager;
    scope: SocialOrganicConnectionScope;
    assetIds: readonly string[];
  }): Promise<Map<string, number>>;
}

@Injectable()
export class SocialOrganicConnectionService {
  private readonly logger = new Logger(SocialOrganicConnectionService.name);

  constructor(
    @InjectRepository(SocialOrganicConnectionEntity, 'agency')
    private readonly connectionsRepository: Repository<SocialOrganicConnectionEntity>,
    @InjectRepository(SocialOrganicAssetEntity, 'agency')
    private readonly assetsRepository: Repository<SocialOrganicAssetEntity>,
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly credentialResolver: SocialOrganicCredentialResolver,
    private readonly providers: SocialOrganicOAuthProviderRegistry,
    @Optional()
    @Inject(SOCIAL_ORGANIC_PUBLICATION_CANCELLATION_HOOK)
    private readonly publicationCancellation?: SocialOrganicPublicationCancellationHook,
    @Optional()
    private readonly googleAuthorization?: SocialGoogleAuthorizationService,
    @Optional()
    private readonly youtubeRetention?: YoutubeDataRetentionService,
  ) {}

  async list(
    input: SocialOrganicConnectionScope,
  ): Promise<SocialOrganicConnectionView[]> {
    const now = new Date();
    const companyContextId = input.companyContextId ?? null;
    const query = this.connectionsRepository
      .createQueryBuilder('connection')
      .leftJoinAndSelect(
        'connection.assets',
        'asset',
        companyContextId === null
          ? 'asset.companyContextId IS NULL'
          : 'asset.companyContextId = :companyContextId',
        companyContextId === null ? {} : { companyContextId },
      )
      .where('connection.tenantId = :tenantId', { tenantId: input.tenantId })
      .andWhere('connection.workspaceId = :workspaceId', {
        workspaceId: input.workspaceId,
      });

    this.applyClientScope(query, input.agencyClientId);
    if (input.clientAreaSessionId)
      query.andWhere(
        "(connection.connectionStatus NOT IN ('pending','awaiting_selection') OR connection.metadata->'clientAreaBinding'->>'sessionId' = :clientAreaSessionId)",
        { clientAreaSessionId: input.clientAreaSessionId },
      );
    query.andWhere(
      `(
        asset.id IS NOT NULL OR
        COALESCE(connection.metadata ->> 'companyContextId', '') = :metadataCompanyContextId
      )`,
      { metadataCompanyContextId: input.companyContextId ?? '' },
    );
    // A disconnected row is retained for publication audit integrity, but it
    // is never a reconnect card. New OAuth state replaces the visible flow.
    query.andWhere('connection.credentialRemovedAt IS NULL');
    query.andWhere(
      "(connection.connectionStatus NOT IN ('pending', 'awaiting_selection') OR connection.oauthExpiresAt > :now)",
      { now },
    );

    const connections = await query
      .orderBy('connection.createdAt', 'DESC')
      .addOrderBy('asset.createdAt', 'ASC')
      .getMany();

    return connections.map(toSocialOrganicConnectionView);
  }

  /**
   * Best-effort provider revocation followed by transactional credential
   * removal, asset revocation and queued-publication cancellation.
   */
  async disconnect(
    input: DisconnectSocialOrganicConnectionInput,
  ): Promise<DisconnectSocialOrganicConnectionResult> {
    const companyContextId = input.companyContextId ?? null;
    const cancelPublications = input.scheduledPublications === 'cancel';
    let cancelledPublications = 0;
    // Checked before anything leaves the building: a refused cancel must not
    // have already revoked the provider authorization.
    const cancellation = cancelPublications
      ? this.publicationCancellation
      : undefined;
    if (cancelPublications && !cancellation) {
      throw new ServiceUnavailableException(
        'publication_cancellation_unavailable',
      );
    }
    let googleProduct: ReturnType<typeof googleProductForOrganicProvider> =
      null;
    let youtubeAssetIds: string[] = [];
    const view = await this.dataSource.transaction(async (manager) => {
      const connections = manager.getRepository(SocialOrganicConnectionEntity);
      const assets = manager.getRepository(SocialOrganicAssetEntity);
      const connectionQuery = this.credentialResolver
        .includeLifecycleConnectionCredentials(
          connections.createQueryBuilder('connection'),
        )
        .where('connection.id = :id', { id: input.connectionId })
        .andWhere('connection.tenantId = :tenantId', {
          tenantId: input.tenantId,
        })
        .andWhere('connection.workspaceId = :workspaceId', {
          workspaceId: input.workspaceId,
        });

      this.applyClientScope(connectionQuery, input.agencyClientId);

      const connection = await connectionQuery
        .setLock('pessimistic_write')
        .getOne();

      if (!connection) throw new NotFoundException('Connection not found.');

      const assetQuery = this.credentialResolver
        .includeLifecycleAssetCredential(assets.createQueryBuilder('asset'))
        .where('asset.connectionId = :connectionId', {
          connectionId: connection.id,
        })
        .andWhere('asset.tenantId = :tenantId', {
          tenantId: input.tenantId,
        })
        .andWhere('asset.workspaceId = :workspaceId', {
          workspaceId: input.workspaceId,
        });

      this.applyAssetClientScope(assetQuery, input.agencyClientId);
      const allBoundAssets = await assetQuery
        .setLock('pessimistic_write')
        .getMany();
      const intentCompanyContextId =
        typeof connection.metadata.companyContextId === 'string'
          ? connection.metadata.companyContextId
          : null;
      if (
        allBoundAssets.some(
          (asset) => (asset.companyContextId ?? null) !== companyContextId,
        ) ||
        (allBoundAssets.length === 0 &&
          intentCompanyContextId !== companyContextId)
      ) {
        throw new NotFoundException('Connection not found.');
      }
      const boundAssets = allBoundAssets;

      const hooks = this.providers.find(connection.provider);

      // `revokeAuthorization` is scoped to this connection. The account-wide
      // hook can kill the credentials of other connections of the same user,
      // so it only runs on the explicit opt-in.
      const revokeGlobally =
        input.revokeGlobalAuthorization === true &&
        hooks?.revokeGlobalAuthorization !== undefined;

      if (hooks?.revokeAuthorization || revokeGlobally) {
        try {
          const connectionCredential =
            this.credentialResolver.resolveLifecycleConnectionCredential(
              connection,
            );
          const revocation = {
            connectionAccessToken: connectionCredential.accessToken,
            refreshToken: connectionCredential.refreshToken,
            assets: boundAssets.map((asset) => ({
              externalAssetId: asset.externalAssetId,
              accessToken:
                this.credentialResolver.resolveLifecycleAssetToken(asset),
            })),
          };
          await hooks.revokeAuthorization?.(revocation);
          if (revokeGlobally)
            await hooks.revokeGlobalAuthorization?.(revocation);
        } catch (error) {
          this.logger.warn(
            `Organic authorization revocation failed: ${
              error instanceof Error ? error.name : 'unknown_error'
            }`,
          );
        }
      }

      const disconnectedAt = new Date();

      connection.connectionStatus = 'disconnected';
      connection.credentialRemovedAt = disconnectedAt;
      connection.accessTokenEncrypted = null;
      connection.refreshTokenEncrypted = null;
      connection.tokenExpiresAt = null;
      connection.oauthStateHash = null;
      connection.oauthExpiresAt = null;
      connection.scopes = [];
      connection.lastError = null;
      connection.metadata = {
        ...connection.metadata,
        selectableAssets: undefined,
        disconnectedAt: disconnectedAt.toISOString(),
      };

      for (const asset of boundAssets) {
        asset.assetTokenEncrypted = null;
        asset.assetTokenExpiresAt = null;
        asset.isPublishEnabled = false;
        asset.status = 'revoked';
      }

      await assets.save(boundAssets);
      await connections.save(connection);

      // Only the explicit choice cancels. Every other path (default, Threads
      // deauthorization, Client Area) keeps the publications `scheduled`.
      if (cancellation && boundAssets.length > 0) {
        cancelledPublications = await cancellation.cancelForAssets({
          manager,
          scope: {
            tenantId: connection.tenantId,
            workspaceId: connection.workspaceId,
            agencyClientId: connection.agencyClientId,
            companyContextId,
          },
          assetIds: boundAssets.map((asset) => asset.id),
          reason: 'connection_disconnected',
          actorUserId: input.actorUserId ?? null,
        });
      }

      connection.assets = boundAssets;
      if (connection.provider === YOUTUBE_PROVIDER) {
        youtubeAssetIds = boundAssets.map((asset) => asset.id);
      }
      if (connection.authorizationMethod === 'google_oauth') {
        googleProduct = googleProductForOrganicProvider(connection.provider);
      }
      return toSocialOrganicConnectionView(connection);
    });

    // D-I2: the Google side is released after the organic commit. A product
    // already gone there is not an error; other Google products and identities
    // are untouched, and the grant at Google is never revoked here.
    if (googleProduct && this.googleAuthorization) {
      try {
        await this.googleAuthorization.disconnectProduct({
          scope: {
            tenantId: input.tenantId,
            workspaceId: input.workspaceId,
            agencyClientId: input.agencyClientId,
            companyContextId,
          },
          userId: null,
          product: googleProduct,
        });
      } catch (error) {
        if (!(error instanceof NotFoundException)) throw error;
      }
    }
    // YouTube API Services III.D.2.3: data of a channel disconnected in Lyra
    // goes now; the nightly retention sweep is the fallback if this fails.
    if (this.youtubeRetention && youtubeDataRetentionEnabled()) {
      for (const assetId of youtubeAssetIds) {
        try {
          await this.youtubeRetention.purgeAsset(assetId, new Date());
        } catch (error) {
          this.logger.warn(
            `YouTube data purge after disconnect deferred to the nightly sweep: ${
              error instanceof Error ? error.name : 'unknown_error'
            }`,
          );
        }
      }
    }
    return { ...view, cancelledPublications };
  }

  /**
   * Read-only preview for the confirmation dialog: which assets the
   * disconnect affects and how many future publications each one holds.
   */
  async disconnectImpact(
    input: SocialOrganicConnectionScope & { connectionId: string },
  ): Promise<SocialOrganicDisconnectImpact> {
    const companyContextId = input.companyContextId ?? null;
    const connection = await this.connectionsRepository.findOne({
      where: {
        id: input.connectionId,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        agencyClientId: input.agencyClientId ?? IsNull(),
      },
    });
    if (!connection) throw new NotFoundException('Connection not found.');

    const assets = await this.assetsRepository.find({
      where: {
        connectionId: connection.id,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        agencyClientId: input.agencyClientId ?? IsNull(),
      },
      order: { createdAt: 'ASC' },
    });
    const intentCompanyContextId =
      typeof connection.metadata?.companyContextId === 'string'
        ? connection.metadata.companyContextId
        : null;
    if (
      assets.some(
        (asset) => (asset.companyContextId ?? null) !== companyContextId,
      ) ||
      (assets.length === 0 && intentCompanyContextId !== companyContextId)
    ) {
      throw new NotFoundException('Connection not found.');
    }

    const counts =
      this.publicationCancellation && assets.length > 0
        ? await this.publicationCancellation.countPendingByAsset({
            scope: {
              tenantId: connection.tenantId,
              workspaceId: connection.workspaceId,
              agencyClientId: connection.agencyClientId,
              companyContextId,
            },
            assetIds: assets.map((asset) => asset.id),
          })
        : new Map<string, number>();

    const items = assets.map((asset) => ({
      id: asset.id,
      assetType: asset.assetType,
      displayName: asset.displayName,
      username: asset.username,
      pendingPublications: counts.get(asset.id) ?? 0,
    }));
    return {
      connectionId: connection.id,
      assets: items,
      pendingPublications: items.reduce(
        (total, asset) => total + asset.pendingPublications,
        0,
      ),
    };
  }

  /**
   * The only writer of `asset_timezone`. Never inherits a server, tenant,
   * workspace or Planner timezone — the caller must supply a validated IANA
   * zone or explicit `null`, and only that column plus `updated_at` change.
   */
  async updateAssetTimezone(
    input: UpdateSocialOrganicAssetTimezoneInput,
  ): Promise<SocialOrganicAssetView> {
    let normalized: string | null;
    try {
      normalized = normalizeIanaTimeZone(input.timezone);
    } catch {
      throw new BadRequestException('invalid_asset_timezone');
    }

    const asset = await this.assetsRepository.findOne({
      where: {
        id: input.assetId,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        agencyClientId: input.agencyClientId ?? IsNull(),
        companyContextId: input.companyContextId ?? IsNull(),
      },
    });

    if (!asset) throw new NotFoundException('Social organic asset not found.');

    asset.assetTimezone = normalized;
    await this.assetsRepository.save(asset);

    return toSocialOrganicAssetView(asset);
  }

  private applyClientScope(
    query: ReturnType<
      Repository<SocialOrganicConnectionEntity>['createQueryBuilder']
    >,
    agencyClientId: string | null,
  ): void {
    if (agencyClientId) {
      query.andWhere('connection.agencyClientId = :agencyClientId', {
        agencyClientId,
      });
    } else {
      query.andWhere('connection.agencyClientId IS NULL');
    }
  }

  private applyAssetClientScope(
    query: ReturnType<
      Repository<SocialOrganicAssetEntity>['createQueryBuilder']
    >,
    agencyClientId: string | null,
  ): void {
    if (agencyClientId) {
      query.andWhere('asset.agencyClientId = :agencyClientId', {
        agencyClientId,
      });
    } else {
      query.andWhere('asset.agencyClientId IS NULL');
    }
  }
}

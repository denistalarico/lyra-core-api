import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SettingsCryptoService } from '../../common/crypto/settings-crypto.service';
import { PermissionsModule } from '../permissions';
import { SocialGoogleModule } from '../social-google/social-google.module';
import { SocialAdCredentialResolver } from './credentials/social-ad-credential.resolver';
import {
  SocialAdAccountConnectionEntity,
  SocialAdBreakdownDailyEntity,
  SocialAdDestinationObservationEntity,
  SocialAdEntity,
  SocialAdMetricDailyEntity,
  SocialAdReachPeriodEntity,
  SocialAdSearchTermDailyEntity,
  SocialAdSyncRunEntity,
} from './entities';
import { SocialPaidMediaIntelligenceAdapter } from './intelligence/social-paid-media-intelligence.adapter';
import { SocialInternalAccessService } from './internal/social-internal-access.service';
import { SocialAdBackfillPlannerService } from './services/social-ad-backfill-planner.service';
import { SocialAdBackfillResumeService } from './services/social-ad-backfill-resume.service';
import { MetaAdsBreakdownReaderService } from './services/meta-ads-breakdown-reader.service';
import { MetaAdsEntityReaderService } from './services/meta-ads-entity-reader.service';
import { MetaAdsGraphService } from './services/meta-ads-graph.service';
import { MetaAdsInsightsReaderService } from './services/meta-ads-insights-reader.service';
import { MetaAdsOAuthService } from './services/meta-ads-oauth.service';
import { MetaAdsReachReaderService } from './services/meta-ads-reach-reader.service';
import { MetaAdsSystemUserService } from './services/meta-ads-system-user.service';
import { SocialAdBreakdownConfigService } from './services/social-ad-breakdown-config.service';
import { SocialAdBreakdownReadService } from './services/social-ad-breakdown.read.service';
import { SocialAdCreativeThumbnailService } from './services/social-ad-creative-thumbnail.service';
import { SocialAdBreakdownScheduler } from './services/social-ad-breakdown.scheduler';
import { SocialAdBreakdownSyncService } from './services/social-ad-breakdown-sync.service';
import { SocialAdBreakdownWriterService } from './services/social-ad-breakdown-writer.service';
import { SocialAdSearchTermWriterService } from './services/social-ad-search-term-writer.service';
import { SocialAdConnectionService } from './services/social-ad-connection.service';
import { SocialAdDestinationBreakdownReadService } from './services/social-ad-destination-breakdown.read.service';
import { SocialAdHierarchyLookupReadService } from './services/social-ad-hierarchy-lookup.read.service';
import { SocialAdDestinationHistoryReadService } from './services/social-ad-destination-history.read.service';
import { SocialAdDestinationObserverService } from './services/social-ad-destination-observer.service';
import { SocialAdStoryLookupAdapter } from './services/social-ad-story-lookup.adapter';
import { SocialAdEntityWriterService } from './services/social-ad-entity-writer.service';
import { SocialBoostRequestEntity } from '../social-campaigns/entities/social-boost-request.entity';
import { SocialAdHierarchySyncService } from './services/social-ad-hierarchy-sync.service';
import { SocialAdInsightsSyncService } from './services/social-ad-insights-sync.service';
import { SocialAdMetricsWriterService } from './services/social-ad-metrics-writer.service';
import { SocialAdReachPeriodConfigService } from './services/social-ad-reach-period-config.service';
import { SocialAdReachPeriodReadService } from './services/social-ad-reach-period.read.service';
import { SocialAdReachPeriodScheduler } from './services/social-ad-reach-period.scheduler';
import { SocialAdReachPeriodService } from './services/social-ad-reach-period.service';
import { SocialAdRetentionConfigService } from './services/social-ad-retention-config.service';
import { SocialAdRetentionService } from './services/social-ad-retention.service';
import { SocialAdRetentionScheduler } from './services/social-ad-retention.scheduler';
import { GoogleAdsReaderService } from './services/google-ads-reader.service';
import { GoogleAdsMutationClient } from './services/google-ads-mutation.client';
import { GoogleDataManagerClient } from './services/google-data-manager.client';
import { GoogleAdsSyncService } from './services/google-ads-sync.service';
import { LinkedInAdsApiClient } from './services/linkedin-ads-api.client';
import { LinkedInAdsOAuthService } from './services/linkedin-ads-oauth.service';
import { LinkedInAdsReaderService } from './services/linkedin-ads-reader.service';
import { LinkedInAdsSyncService } from './services/linkedin-ads-sync.service';
import { TikTokAdsApiClient } from './services/tiktok-ads-api.client';
import { TikTokAdsOAuthService } from './services/tiktok-ads-oauth.service';
import { TikTokAdsReaderService } from './services/tiktok-ads-reader.service';
import { TikTokAdsSyncService } from './services/tiktok-ads-sync.service';
import { SocialAdSyncConfigService } from './services/social-ad-sync-config.service';
import { SocialAdSyncRunService } from './services/social-ad-sync-run.service';
import { SocialAdSyncScheduler } from './services/social-ad-sync.scheduler';
import { SocialAdSyncWorker } from './services/social-ad-sync.worker';
import { SocialAnalyticsReadService } from './services/social-analytics-read.service';
import { SocialAnalyticsController } from './social-analytics.controller';
import { SocialIntegrationsController } from './social-integrations.controller';

/**
 * Ad account connections for Lyra Social.
 *
 * Imports `PermissionsModule` (guard, entitlement, managed context) and
 * nothing from Inbox. The only shared pieces are platform-level primitives —
 * `SettingsCryptoService` and the Meta app credentials — which belong to the
 * platform rather than to either product.
 */
@Module({
  imports: [
    PermissionsModule,
    SocialGoogleModule,
    // `SocialAdSyncRunEntity` joins now that it has an owner:
    // `SocialAdSyncRunService` is the only thing that reads or writes it, and
    // the worker reaches the table through that service rather than through a
    // repository of its own.
    TypeOrmModule.forFeature(
      [
        SocialAdAccountConnectionEntity,
        SocialAdBreakdownDailyEntity,
        SocialAdDestinationObservationEntity,
        SocialAdEntity,
        SocialAdMetricDailyEntity,
        SocialAdReachPeriodEntity,
        SocialAdSearchTermDailyEntity,
        SocialAdSyncRunEntity,
        // Owned by `social-campaigns`, registered here for its repository only.
        // The analytics overview counts boosts beside campaigns and ads, and a
        // repository binding is not a dependency on that module's services —
        // nothing here imports `SocialCampaignsModule`, which would form the
        // cycle the boost flow already avoids in the other direction.
        SocialBoostRequestEntity,
      ],
      'agency',
    ),
  ],
  controllers: [SocialIntegrationsController, SocialAnalyticsController],
  providers: [
    MetaAdsGraphService,
    MetaAdsOAuthService,
    MetaAdsSystemUserService,
    SocialAdConnectionService,
    SocialAdCredentialResolver,
    SocialInternalAccessService,
    MetaAdsEntityReaderService,
    SocialAdDestinationObserverService,
    SocialAdDestinationHistoryReadService,
    SocialAdDestinationBreakdownReadService,
    SocialAdHierarchyLookupReadService,
    SocialAdEntityWriterService,
    SocialAdHierarchySyncService,
    SocialAdStoryLookupAdapter,
    MetaAdsInsightsReaderService,
    SocialAdMetricsWriterService,
    SocialAdInsightsSyncService,
    // Breakdown ingestion and its read, in four pieces for the same reason the
    // insights path is in four: a reader that cannot write, a writer that owns
    // one table, a coordinator that resolves the credential once, and a gate
    // that is off by default because this ingest multiplies quota consumption.
    SocialAdBreakdownConfigService,
    MetaAdsBreakdownReaderService,
    SocialAdBreakdownWriterService,
    SocialAdBreakdownSyncService,
    SocialAdBreakdownScheduler,
    SocialAdBreakdownReadService,
    SocialAdCreativeThumbnailService,
    // Period reach, split the same way and for a sharper reason: the measuring
    // service holds a credential resolver and a Graph reader, while the read
    // service holds one repository and no token — and it is the read one the
    // analytics path injects, so a dashboard load can never become a provider
    // call. The gate is off by default because these six requests per account
    // per day are the cheapest thing on the shared quota to give up.
    SocialAdReachPeriodConfigService,
    MetaAdsReachReaderService,
    SocialAdReachPeriodService,
    SocialAdReachPeriodReadService,
    SocialAdReachPeriodScheduler,
    SocialAdSyncConfigService,
    SocialAdSyncRunService,
    SocialAdBackfillPlannerService,
    SocialAdBackfillResumeService,
    GoogleAdsReaderService,
    // GA-WRITE: governed writes (D-G5); GA-CONV reuses it for conversions.
    GoogleAdsMutationClient,
    GoogleDataManagerClient,
    GoogleAdsSyncService,
    // GA-DET: the campaign pass writes search terms (D-G4).
    SocialAdSearchTermWriterService,
    LinkedInAdsApiClient,
    LinkedInAdsOAuthService,
    LinkedInAdsReaderService,
    LinkedInAdsSyncService,
    TikTokAdsApiClient,
    TikTokAdsOAuthService,
    TikTokAdsReaderService,
    TikTokAdsSyncService,
    SocialAdSyncWorker,
    SocialAdSyncScheduler,
    // Housekeeping over the run log, on its own switch and its own daily
    // schedule. It shares no state with the sync services above and reaches no
    // credential — it deletes rows from one table by age.
    SocialAdRetentionConfigService,
    SocialAdRetentionService,
    SocialAdRetentionScheduler,
    // Reads the same tables the sync services write, and nothing else. It is
    // deliberately not given the credential resolver: the read path has no
    // token to use and must not fail when one expires.
    SocialAnalyticsReadService,
    // The shared-contract face of the read service. Built on it rather than
    // beside it: the four filters that make these numbers correct
    // (`entity_level`, `source`, `attribution_setting`, reach) have one
    // implementation, and a second one would drift silently.
    SocialPaidMediaIntelligenceAdapter,
    SettingsCryptoService,
  ],
  // The resolver is exported with no consumer yet on purpose: it is the
  // boundary the read model will import, and having it already be the module's
  // public way to reach a credential is what keeps the next module from
  // reaching for the connection repository instead.
  exports: [
    MetaAdsOAuthService,
    // 2026-12-05: the Client Area integrations facade starts and selects these too.
    LinkedInAdsOAuthService,
    TikTokAdsOAuthService,
    SocialAdSyncRunService,
    SocialAdBreakdownReadService,
    MetaAdsGraphService,
    SocialAdConnectionService,
    SocialAdCredentialResolver,
    // GL2: Forms imports Google Ads lead-form submissions through the reader,
    // so the operation budget and the no-developer-header rule stay in one place.
    GoogleAdsReaderService,
    // GA-WRITE: only the governed manual-action adapter in social-campaigns
    // calls it; the brake, policy and confirmation live there.
    GoogleAdsMutationClient,
    GoogleDataManagerClient,
    SocialPaidMediaIntelligenceAdapter,
    // Exported for the cross-domain cohort view, which needs the ad account's
    // timezone to cut both domains' days on the same boundary. It goes through
    // this service rather than the connection repository because this is where
    // "which connections may this scope see?" is decided — a second answer to
    // that question is how one client's account id becomes readable from
    // another's context.
    SocialAnalyticsReadService,
    // Exported for the same consumer, and kept a separate service rather than
    // folded into the one above: that service's every method is governed by
    // the four rules that make paid-media metrics correct, and destination
    // history obeys none of them — it is per ad set, has no attribution
    // setting, and is evidence about configuration rather than delivery.
    SocialAdDestinationHistoryReadService,
    SocialAdDestinationBreakdownReadService,
    SocialAdHierarchyLookupReadService,
    // IX3: read by the Inbox through InboxSocialAdLookupModule.
    SocialAdStoryLookupAdapter,
  ],
})
export class SocialIntegrationsModule {}

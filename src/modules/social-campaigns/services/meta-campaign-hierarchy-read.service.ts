import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository, type SelectQueryBuilder } from 'typeorm';
import { parseAnalyticsPeriod } from '../../social-integrations/analytics/social-ad-analytics-period';
import {
  SocialAdAccountConnectionEntity,
  SocialAdEntity,
  SocialAdMetricDailyEntity,
} from '../../social-integrations/entities';
import type { MetaCampaignStatusFilter } from '../dto';
import type {
  MetaAdSetOperationalNode,
  MetaCampaignHierarchyView,
  MetaCampaignNodeMetrics,
  MetaCampaignOperationalNode,
  MetaCampaignOperationalTree,
} from '../views/meta-campaign-hierarchy.view';
import type { SocialCampaignsScope } from './social-boost-template.service';
import { deriveMetaCampaignAttentionReasons } from './meta-campaign-attention';
import {
  metaResultSql,
  metaResultTypeSql,
} from '../../social-integrations/analytics/meta-ad-results';
import { joinMetaResultHierarchy } from '../../social-integrations/analytics/meta-ad-results.query';
import type { ResultType } from '../../../common/analytics-contracts/meta-result-types';

const META_PROVIDER = 'meta_ads';
/** G2: the mirror is shared; only the provider filter differs (D-G6). */
export type CampaignHierarchyProvider =
  | 'meta_ads'
  | 'google_ads'
  | 'linkedin_ads'
  | 'tiktok_ads';
const PAID_SOURCE = 'paid';
const ACCOUNT_DEFAULT_ATTRIBUTION = 'account_default';
const EMPTY_METRICS: MetaCampaignNodeMetrics = {
  hasData: false,
  spend: null,
  impressions: null,
  clicks: null,
  leads: null,
  conversions: null,
  results: null,
  costPerResult: null,
  resultType: null,
  hasPartialData: false,
};

type NodeResults = Pick<
  MetaCampaignNodeMetrics,
  'results' | 'costPerResult' | 'resultType'
>;

type ResultsRow = {
  key: string;
  result_type: ResultType;
  results: string | null;
  cost_per_result: string | null;
  result_rows: string;
};

type MetricsRow = {
  entity_level: SocialAdEntity['entityLevel'];
  entity_external_id: string;
  spend: string | null;
  impressions: string | null;
  clicks: string | null;
  leads: string | null;
  conversions: string | null;
  partial_days: string | null;
};

export type MetaCampaignHierarchyInput = SocialCampaignsScope & {
  connectionId: string;
  since: unknown;
  until: unknown;
  status?: MetaCampaignStatusFilter;
  search?: string;
  page?: number;
  limit?: number;
  /** Defaults to Meta so the existing route keeps its exact behavior. */
  provider?: CampaignHierarchyProvider;
};

/**
 * Operational detail over the local Meta mirror.
 *
 * This service deliberately has no credential resolver or Graph client. A page
 * load can only read rows previously written by the sync pipeline.
 */
@Injectable()
export class MetaCampaignHierarchyReadService {
  constructor(
    @InjectRepository(SocialAdAccountConnectionEntity, 'agency')
    private readonly connections: Repository<SocialAdAccountConnectionEntity>,
    @InjectRepository(SocialAdEntity, 'agency')
    private readonly entities: Repository<SocialAdEntity>,
    @InjectRepository(SocialAdMetricDailyEntity, 'agency')
    private readonly metrics: Repository<SocialAdMetricDailyEntity>,
  ) {}

  async read(
    input: MetaCampaignHierarchyInput,
  ): Promise<MetaCampaignHierarchyView> {
    const period = parseAnalyticsPeriod({
      since: input.since,
      until: input.until,
    });
    const page = input.page ?? 1;
    const limit = input.limit ?? 25;
    const status = input.status ?? 'all';
    const search = input.search?.trim() || null;
    const provider = input.provider ?? META_PROVIDER;
    const connection = await this.findConnection(input, provider);

    const campaignQuery = this.entities
      .createQueryBuilder('campaign')
      .where('campaign.tenant_id = :tenantId', { tenantId: input.tenantId })
      .andWhere('campaign.workspace_id = :workspaceId', {
        workspaceId: input.workspaceId,
      })
      .andWhere(
        'campaign.agency_client_id IS NOT DISTINCT FROM :agencyClientId',
        { agencyClientId: input.agencyClientId },
      )
      .andWhere('campaign.connection_id = :connectionId', {
        connectionId: connection.id,
      })
      .andWhere('campaign.provider = :provider', { provider })
      .andWhere('campaign.entity_level = :level', { level: 'campaign' });

    this.applyStatusFilter(campaignQuery, status);
    if (search) {
      campaignQuery.andWhere(
        `(LOWER(COALESCE(campaign.name, '')) LIKE :search ESCAPE '\\'
          OR EXISTS (
            SELECT 1
              FROM social_ad_entities child
             WHERE child.tenant_id = campaign.tenant_id
               AND child.workspace_id = campaign.workspace_id
               AND child.agency_client_id IS NOT DISTINCT FROM campaign.agency_client_id
               AND child.connection_id = campaign.connection_id
               AND child.campaign_external_id = campaign.external_id
               AND child.entity_level IN ('adset', 'ad')
               AND LOWER(COALESCE(child.name, '')) LIKE :search ESCAPE '\\'
          ))`,
        { search: `%${escapeLike(search.toLowerCase())}%` },
      );
    }

    const total = await campaignQuery.getCount();
    const campaigns = await campaignQuery
      .orderBy('LOWER(campaign.name)', 'ASC', 'NULLS LAST')
      .addOrderBy('campaign.external_id', 'ASC')
      .skip((page - 1) * limit)
      .take(limit)
      .getMany();

    const campaignIds = campaigns.map((campaign) => campaign.externalId);
    const [children, metrics, hierarchyFreshness] = await Promise.all([
      this.readChildren(connection.id, input, campaignIds, provider),
      this.readMetrics(connection.id, input, period, campaignIds, provider),
      this.readHierarchyFreshness(connection.id, input, provider),
    ]);

    const adSets = children.filter((entity) => entity.entityLevel === 'adset');
    const ads = children.filter((entity) => entity.entityLevel === 'ad');
    const adsByParent = groupBy(ads, (ad) => ad.parentExternalId);
    const adSetsByCampaign = groupBy(
      adSets,
      (adSet) => adSet.campaignExternalId,
    );
    const adsByCampaign = groupBy(ads, (ad) => ad.campaignExternalId);

    const items = campaigns.map((campaign): MetaCampaignOperationalTree => {
      const campaignAdSets = adSetsByCampaign.get(campaign.externalId) ?? [];
      const assignedAdIds = new Set<string>();
      const mappedAdSets = campaignAdSets.map(
        (adSet): MetaAdSetOperationalNode => {
          const childAds = adsByParent.get(adSet.externalId) ?? [];
          childAds.forEach((ad) => assignedAdIds.add(ad.externalId));
          return {
            ...this.toNode(adSet, metrics, connection.lastSyncedAt),
            ads: childAds.map((ad) =>
              this.toNode(ad, metrics, connection.lastSyncedAt),
            ),
          };
        },
      );

      return {
        ...this.toNode(campaign, metrics, connection.lastSyncedAt),
        adSets: mappedAdSets,
        unassignedAds: (adsByCampaign.get(campaign.externalId) ?? [])
          .filter((ad) => !assignedAdIds.has(ad.externalId))
          .map((ad) => this.toNode(ad, metrics, connection.lastSyncedAt)),
      };
    });

    return {
      connectionId: connection.id,
      accountName: connection.accountName,
      currency: connection.currency,
      timezone: connection.timezone ?? '',
      connectionStatus: connection.connectionStatus,
      period,
      filters: { status, search },
      freshness: {
        lastSyncedAt: connection.lastSyncedAt?.toISOString() ?? null,
        hierarchyLastSeenAt: hierarchyFreshness,
        lastSyncError: connection.lastSyncError,
      },
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
    };
  }

  private findConnection(
    input: MetaCampaignHierarchyInput,
    provider: CampaignHierarchyProvider,
  ) {
    return this.connections
      .findOne({
        where: {
          id: input.connectionId,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          agencyClientId:
            input.agencyClientId === null ? IsNull() : input.agencyClientId,
          companyContextId:
            input.companyContextId == null ? IsNull() : input.companyContextId,
          provider,
        },
      })
      .then((connection) => {
        if (!connection)
          throw new NotFoundException(
            provider === META_PROVIDER
              ? 'Meta connection not found.'
              : 'Google Ads connection not found.',
          );
        return connection;
      });
  }

  private applyStatusFilter(
    query: SelectQueryBuilder<SocialAdEntity>,
    status: MetaCampaignStatusFilter,
  ) {
    if (status === 'active') {
      query
        .andWhere('campaign.archived_at IS NULL')
        .andWhere(
          `UPPER(COALESCE(campaign.effective_status, campaign.status, '')) = 'ACTIVE'`,
        );
    } else if (status === 'paused') {
      query
        .andWhere('campaign.archived_at IS NULL')
        .andWhere(
          `UPPER(COALESCE(campaign.effective_status, campaign.status, '')) LIKE '%PAUSED%'`,
        );
    } else if (status === 'archived') {
      query.andWhere(
        `(campaign.archived_at IS NOT NULL
          OR UPPER(COALESCE(campaign.effective_status, campaign.status, '')) = 'ARCHIVED')`,
      );
    }
  }

  private async readChildren(
    connectionId: string,
    scope: SocialCampaignsScope,
    campaignIds: string[],
    provider: CampaignHierarchyProvider,
  ) {
    if (!campaignIds.length) return [];
    return this.entities
      .createQueryBuilder('entity')
      .where('entity.tenant_id = :tenantId', { tenantId: scope.tenantId })
      .andWhere('entity.workspace_id = :workspaceId', {
        workspaceId: scope.workspaceId,
      })
      .andWhere(
        'entity.agency_client_id IS NOT DISTINCT FROM :agencyClientId',
        { agencyClientId: scope.agencyClientId },
      )
      .andWhere('entity.connection_id = :connectionId', { connectionId })
      .andWhere('entity.provider = :provider', { provider })
      .andWhere(`entity.entity_level IN ('adset', 'ad')`)
      .andWhere('entity.campaign_external_id IN (:...campaignIds)', {
        campaignIds,
      })
      .orderBy('entity.entity_level', 'ASC')
      .addOrderBy('LOWER(entity.name)', 'ASC', 'NULLS LAST')
      .addOrderBy('entity.external_id', 'ASC')
      .getMany();
  }

  private async readMetrics(
    connectionId: string,
    scope: SocialCampaignsScope,
    period: { since: string; until: string },
    campaignIds: string[],
    provider: CampaignHierarchyProvider,
  ) {
    const result = new Map<string, MetaCampaignNodeMetrics>();
    if (!campaignIds.length) return result;

    const [rows, results] = await Promise.all([
      this.readMetricRows(connectionId, scope, period, campaignIds, provider),
      provider === META_PROVIDER
        ? this.readResults(connectionId, scope, period, campaignIds)
        : new Map<string, NodeResults>(),
    ]);

    rows.forEach((row) => {
      const key = metricKey(row.entity_level, row.entity_external_id);
      result.set(key, {
        hasData: true,
        spend: row.spend ?? '0',
        impressions: row.impressions ?? '0',
        clicks: row.clicks ?? '0',
        leads: row.leads ?? '0',
        conversions: row.conversions ?? '0',
        results: null,
        costPerResult: null,
        resultType: null,
        ...results.get(key),
        hasPartialData: Number(row.partial_days ?? '0') > 0,
      });
    });
    return result;
  }

  private readMetricRows(
    connectionId: string,
    scope: SocialCampaignsScope,
    period: { since: string; until: string },
    campaignIds: string[],
    provider: CampaignHierarchyProvider,
  ) {
    return this.metrics
      .createQueryBuilder('fact')
      .select('fact.entity_level', 'entity_level')
      .addSelect('fact.entity_external_id', 'entity_external_id')
      .addSelect('SUM(fact.spend)', 'spend')
      .addSelect('SUM(fact.impressions)', 'impressions')
      .addSelect('SUM(fact.clicks)', 'clicks')
      .addSelect('SUM(fact.leads)', 'leads')
      .addSelect('SUM(fact.conversions)', 'conversions')
      .addSelect('COUNT(*) FILTER (WHERE fact.is_partial)', 'partial_days')
      .where('fact.tenant_id = :tenantId', { tenantId: scope.tenantId })
      .andWhere('fact.workspace_id = :workspaceId', {
        workspaceId: scope.workspaceId,
      })
      .andWhere('fact.agency_client_id IS NOT DISTINCT FROM :agencyClientId', {
        agencyClientId: scope.agencyClientId,
      })
      .andWhere('fact.connection_id = :connectionId', { connectionId })
      .andWhere('fact.provider = :provider', { provider })
      .andWhere('fact.source = :source', { source: PAID_SOURCE })
      .andWhere('fact.attribution_setting = :attribution', {
        attribution: ACCOUNT_DEFAULT_ATTRIBUTION,
      })
      .andWhere(`fact.entity_level IN ('campaign', 'adset', 'ad')`)
      .andWhere('fact.campaign_external_id IN (:...campaignIds)', {
        campaignIds,
      })
      .andWhere('fact.metric_date BETWEEN :since AND :until', period)
      .groupBy('fact.entity_level')
      .addGroupBy('fact.entity_external_id')
      .getRawMany<MetricsRow>();
  }

  /**
   * AR-13 — each node's result, by its ad set's optimization goal (see
   * `meta-ad-results.ts`), keyed like the metrics: campaigns and ad sets from
   * the ad-set facts, ads from the ad facts under their ad set's goal. The
   * cost divides only the spend of the days with a result, in Postgres.
   */
  private async readResults(
    connectionId: string,
    scope: SocialCampaignsScope,
    period: { since: string; until: string },
    campaignIds: string[],
  ): Promise<Map<string, NodeResults>> {
    const value = metaResultSql(
      'fact',
      'adset.optimization_goal',
      'campaign.objective',
    );
    const type = metaResultTypeSql(
      'adset.optimization_goal',
      'campaign.objective',
    );
    const read = (level: 'adset' | 'ad', key: string) =>
      joinMetaResultHierarchy(this.metrics.createQueryBuilder('fact'), level)
        .select(key, 'key')
        .addSelect(type, 'result_type')
        .addSelect(`SUM(${value})`, 'results')
        .addSelect(
          `ROUND(SUM(fact.spend) FILTER (WHERE (${value}) IS NOT NULL) / NULLIF(SUM(${value}), 0), 6)`,
          'cost_per_result',
        )
        .addSelect(
          `COUNT(*) FILTER (WHERE (${value}) IS NOT NULL)`,
          'result_rows',
        )
        .where('fact.tenant_id = :tenantId', { tenantId: scope.tenantId })
        .andWhere('fact.workspace_id = :workspaceId', {
          workspaceId: scope.workspaceId,
        })
        .andWhere(
          'fact.agency_client_id IS NOT DISTINCT FROM :agencyClientId',
          { agencyClientId: scope.agencyClientId },
        )
        .andWhere('fact.connection_id = :connectionId', { connectionId })
        .andWhere('fact.provider = :provider', { provider: META_PROVIDER })
        .andWhere('fact.source = :source', { source: PAID_SOURCE })
        .andWhere('fact.attribution_setting = :attribution', {
          attribution: ACCOUNT_DEFAULT_ATTRIBUTION,
        })
        .andWhere('fact.entity_level = :level', { level })
        .andWhere('fact.campaign_external_id IN (:...campaignIds)', {
          campaignIds,
        })
        .andWhere('fact.metric_date BETWEEN :since AND :until', period)
        .andWhere(`(${type}) IS NOT NULL`)
        .groupBy(key)
        .addGroupBy(type)
        .getRawMany<ResultsRow>();

    const [campaigns, adSets, ads] = await Promise.all([
      read('adset', 'fact.campaign_external_id'),
      read('adset', 'fact.entity_external_id'),
      read('ad', 'fact.entity_external_id'),
    ]);
    const results = new Map<string, NodeResults>();
    const collect = (level: string, rows: ResultsRow[]) => {
      const byKey = groupBy(
        rows.filter((row) => row.result_rows !== '0'),
        (row) => row.key,
      );
      byKey.forEach((entries, key) =>
        results.set(metricKey(level, key), toNodeResults(entries)),
      );
    };
    collect('campaign', campaigns);
    collect('adset', adSets);
    collect('ad', ads);
    return results;
  }

  private async readHierarchyFreshness(
    connectionId: string,
    scope: SocialCampaignsScope,
    provider: CampaignHierarchyProvider,
  ) {
    const row = await this.entities
      .createQueryBuilder('entity')
      .select('MAX(entity.last_seen_at)', 'last_seen_at')
      .where('entity.tenant_id = :tenantId', { tenantId: scope.tenantId })
      .andWhere('entity.workspace_id = :workspaceId', {
        workspaceId: scope.workspaceId,
      })
      .andWhere(
        'entity.agency_client_id IS NOT DISTINCT FROM :agencyClientId',
        { agencyClientId: scope.agencyClientId },
      )
      .andWhere('entity.connection_id = :connectionId', { connectionId })
      .andWhere('entity.provider = :provider', { provider })
      .getRawOne<{ last_seen_at: Date | string | null }>();
    const value = row?.last_seen_at;
    return value ? new Date(value).toISOString() : null;
  }

  private toNode(
    entity: SocialAdEntity,
    metricsByEntity: Map<string, MetaCampaignNodeMetrics>,
    connectionLastSyncedAt: Date | null,
  ): MetaCampaignOperationalNode {
    const metrics =
      metricsByEntity.get(metricKey(entity.entityLevel, entity.externalId)) ??
      EMPTY_METRICS;
    return {
      externalId: entity.externalId,
      name: entity.name,
      status: entity.status,
      effectiveStatus: entity.effectiveStatus,
      archived: entity.archivedAt !== null,
      objective: entity.objective,
      optimizationGoal: entity.optimizationGoal,
      billingEvent: entity.billingEvent,
      destinationType: entity.destinationType,
      destinationRaw: entity.destinationRaw,
      budget: {
        dailyMinor: entity.dailyBudgetMinor,
        lifetimeMinor: entity.lifetimeBudgetMinor,
        remainingMinor: entity.budgetRemainingMinor,
        currency: entity.currency,
      },
      schedule: {
        startsAt: entity.startTime?.toISOString() ?? null,
        stopsAt: entity.stopTime?.toISOString() ?? null,
      },
      freshness: {
        lastSeenAt: entity.lastSeenAt.toISOString(),
        providerUpdatedAt: entity.providerUpdatedTime?.toISOString() ?? null,
      },
      metrics,
      attentionReasons: deriveMetaCampaignAttentionReasons({
        entity,
        metrics,
        connectionLastSyncedAt,
      }),
    };
  }
}

/** One kind is the node's result; two are `mixed`, as in Ads Manager. */
function toNodeResults(entries: ResultsRow[]): NodeResults {
  if (entries.length > 1)
    return { results: null, costPerResult: null, resultType: 'mixed' };
  const [entry] = entries;
  return {
    results: entry.results,
    costPerResult: entry.cost_per_result,
    resultType: entry.result_type,
  };
}

function metricKey(level: string, externalId: string) {
  return `${level}:${externalId}`;
}

function groupBy<T>(items: T[], key: (item: T) => string | null) {
  const grouped = new Map<string, T[]>();
  items.forEach((item) => {
    const value = key(item);
    if (!value) return;
    grouped.set(value, [...(grouped.get(value) ?? []), item]);
  });
  return grouped;
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

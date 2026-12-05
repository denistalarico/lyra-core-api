import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import {
  SocialAdKpiInputs,
  deriveChange,
  deriveSocialAdKpis,
  deriveSocialAdRateKpis,
  derivePeriodReachKpis,
  divideScaled,
  formatDerived,
} from '../analytics/social-ad-kpi';
import {
  META_CONVERSION_CATALOG,
  readConversion,
} from '../analytics/meta-conversion-catalog';
import {
  META_ACTION_TYPE_GROUPS,
  findActionTypeGroup,
  findActionTypeLabel,
  isGroupedActionType,
  readActionGroup,
} from '../analytics/meta-action-type-catalog';
import { metaResultSql, metaResultTypeSql } from '../analytics/meta-ad-results';
import { joinMetaResultHierarchy } from '../analytics/meta-ad-results.query';
import {
  META_LEAD_RESULT_TYPES,
  type ResultType,
} from '../../../common/analytics-contracts/meta-result-types';
import type { MetaActionBreakdown } from '../sync/meta-action-mapping';
import {
  SocialAdAnalyticsPeriod,
  parseAnalyticsPeriod,
  previousAnalyticsPeriod,
} from '../analytics/social-ad-analytics-period';
import { SocialAdAccountConnectionEntity } from '../entities/social-ad-account-connection.entity';
import { SocialAdEntity } from '../entities/social-ad-entity.entity';
import { SocialAdMetricDailyEntity } from '../entities/social-ad-metric-daily.entity';
import { SocialAdSyncRunEntity } from '../entities/social-ad-sync-run.entity';
import { shiftDay } from '../sync/insights-window';
import {
  formatScaledAmount,
  parseCountText,
  parseScaledAmount,
} from '../sync/metric-number';
import { planBackfillChunks } from '../sync/social-ad-backfill-plan';
import type {
  SocialAdActionTypeTotal,
  SocialAdAnalyticsChange,
  SocialAdAnalyticsOverviewView,
  SocialAdConversionTotal,
  SocialAdInventoryCounts,
  SocialAdAnalyticsTotals,
} from '../views/social-ad-analytics-overview.view';
import {
  toSocialAdAnalyticsConnectionView,
  type SocialAdAnalyticsConnectionView,
} from '../views/social-ad-analytics-connection.view';
import type {
  SocialAdAnalyticsCampaignsView,
  SocialAdCampaignRow,
  SocialAdCampaignSort,
  SocialAdSortDirection,
} from '../views/social-ad-analytics-campaigns.view';
import type {
  SocialAdAdSetRow,
  SocialAdAdSetSort,
  SocialAdAnalyticsAdSetsView,
} from '../views/social-ad-analytics-ad-sets.view';
import type {
  SocialAdAdRow,
  SocialAdAdSort,
  SocialAdAnalyticsAdsView,
} from '../views/social-ad-analytics-ads.view';
import {
  toBackfillChainStatus,
  type SocialAdAnalyticsFreshnessView,
} from '../views/social-ad-analytics-freshness.view';
import type {
  SocialAdAnalyticsSeriesView,
  SocialAdSeriesPoint,
} from '../views/social-ad-analytics-series.view';
import {
  groupOutcomesByWindow,
  resolveChunkState,
} from './social-ad-backfill-planner.service';
import {
  SocialAdReachPeriodReadService,
  type SocialAdPeriodReach,
} from './social-ad-reach-period.read.service';
import { SocialBoostRequestEntity } from '../../social-campaigns/entities/social-boost-request.entity';
import { SocialAdSyncConfigService } from './social-ad-sync-config.service';
import type { SocialAdBackfillChunkOutcome } from './social-ad-sync-run.service';

/**
 * The level the overview aggregates.
 *
 * S2.4 ingests insights at two levels — `account` and `campaign` — and both
 * describe the same money. Summing across them without a filter double-counts
 * every metric on the page, which is the single most likely way this endpoint
 * could report a wrong total.
 *
 * `account` rather than a sum of campaigns, because they are not equal: Meta's
 * account-level row includes delivery that belongs to no campaign the hierarchy
 * mirrored yet, and it is the figure Ads Manager shows as the account total. A
 * dashboard whose header does not reconcile with Ads Manager is a dashboard
 * nobody trusts.
 */
const OVERVIEW_ENTITY_LEVEL = 'account';

/** Facts written by paid delivery. The only source S2 ingests. */
const OVERVIEW_SOURCE = 'paid';

/**
 * The attribution configuration every analytics read reports under.
 *
 * Pinned rather than summed. The fact table's unique key admits several rows per
 * object per day, one per attribution setting, precisely so that a future 7-day
 * or 1-day-click pull lands beside the account-default row instead of
 * overwriting it. The day that happens, an aggregate without this filter would
 * add two measurements of the same delivery together and double the account's
 * spend — a failure that would appear silently, months from now, in a slice of
 * this code nobody was editing.
 */
const ANALYTICS_ATTRIBUTION = 'account_default';

/** Campaign facts, for the per-campaign breakdown. */
const CAMPAIGN_ENTITY_LEVEL = 'campaign';

/** Ad-set facts, for the per-ad-set breakdown. */
const ADSET_ENTITY_LEVEL = 'adset';

/** Ad facts, for the per-ad breakdown — the finest grain this table holds. */
const AD_ENTITY_LEVEL = 'ad';

export type SocialAdAnalyticsScope = {
  tenantId: string;
  workspaceId: string;
  /** NULL means agency context: the agency's own connections. */
  agencyClientId: string | null;
  companyContextId?: string | null;
};

export type SocialAdAnalyticsOverviewInput = SocialAdAnalyticsScope & {
  connectionId: string;
  since: unknown;
  until: unknown;
};

export type SocialAdAnalyticsCampaignsInput = SocialAdAnalyticsOverviewInput & {
  sort?: SocialAdCampaignSort;
  direction?: SocialAdSortDirection;
};

export type SocialAdAnalyticsAdSetsInput = SocialAdAnalyticsOverviewInput & {
  sort?: SocialAdAdSetSort;
  direction?: SocialAdSortDirection;
};

export type SocialAdAnalyticsAdsInput = SocialAdAnalyticsOverviewInput & {
  sort?: SocialAdAdSort;
  direction?: SocialAdSortDirection;
};

export type SocialAdAnalyticsFreshnessInput = SocialAdAnalyticsScope & {
  connectionId: string;
};

/** The raw shape one aggregation query returns, all columns as text. */
type AggregateRow = {
  spend: string | null;
  impressions: string | null;
  clicks: string | null;
  link_clicks: string | null;
  leads: string | null;
  conversions: string | null;
  conversion_value: string | null;
  video_views: string | null;
  /**
   * Conversations started, with the count of days that carried a value.
   *
   * The companion count exists for the same reason `thruplay_days` does: a
   * `SUM` of all-NULL is NULL and a `SUM` of stored zeros is `0`, and the two
   * must not collapse into the same answer. "No day reported this" is not "the
   * ads started no conversations", and only the second is a result.
   */
  messaging_conversations: string | null;
  messaging_conversation_days: string | null;
  /** Null across the whole period when no day reported it — see `readVideo`. */
  thruplays: string | null;
  thruplay_days: string | null;
  /**
   * The view-weighted numerator and denominator of the average watch time.
   *
   * Stored per day as a mean, which cannot be averaged again: the mean of two
   * daily means is the period's mean only when both days had the same view
   * count. Multiplying each day's average by that day's views recovers total
   * seconds, and dividing by total views gives the period figure honestly.
   */
  watch_seconds_weighted: string | null;
  watch_views: string | null;
  reach: string | null;
  reach_days: string | null;
  fact_days: string | null;
  partial_days: string | null;
  currency: string | null;
  /**
   * AN-CRM: Google's `actions.extras` (no column), each with the count of days
   * that carried it, so Meta (never carries them) reads null, not zero. Only
   * the overview aggregate selects them.
   */
  interactions?: string | null;
  interaction_days?: string | null;
  all_conversions?: string | null;
  all_conversion_days?: string | null;
};

/**
 * Every read the Social Analytics dashboard makes.
 *
 * The rule that defines this service: **it never speaks to a provider.** Not to
 * refresh, not to fill a gap, not to check whether a number changed. Everything
 * it returns comes from `social_ad_metrics_daily` and the connection row, and if
 * the read model is behind then the honest answer is a stale number plus
 * `lastFactDate` saying how stale — not an inline Graph call that turns a
 * dashboard load into a rate-limited, latency-unbounded provider request that
 * fails whenever a token expires.
 *
 * Deliberately not built on `SocialAdCredentialResolver`, which is the scope
 * boundary everywhere else in this module. The resolver decrypts a token and
 * refuses on `token_expired`, `credential_removed` and `connection_not_connected`
 * — all correct for a sync, all wrong here. A disconnected account's ninety days
 * of stored history are still true, still the client's, and still what somebody
 * needs to read while they sort the credential out. Scope is enforced by making
 * it part of the lookup instead, which is the same guarantee without the token.
 */
@Injectable()
export class SocialAnalyticsReadService {
  constructor(
    @InjectRepository(SocialAdAccountConnectionEntity, 'agency')
    private readonly connectionsRepository: Repository<SocialAdAccountConnectionEntity>,
    @InjectRepository(SocialAdMetricDailyEntity, 'agency')
    private readonly metricsRepository: Repository<SocialAdMetricDailyEntity>,
    @InjectRepository(SocialAdEntity, 'agency')
    private readonly entitiesRepository: Repository<SocialAdEntity>,
    @InjectRepository(SocialAdSyncRunEntity, 'agency')
    private readonly runsRepository: Repository<SocialAdSyncRunEntity>,
    /**
     * Read-only, and a repository rather than the boost service.
     *
     * The overview counts boosts beside campaigns and ads. Reaching for
     * `SocialBoostService` would pull a write path — and a credential-capable
     * one — onto a read that must never mutate or decrypt anything, the same
     * rule `config` below is annotated with.
     */
    @InjectRepository(SocialBoostRequestEntity, 'agency')
    private readonly boostRequestsRepository: Repository<SocialBoostRequestEntity>,
    /**
     * Config only — chunk size and horizon, so the chain is measured against the
     * same plan the planner builds.
     *
     * Notably *not* `SocialAdSyncRunService`, even though it owns
     * `listBackfillChunkOutcomes` and reusing it would have been the obvious
     * move: that service holds `SocialAdCredentialResolver`, and injecting it
     * would put a token-capable dependency on the read path. The chunk log is
     * re-queried here — the same three filters and the same deterministic order
     * — rather than reached through a class that can decrypt a credential.
     */
    private readonly config: SocialAdSyncConfigService,
    /**
     * The period reach cache, read-only.
     *
     * The one dependency here that reaches a table this service does not own,
     * and it is a service rather than a repository on purpose: the two rules that
     * make `social_ad_reach_periods` correct — equality on both period endpoints,
     * and never a sum — live in that class, and a repository injected here would
     * be a second place where a `BETWEEN` could be written.
     *
     * Notably *not* `SocialAdReachPeriodService`, the one that measures. That
     * class holds a credential resolver and a Graph reader, and injecting it
     * would put a token-capable dependency behind a dashboard load — the exact
     * failure the boundary spec beside this file exists to prevent. A range
     * nobody has measured yet reports `periodReach: null`; it is never measured
     * inline.
     */
    private readonly reachPeriods: SocialAdReachPeriodReadService,
  ) {}

  /** Latest campaign identity in the already-proven connection scope;
   * reuse the canonical campaign projection without recomputing metrics. */
  async latestCampaign(input: SocialAdAnalyticsOverviewInput) {
    const connection = await this.findInScope(input);
    const latest = await this.entitiesRepository.findOne({
      where: {
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        agencyClientId: input.agencyClientId ?? IsNull(),
        connectionId: connection.id,
        entityLevel: 'campaign',
      },
      order: {
        providerCreatedTime: { direction: 'DESC', nulls: 'LAST' },
        firstSeenAt: 'DESC',
        externalId: 'DESC',
      },
      select: ['externalId', 'name', 'providerCreatedTime', 'firstSeenAt'],
    });
    if (!latest) return null;
    const metrics = await this.campaigns(input);
    return {
      externalId: latest.externalId,
      name: latest.name,
      createdAt: latest.providerCreatedTime?.toISOString() ?? null,
      selectedAt: (
        latest.providerCreatedTime ?? latest.firstSeenAt
      ).toISOString(),
      selectionBasis: latest.providerCreatedTime
        ? 'provider_created_time'
        : 'first_seen_at',
      currency: metrics.currency,
      period: metrics.period,
      metrics:
        metrics.items.find((row) => row.externalId === latest.externalId) ??
        null,
    };
  }

  /**
   * The ad accounts this caller may report on, for the dashboard's picker.
   *
   * Exists because the settings screen's `GET /social/integrations/connections`
   * is guarded by `social.settings.integrations.manage.admin`. A manager holding
   * only the operational analytics permission would be refused by it and land on
   * a dashboard with nothing to select — so the choice was to weaken that guard
   * or to add this. Weakening it would have made every analytics reader able to
   * see the credential surface, which is the wrong trade: this returns strictly
   * less, under the permission that already governs reading these numbers.
   *
   * Every connection in scope is returned, including disconnected ones, for the
   * same reason the rest of this service reads them — their stored history is
   * still real, and a picker that hid them would make that history unreachable.
   * `connectionStatus` travels so the UI can say the account is no longer being
   * updated instead of implying the numbers are current.
   */
  async listConnections(
    input: SocialAdAnalyticsScope,
  ): Promise<SocialAdAnalyticsConnectionView[]> {
    const connections = await this.connectionsRepository.find({
      where: {
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        // `IsNull()`, not `null` — see `findInScope`. A literal null here reads
        // as "no filter" and would list every managed client's ad accounts.
        agencyClientId: input.agencyClientId ?? IsNull(),
        companyContextId: input.companyContextId ?? IsNull(),
        // Only rows that reached an ad account.
        //
        // A connection abandoned mid-OAuth — the operator closed the Meta
        // window, or the exchange failed — is stored with no
        // `external_account_id` and never acquires one. It cannot have a single
        // fact, so offering it in a picker gives the reader an unnamed option
        // that reports zeros forever. This is a reporting surface, and the only
        // accounts worth listing are the ones that can be reported on; the
        // settings screen still shows every row, because resolving that failed
        // attempt is its job.
        externalAccountId: Not(IsNull()),
      },
      // Named columns rather than the whole row: the entity carries
      // `access_token_encrypted` and `oauth_state_hash`, and neither should be
      // loaded into a process that is about to serialize a response.
      select: [
        'id',
        'provider',
        'connectionStatus',
        'accountName',
        'externalAccountId',
        'currency',
        'timezone',
        'lastSyncedAt',
      ],
      // Named accounts first, then oldest — a stable order, so the auto-select
      // of a single account and the default of a list do not depend on
      // Postgres's physical row order.
      order: { accountName: 'ASC', createdAt: 'ASC' },
    });

    return connections.map(toSocialAdAnalyticsConnectionView);
  }

  /**
   * Totals, KPIs and period-over-period movement for one connection.
   *
   * Three queries and no provider call: the connection (which also enforces
   * scope), the current period's aggregate, and the previous period's. The
   * comparison window is derived, never accepted from the caller — a client that
   * could name both sides could compare a month against a day and present the
   * difference as growth.
   */
  async overview(
    input: SocialAdAnalyticsOverviewInput,
  ): Promise<SocialAdAnalyticsOverviewView> {
    const period = parseAnalyticsPeriod({
      since: input.since,
      until: input.until,
    });
    const comparison = previousAnalyticsPeriod(period);

    // `externalAccountId` joins the fact aggregates to the reach cache, whose
    // rows are keyed by the ad account rather than by the connection: a
    // measurement is about an account, and the same account re-connected after a
    // credential was replaced is the same audience.
    const connection = await this.findInScope(input, [
      'id',
      'timezone',
      'currency',
      'externalAccountId',
      'provider',
    ]);

    const [
      current,
      previous,
      lastFactDate,
      currentReach,
      previousReach,
      counts,
      previousCounts,
      actionFacts,
      currentResults,
      previousResults,
    ] = await Promise.all([
      this.aggregate(connection.id, period),
      this.aggregate(connection.id, comparison),
      this.findLastFactDate(connection.id),
      this.findPeriodReach(connection, period),
      // Looked up for the comparison window too, and usually null: only the
      // presets are pre-measured, and the window immediately preceding a preset
      // is not one of them. A null there is the honest answer — the alternative
      // would be a period-over-period reach comparison where one side is a
      // measurement and the other a sum.
      this.findPeriodReach(connection, comparison),
      this.countInventory(connection.id, period),
      this.countInventory(connection.id, comparison),
      // One pass over the action payloads, two lists out. Both read the same
      // rows with the same filter, so a second query would double the scan to
      // re-derive facts already in hand.
      this.aggregateActionFacts(connection.id, period),
      this.aggregateResults(connection, period),
      this.aggregateResults(connection, comparison),
    ]);

    return {
      connectionId: connection.id,
      // From the connection rather than from a fact row: the account's zone is
      // what defined every stored `metric_date`, and it is the only zone in
      // which the requested period means what the caller intended.
      timezone: connection.timezone ?? '',
      currency: current.currency ?? connection.currency ?? null,
      period: { since: period.since, until: period.until },
      comparisonPeriod: { since: comparison.since, until: comparison.until },
      current: {
        ...this.toTotals(current, currentReach),
        ...toResults(current, currentResults, ACCOUNT_RESULTS),
      },
      previous: {
        ...this.toTotals(previous, previousReach),
        ...toResults(previous, previousResults, ACCOUNT_RESULTS),
      },
      change: this.toChange(current, previous),
      counts,
      previousCounts,
      conversions: actionFacts.conversions,
      actionTypes: actionFacts.actionTypes,
      hasPartialData: toCount(current.partial_days) > 0n,
      lastFactDate,
    };
  }

  /**
   * Catalogued conversion events over the period, read from stored `actions`.
   *
   * ## Why this is one query and not one per event
   *
   * Every catalogued type is summed in a single pass, in the database, and the
   * alias rule is applied here afterwards. The obvious alternative — a query
   * per event, or a `jsonb_each` unnest joined per alias — multiplies a
   * dashboard load by twenty for numbers that are usually all null.
   *
   * The pass sums *every* alias independently; the first-present rule that
   * collapses them into one figure is applied in `readConversion` over the
   * result. That ordering matters and is not an implementation detail: summing
   * after collapsing would let a period where Meta reported `purchase` on some
   * days and `omni_purchase` on others silently drop half the sales, because
   * the winning alias would be chosen once for the whole period instead of
   * being a property of each day.
   *
   * Which is also why the day-level collapse is what happens: each day's map is
   * collapsed by the alias rule, then the collapsed counts are added. A day is
   * the grain Meta de-duplicates at, so it is the grain the rule must run at.
   *
   * ## What it does not do
   *
   * No index serves this and none is proposed. It reads the same rows the
   * totals already scan, for a period a dashboard has already bounded, and the
   * payload is small. If an account ever makes this slow the answer is to
   * promote that specific event to a column — the path `leads` and
   * `messagingConversations` took — not to index a JSONB path that twenty
   * events share.
   */
  private async aggregateActionFacts(
    connectionId: string,
    period: SocialAdAnalyticsPeriod,
  ): Promise<{
    conversions: SocialAdConversionTotal[];
    actionTypes: SocialAdActionTypeTotal[];
  }> {
    const rows = await this.metricsRepository
      .createQueryBuilder('fact')
      .select('fact.actions', 'actions')
      .addSelect('fact.spend', 'spend')
      .where('fact.connection_id = :connectionId', { connectionId })
      .andWhere('fact.entity_level = :level', { level: OVERVIEW_ENTITY_LEVEL })
      .andWhere('fact.source = :source', { source: OVERVIEW_SOURCE })
      .andWhere('fact.attribution_setting = :attribution', {
        attribution: ANALYTICS_ATTRIBUTION,
      })
      .andWhere('fact.metric_date BETWEEN :since AND :until', {
        since: period.since,
        until: period.until,
      })
      // Rows with no action payload cannot contribute, and skipping them in SQL
      // keeps an account that has never converted from shipping its whole
      // history to this process to be discarded here.
      .andWhere(`fact.actions -> 'counts' <> '{}'::jsonb`)
      .getRawMany<{ actions: unknown; spend: string | null }>();

    // Spend is summed over the same rows the events came from, not over the
    // period: a cost-per-event whose numerator included days the payload was
    // missing would divide a larger spend by the same count and overstate cost.
    let spend = 0n;
    const totals = new Map<
      string,
      { count: bigint; value: bigint; hasValue: boolean }
    >();
    const seen = new Set<string>();
    // Keyed by canonical type. A grouped type accumulates under its canonical
    // name so the four names Meta sends for one lead land in one entry.
    const byType = new Map<string, bigint>();

    for (const row of rows) {
      spend += parseScaledAmount(row.spend) ?? 0n;

      const breakdown = readStoredActions(row.actions);

      accumulateActionTypes(breakdown, byType);

      for (const definition of META_CONVERSION_CATALOG) {
        const one = readConversion(breakdown, definition);

        if (one.count === null && one.value === null) continue;

        seen.add(definition.id);

        const running = totals.get(definition.id) ?? {
          count: 0n,
          value: 0n,
          hasValue: false,
        };

        running.count += BigInt(one.count ?? '0');

        // Tracked rather than inferred from the sum being non-zero. An event
        // Meta priced at zero and an event Meta priced not at all both add 0n
        // here, and only the first is a measurement — the same distinction the
        // nullable columns exist for, one level down.
        if (one.value !== null) {
          running.value += parseScaledAmount(one.value) ?? 0n;
          running.hasValue = true;
        }

        totals.set(definition.id, running);
      }
    }

    // Catalog order, not insertion order: the response should not reorder
    // itself because one day's payload happened to list events differently.
    const conversions = META_CONVERSION_CATALOG.filter((one) =>
      seen.has(one.id),
    ).map((definition) => {
      const running = totals.get(definition.id) ?? {
        count: 0n,
        value: 0n,
        hasValue: false,
      };

      // Null unless a value actually arrived. A monetary event the account
      // reported without a price — a purchase with no revenue configured on
      // the pixel — has no value and no ROAS, and rendering either as zero
      // would report a working shop as one that earns nothing.
      const value = running.hasValue ? running.value : null;

      return {
        id: definition.id,
        label: definition.label,
        group: definition.group,
        count: running.count.toString(),
        value: value === null ? null : formatScaledAmount(value),
        costPer: formatDerived(divideScaled(spend, running.count * 1_000_000n)),
        // Null when nothing was spent too — the same zero-denominator rule
        // every other KPI follows.
        roas: value === null ? null : formatDerived(divideScaled(value, spend)),
        verified: definition.verified,
      };
    });

    return { conversions, actionTypes: rankActionTypes(byType, spend) };
  }

  /**
   * How many campaigns, ads and boosts the period contained.
   *
   * Counted from delivery rather than from the mirror. `social_ad_entities`
   * holds every object ever synced — on the production account, 72 campaigns
   * and 260 ads of which 1 and 6 are active — so counting rows there would put
   * "72 campanhas" beside one week of spend and invite the reader to divide.
   * `COUNT(DISTINCT ...)` over the facts answers the question actually being
   * asked: how many were running.
   *
   * Ads are counted at `entity_level = 'ad'`, which this deployment does not
   * yet ingest — so the honest answer today is 0, and it becomes real the day
   * ad-level insights are switched on without this query changing.
   *
   * Boosts come from this platform's own table, scoped by the period's calendar
   * days in the account's zone. They are not a Meta object: a boost is a thing
   * this product did, and counting it beside Meta's own objects is the whole
   * point of showing it.
   */
  private async countInventory(
    connectionId: string,
    period: SocialAdAnalyticsPeriod,
  ): Promise<SocialAdInventoryCounts> {
    const delivered = await this.metricsRepository
      .createQueryBuilder('fact')
      .select(
        `COUNT(DISTINCT fact.campaign_external_id) FILTER (WHERE fact.entity_level = '${CAMPAIGN_ENTITY_LEVEL}')`,
        'campaigns',
      )
      .addSelect(
        `COUNT(DISTINCT fact.entity_external_id) FILTER (WHERE fact.entity_level = 'ad')`,
        'ads',
      )
      .where('fact.connection_id = :connectionId', { connectionId })
      .andWhere('fact.source = :source', { source: OVERVIEW_SOURCE })
      .andWhere('fact.metric_date BETWEEN :since AND :until', {
        since: period.since,
        until: period.until,
      })
      .getRawOne<{ campaigns: string | null; ads: string | null }>();

    const boosts = await this.boostRequestsRepository
      .createQueryBuilder('boost')
      .select('COUNT(boost.id)', 'boosts')
      .where('boost.connection_id = :connectionId', { connectionId })
      .andWhere('boost.created_at >= :since', { since: `${period.since}` })
      .andWhere('boost.created_at < (:until::date + 1)', {
        until: period.until,
      })
      .getRawOne<{ boosts: string | null }>();

    return {
      campaigns: toCount(delivered?.campaigns).toString(),
      ads: toCount(delivered?.ads).toString(),
      boosts: toCount(boosts?.boosts).toString(),
    };
  }

  /**
   * One point per calendar day, ascending, with KPIs derived per day.
   *
   * The series is *continuous*: every day between `since` and `until` appears
   * exactly once, and a day the read model never observed carries
   * `hasData: false` with nulls rather than zeros. Returning only observed days
   * would leave a chart unable to tell "spent nothing" from "never synced" — it
   * would draw a straight line across both — and emitting zeros would state the
   * stronger of those two as fact.
   *
   * The days are generated here rather than by `generate_series` so the calendar
   * arithmetic stays in the one module that already owns it, and so the gap
   * logic is exercised by the same unit tests as everything else.
   */
  async timeseries(
    input: SocialAdAnalyticsOverviewInput & {
      /**
       * One campaign instead of the account: its campaign-level facts, same
       * continuous calendar. Used by the Client Area Overview's last campaign.
       */
      campaignExternalId?: string;
    },
  ): Promise<SocialAdAnalyticsSeriesView> {
    const period = parseAnalyticsPeriod({
      since: input.since,
      until: input.until,
    });

    const connection = await this.findInScope(input, [
      'id',
      'timezone',
      'currency',
      'provider',
    ]);

    const query = this.metricsRepository
      .createQueryBuilder('fact')
      .select(`to_char(fact.metric_date, 'YYYY-MM-DD')`, 'metric_date')
      .addSelect('SUM(fact.spend)', 'spend')
      .addSelect('SUM(fact.impressions)', 'impressions')
      .addSelect('SUM(fact.clicks)', 'clicks')
      .addSelect('SUM(fact.link_clicks)', 'link_clicks')
      .addSelect('SUM(fact.leads)', 'leads')
      .addSelect('SUM(fact.conversions)', 'conversions')
      .addSelect('SUM(fact.conversion_value)', 'conversion_value')
      .addSelect('SUM(fact.video_views)', 'video_views')
      .addSelect('SUM(fact.messaging_conversations)', 'messaging_conversations')
      .addSelect(
        'COUNT(fact.messaging_conversations)',
        'messaging_conversation_days',
      )
      .addSelect('SUM(fact.thruplays)', 'thruplays')
      .addSelect('COUNT(fact.thruplays)', 'thruplay_days')
      // Weighted the same way the period total is, even though the group is a
      // single day: a day holds several rows and their per-row averages do not
      // average either. `readWeightedAverage` then reads identically here and
      // in the overview, which is the point of reusing it.
      .addSelect(
        'SUM(fact.video_avg_watch_seconds * fact.video_views)',
        'watch_seconds_weighted',
      )
      .addSelect(
        'SUM(fact.video_views) FILTER (WHERE fact.video_avg_watch_seconds IS NOT NULL)',
        'watch_views',
      )
      // Grouped by day, so this sum is over one day's rows only — the grain
      // reach was measured at. This is the one query in the module where
      // returning it is honest.
      .addSelect('SUM(fact.reach)', 'reach')
      .addSelect('COUNT(fact.reach)', 'reach_days')
      .addSelect('COUNT(DISTINCT fact.metric_date)', 'fact_days')
      .addSelect('bool_or(fact.is_partial)', 'is_partial')
      .addSelect('MAX(fact.currency)', 'currency')
      .where('fact.connection_id = :connectionId', {
        connectionId: connection.id,
      })
      .andWhere('fact.entity_level = :level', {
        level: input.campaignExternalId
          ? CAMPAIGN_ENTITY_LEVEL
          : OVERVIEW_ENTITY_LEVEL,
      })
      .andWhere('fact.source = :source', { source: OVERVIEW_SOURCE })
      .andWhere('fact.attribution_setting = :attribution', {
        attribution: ANALYTICS_ATTRIBUTION,
      })
      .andWhere('fact.metric_date BETWEEN :since AND :until', {
        since: period.since,
        until: period.until,
      });
    if (input.campaignExternalId)
      query.andWhere('fact.campaign_external_id = :campaignExternalId', {
        campaignExternalId: input.campaignExternalId,
      });
    const [rows, results] = await Promise.all([
      query
        .groupBy('fact.metric_date')
        .orderBy('fact.metric_date', 'ASC')
        .getRawMany<
          AggregateRow & { metric_date: string; is_partial: boolean }
        >(),
      this.aggregateResults(connection, period, {
        by: 'day',
        campaignExternalId: input.campaignExternalId,
      }),
    ]);

    const byDate = new Map(rows.map((row) => [row.metric_date, row]));

    const points: SocialAdSeriesPoint[] = [];
    let currency: string | null = null;

    for (let day = period.since; day <= period.until; day = shiftDay(day, 1)) {
      const row = byDate.get(day);

      if (!row) {
        points.push(emptySeriesPoint(day));
        continue;
      }

      currency ??= row.currency ?? null;
      points.push({
        ...toSeriesPoint(day, row),
        ...toResults(row, results, day),
      });
    }

    return {
      connectionId: connection.id,
      timezone: connection.timezone ?? '',
      currency: currency ?? connection.currency ?? null,
      period: { since: period.since, until: period.until },
      seriesMode: 'continuous',
      points,
      observedDays: rows.length,
      hasPartialData: rows.some((row) => row.is_partial),
    };
  }

  /**
   * Per-campaign totals for the period, ranked.
   *
   * Two steps rather than one join: the facts are aggregated by
   * `campaign_external_id` first, and the hierarchy is looked up separately and
   * merged in memory. A single join would be tidier to write and worse in two
   * ways — a campaign whose row has not been mirrored yet would vanish from an
   * inner join (taking its spend with it) and the identity condition would have
   * to be repeated on every branch of the query, which is the condition that
   * must not be got wrong.
   *
   * Only campaigns with at least one fact in the period appear. This is a
   * ranking of what ran; padding it with every campaign that ever existed would
   * bury the answer under paused history.
   */
  async campaigns(
    input: SocialAdAnalyticsCampaignsInput,
  ): Promise<SocialAdAnalyticsCampaignsView> {
    const period = parseAnalyticsPeriod({
      since: input.since,
      until: input.until,
    });
    const sort = input.sort ?? 'spend';
    const direction = input.direction ?? 'desc';

    const connection = await this.findInScope(input, [
      'id',
      'timezone',
      'currency',
      'provider',
    ]);

    const rows = await this.metricsRepository
      .createQueryBuilder('fact')
      .select('fact.campaign_external_id', 'campaign_external_id')
      .addSelect('SUM(fact.spend)', 'spend')
      .addSelect('SUM(fact.impressions)', 'impressions')
      .addSelect('SUM(fact.clicks)', 'clicks')
      .addSelect('SUM(fact.link_clicks)', 'link_clicks')
      .addSelect('SUM(fact.leads)', 'leads')
      .addSelect('SUM(fact.conversions)', 'conversions')
      .addSelect('SUM(fact.conversion_value)', 'conversion_value')
      .addSelect('SUM(fact.video_views)', 'video_views')
      .addSelect('SUM(fact.messaging_conversations)', 'messaging_conversations')
      .addSelect(
        'COUNT(fact.messaging_conversations)',
        'messaging_conversation_days',
      )
      .addSelect('SUM(fact.reach)', 'reach')
      .addSelect('COUNT(fact.reach)', 'reach_days')
      .addSelect('COUNT(DISTINCT fact.metric_date)', 'fact_days')
      .addSelect(
        'COUNT(DISTINCT fact.metric_date) FILTER (WHERE fact.is_partial)',
        'partial_days',
      )
      .addSelect('MAX(fact.currency)', 'currency')
      .where('fact.connection_id = :connectionId', {
        connectionId: connection.id,
      })
      .andWhere('fact.entity_level = :level', { level: CAMPAIGN_ENTITY_LEVEL })
      .andWhere('fact.source = :source', { source: OVERVIEW_SOURCE })
      .andWhere('fact.attribution_setting = :attribution', {
        attribution: ANALYTICS_ATTRIBUTION,
      })
      .andWhere('fact.campaign_external_id IS NOT NULL')
      .andWhere('fact.metric_date BETWEEN :since AND :until', {
        since: period.since,
        until: period.until,
      })
      .groupBy('fact.campaign_external_id')
      // The sort is a lookup into a closed map, never the caller's string. See
      // `CAMPAIGN_SORT_SQL`.
      .orderBy(
        CAMPAIGN_SORT_SQL[sort],
        direction === 'asc' ? 'ASC' : 'DESC',
        'NULLS LAST',
      )
      // A stable tiebreak, so two campaigns with identical spend do not swap
      // places between requests and make a table appear to flicker.
      .addOrderBy('fact.campaign_external_id', 'ASC')
      .getRawMany<AggregateRow & { campaign_external_id: string }>();

    const [identities, results] = await Promise.all([
      this.findCampaignIdentities(
        connection,
        rows.map((row) => row.campaign_external_id),
      ),
      this.aggregateRowResults(connection, period, { by: 'campaign' }),
    ]);

    return {
      connectionId: connection.id,
      timezone: connection.timezone ?? '',
      currency: rows[0]?.currency ?? connection.currency ?? null,
      period: { since: period.since, until: period.until },
      sort,
      direction,
      items: sortByResults(
        rows.map((row) => ({
          ...this.toCampaignRow(row, identities.get(row.campaign_external_id)),
          ...toRowResults(row, results, row.campaign_external_id),
        })),
        results && sort === 'conversions' ? direction : null,
      ),
      total: rows.length,
    };
  }

  /**
   * Per-ad-set totals for the period, ranked.
   *
   * Same two-step shape as `campaigns()`: facts are aggregated by
   * `entity_external_id` first (the generic identity column at every level
   * below account), and the hierarchy is looked up separately and merged in
   * memory, for the same reason — an unmirrored ad set must not vanish from an
   * inner join, and the five-part identity condition must not be duplicated
   * across branches.
   *
   * `campaign_external_id` is carried through from the fact row (denormalised
   * onto every ad-set fact already) so a caller can group ad sets under their
   * campaign without a second round trip.
   *
   * Only ad sets with at least one fact in the period appear.
   */
  async adSets(
    input: SocialAdAnalyticsAdSetsInput,
  ): Promise<SocialAdAnalyticsAdSetsView> {
    const period = parseAnalyticsPeriod({
      since: input.since,
      until: input.until,
    });
    const sort = input.sort ?? 'spend';
    const direction = input.direction ?? 'desc';

    const connection = await this.findInScope(input, [
      'id',
      'timezone',
      'currency',
      'provider',
    ]);

    const rows = await this.metricsRepository
      .createQueryBuilder('fact')
      .select('fact.entity_external_id', 'entity_external_id')
      .addSelect('MAX(fact.campaign_external_id)', 'campaign_external_id')
      .addSelect('SUM(fact.spend)', 'spend')
      .addSelect('SUM(fact.impressions)', 'impressions')
      .addSelect('SUM(fact.clicks)', 'clicks')
      .addSelect('SUM(fact.link_clicks)', 'link_clicks')
      .addSelect('SUM(fact.leads)', 'leads')
      .addSelect('SUM(fact.conversions)', 'conversions')
      .addSelect('SUM(fact.conversion_value)', 'conversion_value')
      .addSelect('SUM(fact.video_views)', 'video_views')
      .addSelect('SUM(fact.messaging_conversations)', 'messaging_conversations')
      .addSelect(
        'COUNT(fact.messaging_conversations)',
        'messaging_conversation_days',
      )
      .addSelect('SUM(fact.reach)', 'reach')
      .addSelect('COUNT(fact.reach)', 'reach_days')
      .addSelect('COUNT(DISTINCT fact.metric_date)', 'fact_days')
      .addSelect(
        'COUNT(DISTINCT fact.metric_date) FILTER (WHERE fact.is_partial)',
        'partial_days',
      )
      .addSelect('MAX(fact.currency)', 'currency')
      .where('fact.connection_id = :connectionId', {
        connectionId: connection.id,
      })
      .andWhere('fact.entity_level = :level', { level: ADSET_ENTITY_LEVEL })
      .andWhere('fact.source = :source', { source: OVERVIEW_SOURCE })
      .andWhere('fact.attribution_setting = :attribution', {
        attribution: ANALYTICS_ATTRIBUTION,
      })
      .andWhere('fact.metric_date BETWEEN :since AND :until', {
        since: period.since,
        until: period.until,
      })
      .groupBy('fact.entity_external_id')
      // The sort is a lookup into a closed map, never the caller's string. See
      // `ADSET_SORT_SQL`.
      .orderBy(
        ADSET_SORT_SQL[sort],
        direction === 'asc' ? 'ASC' : 'DESC',
        'NULLS LAST',
      )
      // A stable tiebreak, so two ad sets with identical spend do not swap
      // places between requests and make a table appear to flicker.
      .addOrderBy('fact.entity_external_id', 'ASC')
      .getRawMany<
        AggregateRow & {
          entity_external_id: string;
          campaign_external_id: string | null;
        }
      >();

    const [identities, results] = await Promise.all([
      this.findAdSetIdentities(
        connection,
        rows.map((row) => row.entity_external_id),
      ),
      this.aggregateRowResults(connection, period, { by: 'entity' }),
    ]);

    return {
      connectionId: connection.id,
      timezone: connection.timezone ?? '',
      currency: rows[0]?.currency ?? connection.currency ?? null,
      period: { since: period.since, until: period.until },
      sort,
      direction,
      items: sortByResults(
        rows.map((row) => ({
          ...this.toAdSetRow(row, identities.get(row.entity_external_id)),
          ...toRowResults(row, results, row.entity_external_id),
        })),
        results && sort === 'conversions' ? direction : null,
      ),
      total: rows.length,
    };
  }

  /**
   * Per-ad totals for the period, ranked.
   *
   * The same two-step shape as `adSets()`, aggregating `entity_external_id` at
   * `entity_level = 'ad'` and merging the hierarchy in memory — an ad that
   * delivered before the mirror saw it must still show its spend rather than
   * vanish from an inner join.
   *
   * This is the level where "which creative worked" can be answered, and the
   * only one: one ad set routinely runs several ads against one audience on one
   * budget, so splitting an ad set's spend between them would be an estimate,
   * not a measurement.
   *
   * `adSetExternalId` comes from the mirror rather than from the fact, unlike
   * `campaignExternalId` which is denormalised onto every ad row. See
   * `SocialAdAdRow` for why an ad set id must not be written into the column
   * whose index answers "this campaign's objects".
   *
   * Only ads with at least one fact in the period appear. On the production
   * account that is the difference between 3 rows and 260: Meta reports nothing
   * for an ad that did not deliver, and padding the table with every ad that
   * ever existed would bury the answer under paused history.
   */
  async ads(
    input: SocialAdAnalyticsAdsInput,
  ): Promise<SocialAdAnalyticsAdsView> {
    const period = parseAnalyticsPeriod({
      since: input.since,
      until: input.until,
    });
    const sort = input.sort ?? 'spend';
    const direction = input.direction ?? 'desc';

    const connection = await this.findInScope(input, [
      'id',
      'timezone',
      'currency',
      'provider',
    ]);

    const rows = await this.metricsRepository
      .createQueryBuilder('fact')
      .select('fact.entity_external_id', 'entity_external_id')
      .addSelect('MAX(fact.campaign_external_id)', 'campaign_external_id')
      .addSelect('SUM(fact.spend)', 'spend')
      .addSelect('SUM(fact.impressions)', 'impressions')
      .addSelect('SUM(fact.clicks)', 'clicks')
      .addSelect('SUM(fact.link_clicks)', 'link_clicks')
      .addSelect('SUM(fact.leads)', 'leads')
      .addSelect('SUM(fact.conversions)', 'conversions')
      .addSelect('SUM(fact.conversion_value)', 'conversion_value')
      .addSelect('SUM(fact.video_views)', 'video_views')
      .addSelect('SUM(fact.messaging_conversations)', 'messaging_conversations')
      .addSelect(
        'COUNT(fact.messaging_conversations)',
        'messaging_conversation_days',
      )
      .addSelect('SUM(fact.reach)', 'reach')
      .addSelect('COUNT(fact.reach)', 'reach_days')
      .addSelect('COUNT(DISTINCT fact.metric_date)', 'fact_days')
      .addSelect(
        'COUNT(DISTINCT fact.metric_date) FILTER (WHERE fact.is_partial)',
        'partial_days',
      )
      .addSelect('MAX(fact.currency)', 'currency')
      .where('fact.connection_id = :connectionId', {
        connectionId: connection.id,
      })
      .andWhere('fact.entity_level = :level', { level: AD_ENTITY_LEVEL })
      .andWhere('fact.source = :source', { source: OVERVIEW_SOURCE })
      .andWhere('fact.attribution_setting = :attribution', {
        attribution: ANALYTICS_ATTRIBUTION,
      })
      .andWhere('fact.metric_date BETWEEN :since AND :until', {
        since: period.since,
        until: period.until,
      })
      .groupBy('fact.entity_external_id')
      // The sort is a lookup into a closed map, never the caller's string. See
      // `AD_SORT_SQL`.
      .orderBy(
        AD_SORT_SQL[sort],
        direction === 'asc' ? 'ASC' : 'DESC',
        'NULLS LAST',
      )
      // A stable tiebreak, so two ads with identical spend do not swap places
      // between requests and make a table appear to flicker.
      .addOrderBy('fact.entity_external_id', 'ASC')
      .getRawMany<
        AggregateRow & {
          entity_external_id: string;
          campaign_external_id: string | null;
        }
      >();

    const [identities, results] = await Promise.all([
      this.findAdIdentities(
        connection,
        rows.map((row) => row.entity_external_id),
      ),
      this.aggregateRowResults(connection, period, {
        by: 'entity',
        level: AD_ENTITY_LEVEL,
      }),
    ]);

    return {
      connectionId: connection.id,
      timezone: connection.timezone ?? '',
      currency: rows[0]?.currency ?? connection.currency ?? null,
      period: { since: period.since, until: period.until },
      sort,
      direction,
      items: sortByResults(
        rows.map((row) => ({
          ...this.toAdRow(row, identities.get(row.entity_external_id)),
          ...toRowResults(row, results, row.entity_external_id),
        })),
        results && sort === 'conversions' ? direction : null,
      ),
      total: rows.length,
    };
  }

  /**
   * How current this connection's read model is, and where its backfill stands.
   *
   * Pure: it derives the chain's state from the run log using the very functions
   * the planner uses, and enqueues nothing. Calling `planNext` here would have
   * been shorter and would have made loading a dashboard queue provider work —
   * a read endpoint with a side effect that costs quota.
   */
  async freshness(
    input: SocialAdAnalyticsFreshnessInput,
  ): Promise<SocialAdAnalyticsFreshnessView> {
    const connection = await this.findInScope(input, [
      'id',
      'timezone',
      'currency',
      'connectionStatus',
      'lastSyncedAt',
      'lastSyncError',
    ]);

    const [metrics, outcomes, dailyRun, intradayRun] = await Promise.all([
      this.readMetricsFreshness(connection.id),
      this.listBackfillChunkOutcomes(connection.id),
      this.findLatestSuccessfulRun(connection.id, 'daily'),
      this.findLatestSuccessfulRun(connection.id, 'intraday'),
    ]);

    return {
      connectionId: connection.id,
      timezone: connection.timezone ?? '',
      connectionStatus: connection.connectionStatus,
      lastSyncedAt: connection.lastSyncedAt?.toISOString() ?? null,
      lastSyncError: connection.lastSyncError ?? null,
      metrics,
      runs: {
        latestSuccessfulDailyRun: dailyRun,
        latestSuccessfulIntradayRun: intradayRun,
      },
      backfill: this.describeBackfill(outcomes),
      hasPartialData: metrics.latestPartialMetricDate !== null,
    };
  }

  /**
   * The backfill chain, folded from the same per-chunk states the planner uses.
   *
   * `resolveChunkState` and `planBackfillChunks` are imported rather than
   * reimplemented, and the anchor is read from the run log exactly as the
   * planner reads it — newest `window_end` among this connection's own backfill
   * runs, never recomputed from today. A chain begun fifteen days ago reports
   * the anchor it started with, which is the only figure comparable with the
   * chunk boundaries the queue is working through.
   */
  private describeBackfill(
    outcomes: readonly SocialAdBackfillChunkOutcome[],
  ): SocialAdAnalyticsFreshnessView['backfill'] {
    const anchor = outcomes[0]?.until ?? null;
    const totalDays = this.config.backfillDays;

    if (!anchor || totalDays <= 0) {
      return {
        status: toBackfillChainStatus({
          hasChain: false,
          firstUncovered: null,
        }),
        anchor,
        chunksTotal: 0,
        chunksSucceeded: 0,
        chunksInFlight: 0,
        stalled: false,
        complete: false,
      };
    }

    const chunks = planBackfillChunks({
      anchor,
      totalDays,
      chunkDays: this.config.backfillChunkDays,
    });
    const byWindow = groupOutcomesByWindow(outcomes);

    const states = chunks.map((chunk) =>
      resolveChunkState(byWindow.get(chunk.until) ?? []),
    );
    const firstUncovered = states.find((state) => state !== 'covered') ?? null;

    const status = toBackfillChainStatus({ hasChain: true, firstUncovered });

    return {
      status,
      anchor,
      chunksTotal: chunks.length,
      chunksSucceeded: states.filter((state) => state === 'covered').length,
      chunksInFlight: states.filter((state) => state === 'in_flight').length,
      stalled: status === 'stalled',
      complete: status === 'complete',
    };
  }

  private async readMetricsFreshness(
    connectionId: string,
  ): Promise<SocialAdAnalyticsFreshnessView['metrics']> {
    const row = await this.metricsRepository
      .createQueryBuilder('fact')
      .select(`to_char(MAX(fact.metric_date), 'YYYY-MM-DD')`, 'latest')
      .addSelect(
        `to_char(MAX(fact.metric_date) FILTER (WHERE NOT fact.is_partial), 'YYYY-MM-DD')`,
        'latest_closed',
      )
      .addSelect(
        `to_char(MAX(fact.metric_date) FILTER (WHERE fact.is_partial), 'YYYY-MM-DD')`,
        'latest_partial',
      )
      .addSelect('MAX(fact.synced_at)', 'latest_synced_at')
      .where('fact.connection_id = :connectionId', { connectionId })
      .andWhere('fact.entity_level = :level', { level: OVERVIEW_ENTITY_LEVEL })
      .andWhere('fact.source = :source', { source: OVERVIEW_SOURCE })
      .andWhere('fact.attribution_setting = :attribution', {
        attribution: ANALYTICS_ATTRIBUTION,
      })
      .getRawOne<{
        latest: string | null;
        latest_closed: string | null;
        latest_partial: string | null;
        latest_synced_at: Date | string | null;
      }>();

    return {
      latestMetricDate: row?.latest ?? null,
      latestClosedMetricDate: row?.latest_closed ?? null,
      latestPartialMetricDate: row?.latest_partial ?? null,
      latestMetricsSyncedAt: readInstant(row?.latest_synced_at ?? null),
    };
  }

  /**
   * Every `backfill` run of this connection, newest window first.
   *
   * Deliberately identical to `SocialAdSyncRunService.listBackfillChunkOutcomes`
   * — same filters, same three-part order — because the chain state this feeds
   * must match what the planner computes exactly. The duplication buys the read
   * path its independence from a service that holds a credential resolver; the
   * gated spec asserts both produce the same answer so the two cannot drift
   * silently.
   *
   * `window_end DESC` alone is not a total order: a window can carry several
   * attempts once a stalled chunk is resumed, and tied rows come back in
   * whatever order the plan produces. `created_at, id` make the anchor
   * deterministic.
   */
  private async listBackfillChunkOutcomes(
    connectionId: string,
  ): Promise<SocialAdBackfillChunkOutcome[]> {
    const rows = await this.runsRepository
      .createQueryBuilder('run')
      .select(`to_char(run.window_end, 'YYYY-MM-DD')`, 'until')
      .addSelect('run.status', 'status')
      // Part of the chunk's state since I3.4: a run that succeeded at a
      // narrower set of levels did not cover the window this plan now asks
      // about. Omitting it here would make the freshness card report a chain
      // complete while the planner was still fetching it.
      .addSelect('run.entity_levels', 'entity_levels')
      .where('run.connection_id = :connectionId', { connectionId })
      .andWhere(`run.run_kind = 'backfill'`)
      .andWhere('run.window_end IS NOT NULL')
      .orderBy('run.window_end', 'DESC')
      .addOrderBy('run.created_at', 'ASC')
      .addOrderBy('run.id', 'ASC')
      .getRawMany<{
        until: string;
        status: SocialAdBackfillChunkOutcome['status'];
        entity_levels: unknown;
      }>();

    // Mapped rather than cast. `getRawMany<T>` is an assertion, not a
    // conversion: the raw row is keyed by the SQL alias, so a cast to the
    // camel-cased type left `entityLevels` quietly `undefined` — which
    // `coversInsightsLevels` reads as "covers nothing". It failed closed, which
    // is the right direction, but it reported every chain as incomplete.
    return rows.map((row) => ({
      until: row.until,
      status: row.status,
      entityLevels: row.entity_levels,
    }));
  }

  private async findLatestSuccessfulRun(
    connectionId: string,
    runKind: string,
  ): Promise<string | null> {
    const row = await this.runsRepository
      .createQueryBuilder('run')
      .select('MAX(run.finished_at)', 'finished_at')
      .where('run.connection_id = :connectionId', { connectionId })
      .andWhere('run.run_kind = :runKind', { runKind })
      .andWhere(`run.status = 'succeeded'`)
      .getRawOne<{ finished_at: Date | string | null }>();

    return readInstant(row?.finished_at ?? null);
  }

  /**
   * Campaign names and statuses, looked up under the full identity.
   *
   * The `where` is the whole point of this method. `social_ad_entities` is
   * unique on `(tenant, workspace, connection, level, external_id)`, and every
   * one of those five is bound here: Meta's campaign ids are unique per Business
   * rather than globally, so a lookup by `external_id` alone could return
   * another tenant's campaign name for this tenant's spend — a cross-tenant
   * disclosure through a column nobody thinks of as sensitive.
   *
   * Scope comes from the resolved connection row, never from the request.
   */
  private async findCampaignIdentities(
    connection: SocialAdAccountConnectionEntity,
    externalIds: readonly string[],
  ): Promise<Map<string, SocialAdEntity>> {
    if (externalIds.length === 0) return new Map();

    const entities = await this.entitiesRepository
      .createQueryBuilder('entity')
      .where('entity.tenant_id = :tenantId', { tenantId: connection.tenantId })
      .andWhere('entity.workspace_id = :workspaceId', {
        workspaceId: connection.workspaceId,
      })
      .andWhere('entity.connection_id = :connectionId', {
        connectionId: connection.id,
      })
      .andWhere('entity.entity_level = :level', {
        level: CAMPAIGN_ENTITY_LEVEL,
      })
      .andWhere('entity.external_id IN (:...externalIds)', { externalIds })
      .getMany();

    return new Map(entities.map((entity) => [entity.externalId, entity]));
  }

  private toCampaignRow(
    row: AggregateRow & { campaign_external_id: string },
    entity: SocialAdEntity | undefined,
  ): SocialAdCampaignRow {
    return {
      externalId: row.campaign_external_id,
      // Null rather than the id as a stand-in: a name is a claim about what the
      // provider called this campaign, and echoing the id would make an
      // unmirrored campaign look mirrored.
      name: entity?.name ?? null,
      status: entity?.status ?? null,
      effectiveStatus: entity?.effectiveStatus ?? null,
      objective: entity?.objective ?? null,
      archived: entity?.archivedAt != null,
      spend: formatAmountText(row.spend),
      impressions: toCount(row.impressions).toString(),
      clicks: toCount(row.clicks).toString(),
      linkClicks: toCount(row.link_clicks).toString(),
      leads: toCount(row.leads).toString(),
      messagingConversations:
        readMessagingConversations(row)?.toString() ?? null,
      conversions: formatAmountText(row.conversions),
      conversionValue: formatAmountText(row.conversion_value),
      videoViews: toCount(row.video_views).toString(),
      reach: readReach(row),
      hasPartialData: toCount(row.partial_days) > 0n,
      ...deriveSocialAdKpis(toKpiInputs(row)),
    };
  }

  /**
   * Ad-set names and statuses, looked up under the full identity.
   *
   * Same rationale as `findCampaignIdentities`: `social_ad_entities` is unique
   * on `(tenant, workspace, connection, level, external_id)`, and Meta's ad-set
   * ids are unique per Business rather than globally, so every one of the five
   * scope columns is bound here.
   */
  private async findAdSetIdentities(
    connection: SocialAdAccountConnectionEntity,
    externalIds: readonly string[],
  ): Promise<Map<string, SocialAdEntity>> {
    if (externalIds.length === 0) return new Map();

    const entities = await this.entitiesRepository
      .createQueryBuilder('entity')
      .where('entity.tenant_id = :tenantId', { tenantId: connection.tenantId })
      .andWhere('entity.workspace_id = :workspaceId', {
        workspaceId: connection.workspaceId,
      })
      .andWhere('entity.connection_id = :connectionId', {
        connectionId: connection.id,
      })
      .andWhere('entity.entity_level = :level', {
        level: ADSET_ENTITY_LEVEL,
      })
      .andWhere('entity.external_id IN (:...externalIds)', { externalIds })
      .getMany();

    return new Map(entities.map((entity) => [entity.externalId, entity]));
  }

  private toAdSetRow(
    row: AggregateRow & {
      entity_external_id: string;
      campaign_external_id: string | null;
    },
    entity: SocialAdEntity | undefined,
  ): SocialAdAdSetRow {
    return {
      externalId: row.entity_external_id,
      campaignExternalId:
        entity?.campaignExternalId ?? row.campaign_external_id,
      // Null rather than the id as a stand-in — see `toCampaignRow`.
      name: entity?.name ?? null,
      status: entity?.status ?? null,
      effectiveStatus: entity?.effectiveStatus ?? null,
      optimizationGoal: entity?.optimizationGoal ?? null,
      billingEvent: entity?.billingEvent ?? null,
      destinationType: entity?.destinationType ?? null,
      googleKind:
        typeof entity?.metadata?.googleKind === 'string'
          ? entity.metadata.googleKind
          : null,
      archived: entity?.archivedAt != null,
      spend: formatAmountText(row.spend),
      impressions: toCount(row.impressions).toString(),
      clicks: toCount(row.clicks).toString(),
      linkClicks: toCount(row.link_clicks).toString(),
      leads: toCount(row.leads).toString(),
      messagingConversations:
        readMessagingConversations(row)?.toString() ?? null,
      conversions: formatAmountText(row.conversions),
      conversionValue: formatAmountText(row.conversion_value),
      videoViews: toCount(row.video_views).toString(),
      reach: readReach(row),
      hasPartialData: toCount(row.partial_days) > 0n,
      ...deriveSocialAdKpis(toKpiInputs(row)),
    };
  }

  private async findAdIdentities(
    connection: SocialAdAccountConnectionEntity,
    externalIds: readonly string[],
  ): Promise<Map<string, SocialAdEntity>> {
    if (externalIds.length === 0) return new Map();

    const entities = await this.entitiesRepository
      .createQueryBuilder('entity')
      .where('entity.tenant_id = :tenantId', { tenantId: connection.tenantId })
      .andWhere('entity.workspace_id = :workspaceId', {
        workspaceId: connection.workspaceId,
      })
      .andWhere('entity.connection_id = :connectionId', {
        connectionId: connection.id,
      })
      .andWhere('entity.entity_level = :level', { level: AD_ENTITY_LEVEL })
      .andWhere('entity.external_id IN (:...externalIds)', { externalIds })
      .getMany();

    return new Map(entities.map((entity) => [entity.externalId, entity]));
  }

  private toAdRow(
    row: AggregateRow & {
      entity_external_id: string;
      campaign_external_id: string | null;
    },
    entity: SocialAdEntity | undefined,
  ): SocialAdAdRow {
    return {
      externalId: row.entity_external_id,
      campaignExternalId:
        entity?.campaignExternalId ?? row.campaign_external_id,
      // Only the mirror knows this: an ad-level fact does not carry its ad set.
      adSetExternalId: entity?.parentExternalId ?? null,
      // Null rather than the id as a stand-in — see `toCampaignRow`.
      name: entity?.name ?? null,
      status: entity?.status ?? null,
      effectiveStatus: entity?.effectiveStatus ?? null,
      // The id, never a URL. The picture is a separate, cached request.
      creativeId: entity?.creativeId ?? null,
      archived: entity?.archivedAt != null,
      spend: formatAmountText(row.spend),
      impressions: toCount(row.impressions).toString(),
      clicks: toCount(row.clicks).toString(),
      linkClicks: toCount(row.link_clicks).toString(),
      leads: toCount(row.leads).toString(),
      messagingConversations:
        readMessagingConversations(row)?.toString() ?? null,
      conversions: formatAmountText(row.conversions),
      conversionValue: formatAmountText(row.conversion_value),
      videoViews: toCount(row.video_views).toString(),
      reach: readReach(row),
      hasPartialData: toCount(row.partial_days) > 0n,
      ...deriveSocialAdKpis(toKpiInputs(row)),
    };
  }

  /**
   * One period's additive totals, summed in Postgres.
   *
   * `SUM` over `numeric` and `bigint` stays exact in the database and comes back
   * as text, so no value in this path is ever a JS number. Doing the arithmetic
   * here instead — loading rows and adding them in JS — would be both slower and
   * wrong, since a year of daily facts summed through doubles drifts in the
   * cents that a client is invoiced for.
   *
   * `COUNT(DISTINCT metric_date)` rather than `COUNT(*)`: a day is one fact at
   * account level today, but the unique key admits several rows per day across
   * `source` and `attribution_setting`, and "how many days do we hold?" must not
   * become "how many measurements do we hold?" the moment a second attribution
   * window is ingested.
   */
  /**
   * AR-11 — Meta results by each ad set's optimization goal (see
   * `meta-ad-results.ts`), over the ad-set facts of the period: the account
   * total under `ACCOUNT_RESULTS`, or one entry per day. AR-13: only the lead
   * kinds (`META_LEAD_RESULT_TYPES`) — these feed the "Resultados" and CPR
   * cards, which never add a ThruPlay to a conversation.
   *
   * Null for the other providers, whose results are their `conversions`.
   */
  private async aggregateResults(
    connection: Pick<SocialAdAccountConnectionEntity, 'id' | 'provider'>,
    period: SocialAdAnalyticsPeriod,
    {
      by = 'account',
      campaignExternalId,
    }: { by?: 'account' | 'day'; campaignExternalId?: string } = {},
  ): Promise<Map<string, ResultRow> | null> {
    if (connection.provider !== 'meta_ads') return null;
    const result = metaResultSql(
      'fact',
      'adset.optimization_goal',
      'campaign.objective',
      META_LEAD_RESULT_TYPES,
    );
    const key =
      by === 'day'
        ? `to_char(fact.metric_date, 'YYYY-MM-DD')`
        : `'${ACCOUNT_RESULTS}'`;
    const query = this.resultQuery(connection, period, ADSET_ENTITY_LEVEL)
      .select(key, 'key')
      .addSelect(`SUM(${result})`, 'results')
      .addSelect(
        `SUM(fact.spend) FILTER (WHERE (${result}) IS NOT NULL)`,
        'result_spend',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE (${result}) IS NOT NULL)`,
        'result_rows',
      );
    if (campaignExternalId)
      query.andWhere('fact.campaign_external_id = :campaignExternalId', {
        campaignExternalId,
      });
    if (by !== 'account') query.groupBy(key);

    const rows = await query.getRawMany<ResultRow & { key: string }>();
    return new Map(rows.map((row) => [row.key, row]));
  }

  /**
   * AR-12/AR-13 — the result of each row of a table: one entry per campaign
   * or per ad set, and at `level: 'ad'` per ad, read from the ad facts under
   * the goal of the ad's ad set in the mirror. Every kind, each under its own
   * name; a campaign whose ad sets report two kinds gets two entries, which
   * `toRowResults` turns into "mixed".
   */
  private async aggregateRowResults(
    connection: Pick<SocialAdAccountConnectionEntity, 'id' | 'provider'>,
    period: SocialAdAnalyticsPeriod,
    {
      by,
      level = ADSET_ENTITY_LEVEL,
    }: {
      by: 'campaign' | 'entity';
      level?: typeof ADSET_ENTITY_LEVEL | typeof AD_ENTITY_LEVEL;
    },
  ): Promise<Map<string, TypedResultRow[]> | null> {
    if (connection.provider !== 'meta_ads') return null;
    const result = metaResultSql(
      'fact',
      'adset.optimization_goal',
      'campaign.objective',
    );
    const type = metaResultTypeSql(
      'adset.optimization_goal',
      'campaign.objective',
    );
    const key =
      by === 'campaign'
        ? 'fact.campaign_external_id'
        : 'fact.entity_external_id';
    const rows = await this.resultQuery(connection, period, level)
      .select(key, 'key')
      .addSelect(type, 'result_type')
      .addSelect(`SUM(${result})`, 'results')
      .addSelect(
        `SUM(fact.spend) FILTER (WHERE (${result}) IS NOT NULL)`,
        'result_spend',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE (${result}) IS NOT NULL)`,
        'result_rows',
      )
      .andWhere(`(${type}) IS NOT NULL`)
      .andWhere(`${key} IS NOT NULL`)
      .groupBy(key)
      .addGroupBy(type)
      .getRawMany<TypedResultRow & { key: string }>();

    const byKey = new Map<string, TypedResultRow[]>();
    for (const row of rows)
      byKey.set(row.key, [...(byKey.get(row.key) ?? []), row]);
    return byKey;
  }

  /**
   * The facts `aggregateResults` and `aggregateRowResults` read, joined to
   * their ad set and campaign by `joinMetaResultHierarchy`.
   */
  private resultQuery(
    connection: Pick<SocialAdAccountConnectionEntity, 'id'>,
    period: SocialAdAnalyticsPeriod,
    level: typeof ADSET_ENTITY_LEVEL | typeof AD_ENTITY_LEVEL,
  ) {
    return joinMetaResultHierarchy(
      this.metricsRepository.createQueryBuilder('fact'),
      level,
    )
      .where('fact.connection_id = :connectionId', {
        connectionId: connection.id,
      })
      .andWhere('fact.entity_level = :level', { level })
      .andWhere('fact.source = :source', { source: OVERVIEW_SOURCE })
      .andWhere('fact.attribution_setting = :attribution', {
        attribution: ANALYTICS_ATTRIBUTION,
      })
      .andWhere('fact.metric_date BETWEEN :since AND :until', {
        since: period.since,
        until: period.until,
      });
  }

  private async aggregate(
    connectionId: string,
    period: SocialAdAnalyticsPeriod,
  ): Promise<AggregateRow> {
    const row = await this.metricsRepository
      .createQueryBuilder('fact')
      .select('SUM(fact.spend)', 'spend')
      .addSelect('SUM(fact.impressions)', 'impressions')
      .addSelect('SUM(fact.clicks)', 'clicks')
      .addSelect('SUM(fact.link_clicks)', 'link_clicks')
      .addSelect('SUM(fact.leads)', 'leads')
      .addSelect('SUM(fact.conversions)', 'conversions')
      .addSelect('SUM(fact.conversion_value)', 'conversion_value')
      .addSelect('SUM(fact.video_views)', 'video_views')
      .addSelect('SUM(fact.messaging_conversations)', 'messaging_conversations')
      .addSelect(
        'COUNT(fact.messaging_conversations)',
        'messaging_conversation_days',
      )
      .addSelect('SUM(fact.thruplays)', 'thruplays')
      .addSelect('COUNT(fact.thruplays)', 'thruplay_days')
      // The weighted average's two halves, summed separately so the division
      // happens once over the period rather than once per day. Restricted to
      // rows that have both an average and the views it was taken over —
      // a day with an average but no views contributes nothing to either.
      .addSelect(
        'SUM(fact.video_avg_watch_seconds * fact.video_views)',
        'watch_seconds_weighted',
      )
      .addSelect(
        'SUM(fact.video_views) FILTER (WHERE fact.video_avg_watch_seconds IS NOT NULL)',
        'watch_views',
      )
      // Summed only to be discarded unless every day reported it — see
      // `readReach`. Reach is not additive and this total is never returned as
      // one; it exists so the "all days reported" case can answer at all.
      .addSelect('SUM(fact.reach)', 'reach')
      .addSelect('COUNT(fact.reach)', 'reach_days')
      .addSelect('COUNT(DISTINCT fact.metric_date)', 'fact_days')
      .addSelect(
        'COUNT(DISTINCT fact.metric_date) FILTER (WHERE fact.is_partial)',
        'partial_days',
      )
      // MAX over a low-cardinality column: every row of one connection carries
      // the same currency, and MAX avoids a GROUP BY that would split the
      // aggregate if a legacy row disagreed.
      .addSelect('MAX(fact.currency)', 'currency')
      // AN-CRM: Google extras, guarded so a malformed JSON value is skipped
      // rather than failing the cast for the whole period.
      .addSelect(
        `SUM(CASE WHEN fact.actions->'extras'->>'interactions' ~ '^[0-9]{1,15}$' THEN (fact.actions->'extras'->>'interactions')::numeric END)`,
        'interactions',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE fact.actions->'extras'->>'interactions' ~ '^[0-9]{1,15}$')`,
        'interaction_days',
      )
      .addSelect(
        `SUM(CASE WHEN fact.actions->'extras'->>'allConversions' ~ '^[0-9]{1,12}(\\.[0-9]{1,6})?$' THEN (fact.actions->'extras'->>'allConversions')::numeric END)`,
        'all_conversions',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE fact.actions->'extras'->>'allConversions' ~ '^[0-9]{1,12}(\\.[0-9]{1,6})?$')`,
        'all_conversion_days',
      )
      .where('fact.connection_id = :connectionId', { connectionId })
      .andWhere('fact.entity_level = :level', { level: OVERVIEW_ENTITY_LEVEL })
      .andWhere('fact.source = :source', { source: OVERVIEW_SOURCE })
      .andWhere('fact.attribution_setting = :attribution', {
        attribution: ANALYTICS_ATTRIBUTION,
      })
      .andWhere('fact.metric_date BETWEEN :since AND :until', {
        since: period.since,
        until: period.until,
      })
      .getRawOne<AggregateRow>();

    // An aggregate over zero rows still returns one row, of NULLs. Every reader
    // below coerces NULL to zero, so an empty period is a period of zeros rather
    // than a crash — which is the correct answer for an account that had no
    // delivery.
    return row ?? ({} as AggregateRow);
  }

  /**
   * The newest day this connection has any fact for.
   *
   * Unbounded by the requested period on purpose: it answers "how current is the
   * read model?", and a period-bounded version could only ever return the
   * period's own end, which tells nobody anything.
   */
  private async findLastFactDate(connectionId: string): Promise<string | null> {
    const row = await this.metricsRepository
      .createQueryBuilder('fact')
      .select(`to_char(MAX(fact.metric_date), 'YYYY-MM-DD')`, 'last')
      .where('fact.connection_id = :connectionId', { connectionId })
      .andWhere('fact.entity_level = :level', { level: OVERVIEW_ENTITY_LEVEL })
      .andWhere('fact.source = :source', { source: OVERVIEW_SOURCE })
      .andWhere('fact.attribution_setting = :attribution', {
        attribution: ANALYTICS_ATTRIBUTION,
      })
      .getRawOne<{ last: string | null }>();

    return row?.last ?? null;
  }

  /**
   * The cached period reach of one range, or null.
   *
   * Null for three distinct reasons, and the response cannot tell them apart —
   * deliberately, because the consumer's behaviour is the same for all three:
   * measurement is gated off for this deployment, the connection has no ad
   * account bound, or nobody has measured this particular range yet. In every
   * case the honest UI is "alcance do período ainda não medido", never a sum of
   * the daily figures.
   *
   * Nothing is measured here. This service reaches no provider, so a range with
   * no row stays without one until the sync's prewarm pass or an explicit
   * measurement request fills it.
   */
  private async findPeriodReach(
    connection: { id: string; externalAccountId?: string | null } & {
      tenantId: string;
      workspaceId: string;
    },
    period: SocialAdAnalyticsPeriod,
  ): Promise<SocialAdPeriodReach | null> {
    if (!connection.externalAccountId) return null;

    return this.reachPeriods.find({
      // The stored scope, not the caller's claim — the row was found by the
      // claim, and binding the stored values is what keeps a lookup honest even
      // if the scope resolution above ever changed shape.
      tenantId: connection.tenantId,
      workspaceId: connection.workspaceId,
      connectionId: connection.id,
      externalAccountId: connection.externalAccountId,
      since: period.since,
      until: period.until,
    });
  }

  private toTotals(
    row: AggregateRow,
    periodReach: SocialAdPeriodReach | null,
  ): SocialAdAnalyticsTotals {
    const inputs = toKpiInputs(row);

    return {
      spend: formatAmountText(row.spend),
      impressions: toCount(row.impressions).toString(),
      clicks: toCount(row.clicks).toString(),
      linkClicks: toCount(row.link_clicks).toString(),
      // From `inputs` rather than re-read, so the number shown and the
      // denominator of `costPerConversation` can never disagree.
      messagingConversations: inputs.messagingConversations?.toString() ?? null,
      leads: toCount(row.leads).toString(),
      conversions: formatAmountText(row.conversions),
      conversionValue: formatAmountText(row.conversion_value),
      videoViews: toCount(row.video_views).toString(),
      // Null, not '0', when no day in the period carried the field — the same
      // distinction the nullable column exists for. A period that predates the
      // field being requested has no ThruPlay figure, and saying "0" would
      // report a collection gap as a performance result.
      thruplays:
        toCount(row.thruplay_days) > 0n
          ? toCount(row.thruplays).toString()
          : null,
      videoAvgWatchSeconds: readWeightedAverage(row),
      reach: readReach(row),
      reachGranularity: 'daily',
      // From the measurement cache, never from `row`. There is no expression
      // over the daily aggregate that could produce this: `SUM` double-counts
      // people across days and `MAX` reports one day's reach as the period's.
      // A range with no measurement is null, and null is the expected value.
      periodReach: periodReach?.reach ?? null,
      // Paired with the number above rather than with the row's existence: a
      // measurement that came back without a reach has nothing for this to
      // qualify, and a timestamp beside a null figure would read as "measured as
      // zero" — the one thing the nullable reach column exists to avoid saying.
      periodReachMeasuredAt:
        periodReach?.reach === null || periodReach === null
          ? null
          : periodReach.measuredAt.toISOString(),
      ...deriveSocialAdKpis(inputs),
      // AN-CRM (§6.1): Google extras, null where no day carried them.
      interactions:
        toCount(row.interaction_days) > 0n
          ? toCount(row.interactions).toString()
          : null,
      allConversions:
        toCount(row.all_conversion_days) > 0n
          ? formatAmountText(row.all_conversions)
          : null,
      ...deriveSocialAdRateKpis({
        ...inputs,
        interactions:
          toCount(row.interaction_days) > 0n ? toCount(row.interactions) : null,
      }),
      // Derived here rather than inside `deriveSocialAdKpis` because their
      // denominator is the measured period reach, which is not one of its summed
      // inputs and must not become one. Null wherever that measurement is
      // missing — the same rule `periodReach` itself follows above.
      ...derivePeriodReachKpis({
        spend: inputs.spend,
        impressions: inputs.impressions,
        // A digit string on the cache row; parsed rather than coerced, so a
        // malformed value reads as "not measured" instead of as zero people.
        periodReach: parseCount(periodReach?.reach ?? null),
      }),
    };
  }

  private toChange(
    current: AggregateRow,
    previous: AggregateRow,
  ): SocialAdAnalyticsChange {
    const now = toKpiInputs(current);
    const before = toKpiInputs(previous);

    return {
      spend: deriveChange(now.spend, before.spend),
      // Counts are scaled up to the shared 1e6 basis so that `absolute` and
      // `percent` carry the same six decimals as every other value in the
      // response, rather than a count changing format depending on the field.
      impressions: deriveChange(
        scaleCount(now.impressions),
        scaleCount(before.impressions),
      ),
      clicks: deriveChange(scaleCount(now.clicks), scaleCount(before.clicks)),
      linkClicks: deriveChange(
        scaleCount(now.linkClicks),
        scaleCount(before.linkClicks),
      ),
      leads: deriveChange(scaleCount(now.leads), scaleCount(before.leads)),
      conversions: deriveChange(now.conversions, before.conversions),
      conversionValue: deriveChange(
        now.conversionValue,
        before.conversionValue,
      ),
      videoViews: deriveChange(
        scaleCount(now.videoViews),
        scaleCount(before.videoViews),
      ),
    };
  }

  /**
   * Scope resolution and existence check are the same query, exactly as
   * `SocialAdConnectionService.findInScope` does it.
   *
   * A connection in another tenant, another workspace or another managed client
   * is "not found" — the same answer as an id that never existed. Answering
   * "forbidden" would confirm the id is real and make the endpoint an
   * enumeration oracle for which clients run ads.
   *
   * Notably absent: any filter on `connection_status`. A disconnected account's
   * history is still readable, because it is still true.
   */
  private async findInScope(
    input: SocialAdAnalyticsScope & { connectionId: string },
    select: (keyof SocialAdAccountConnectionEntity)[] = [
      'id',
      'timezone',
      'currency',
    ],
  ) {
    const connection = await this.connectionsRepository.findOne({
      where: {
        id: input.connectionId,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        // `IsNull()` rather than `null`: agency scope must match rows where the
        // column is NULL, and TypeORM reads a literal null as "no filter" —
        // which would silently widen the lookup to every client.
        agencyClientId: input.agencyClientId ?? IsNull(),
        companyContextId: input.companyContextId ?? IsNull(),
      },
      // `tenant_id` and `workspace_id` always travel: the campaign identity
      // lookup binds them, and it must bind the *stored* values rather than what
      // the caller claimed, even though the row was found by them.
      select: [...select, 'tenantId', 'workspaceId'],
    });

    if (!connection) {
      throw new NotFoundException('Connection not found.');
    }

    return connection;
  }
}

/**
 * The only expressions a caller's `sort` can become.
 *
 * A closed map, keyed by the union — so an unknown value cannot index it, and
 * nothing the caller sends is ever concatenated into SQL. The values are
 * expressions rather than column names because four of them are derived: sorting
 * by `cpc` has to divide the summed spend by the summed clicks in the database,
 * or the order would disagree with the `cpc` the response reports.
 *
 * `NULLIF(…, 0)` on every denominator makes a zero-denominator campaign sort as
 * NULL, which the query pins to the end with `NULLS LAST`. Without it Postgres
 * raises a division-by-zero and the whole request fails because one campaign had
 * no clicks.
 */
const CAMPAIGN_SORT_SQL: Record<SocialAdCampaignSort, string> = {
  spend: 'SUM(fact.spend)',
  impressions: 'SUM(fact.impressions)',
  clicks: 'SUM(fact.clicks)',
  leads: 'SUM(fact.leads)',
  conversions: 'SUM(fact.conversions)',
  ctr: 'SUM(fact.clicks)::numeric / NULLIF(SUM(fact.impressions), 0)',
  cpc: 'SUM(fact.spend) / NULLIF(SUM(fact.clicks), 0)',
  cpl: 'SUM(fact.spend) / NULLIF(SUM(fact.leads), 0)',
  roas: 'SUM(fact.conversion_value) / NULLIF(SUM(fact.spend), 0)',
  // The campaign name lives in another table, so it cannot be ordered here.
  // Grouping by the id and sorting by it keeps the query honest; the controller
  // documents that `name` orders by campaign identity, which is stable even
  // when the hierarchy has not been mirrored.
  name: 'fact.campaign_external_id',
};

/** Same closed-lookup discipline as `CAMPAIGN_SORT_SQL`, grouped by ad set. */
const ADSET_SORT_SQL: Record<SocialAdAdSetSort, string> = {
  spend: 'SUM(fact.spend)',
  impressions: 'SUM(fact.impressions)',
  clicks: 'SUM(fact.clicks)',
  leads: 'SUM(fact.leads)',
  conversions: 'SUM(fact.conversions)',
  ctr: 'SUM(fact.clicks)::numeric / NULLIF(SUM(fact.impressions), 0)',
  cpc: 'SUM(fact.spend) / NULLIF(SUM(fact.clicks), 0)',
  cpl: 'SUM(fact.spend) / NULLIF(SUM(fact.leads), 0)',
  roas: 'SUM(fact.conversion_value) / NULLIF(SUM(fact.spend), 0)',
  name: 'fact.entity_external_id',
};

/**
 * The same closed lookup at ad level.
 *
 * Spelled out rather than aliased to `ADSET_SORT_SQL`, even though the two are
 * currently identical. They are two different levels' orderings that happen to
 * agree today; sharing one object would make a change intended for one silently
 * reorder the other, and this is the map whose values reach an ORDER BY.
 *
 * `name` sorts by the external id, like every other level here, because the
 * name lives in the hierarchy mirror and is merged in after the aggregation.
 * Ordering by the displayed name would mean joining the mirror into the
 * grouped query — which is the join this whole two-step shape exists to avoid.
 */
const AD_SORT_SQL: Record<SocialAdAdSort, string> = {
  spend: 'SUM(fact.spend)',
  impressions: 'SUM(fact.impressions)',
  clicks: 'SUM(fact.clicks)',
  leads: 'SUM(fact.leads)',
  conversions: 'SUM(fact.conversions)',
  ctr: 'SUM(fact.clicks)::numeric / NULLIF(SUM(fact.impressions), 0)',
  cpc: 'SUM(fact.spend) / NULLIF(SUM(fact.clicks), 0)',
  cpl: 'SUM(fact.spend) / NULLIF(SUM(fact.leads), 0)',
  roas: 'SUM(fact.conversion_value) / NULLIF(SUM(fact.spend), 0)',
  name: 'fact.entity_external_id',
};

/** Decimal places of the `numeric(18,6)` fact columns. */
const SCALE_FACTOR = 1_000_000n;

/** A day with no stored fact: nulls throughout, never zeros. */
function emptySeriesPoint(date: string): SocialAdSeriesPoint {
  return {
    date,
    hasData: false,
    spend: null,
    impressions: null,
    clicks: null,
    linkClicks: null,
    leads: null,
    conversions: null,
    conversionValue: null,
    videoViews: null,
    messagingConversations: null,
    thruplays: null,
    videoAvgWatchSeconds: null,
    reach: null,
    isPartial: false,
    ctr: null,
    cpc: null,
    cpm: null,
    cpl: null,
    cpa: null,
    roas: null,
    costPerConversation: null,
    results: null,
    costPerResult: null,
  };
}

function toSeriesPoint(
  date: string,
  row: AggregateRow & { is_partial: boolean },
): SocialAdSeriesPoint {
  return {
    date,
    hasData: true,
    spend: formatAmountText(row.spend),
    impressions: toCount(row.impressions).toString(),
    clicks: toCount(row.clicks).toString(),
    linkClicks: toCount(row.link_clicks).toString(),
    leads: toCount(row.leads).toString(),
    conversions: formatAmountText(row.conversions),
    conversionValue: formatAmountText(row.conversion_value),
    videoViews: toCount(row.video_views).toString(),
    messagingConversations: readMessagingConversations(row)?.toString() ?? null,
    // Null rather than '0' on a day that predates the field being requested,
    // the same rule the period total follows.
    thruplays:
      toCount(row.thruplay_days) > 0n
        ? toCount(row.thruplays).toString()
        : null,
    videoAvgWatchSeconds: readWeightedAverage(row),
    // The grain here is one day, which is the grain Meta de-duplicated reach
    // at — so `readReach` returns it rather than refusing.
    reach: readReach(row),
    isPartial: row.is_partial === true,
    ...deriveSocialAdKpis(toKpiInputs(row)),
  };
}

/** A timestamp column, whatever shape the driver returned it in. */
function readInstant(value: Date | string | null): string | null {
  if (value === null || value === undefined) return null;

  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

/**
 * Average seconds watched over the period, weighted by views.
 *
 * The stored column is a per-day mean, and means do not average. Recovering
 * total seconds (mean × that day's views) and dividing by the views those means
 * covered gives the period's real average; averaging the averages would weight
 * a day with three views the same as a day with thirty thousand.
 *
 * Null when nothing reported it, matching every other "not measured" in this
 * module. Four decimal places, the column's own scale.
 */
function readWeightedAverage(row: AggregateRow): string | null {
  const views = toCount(row.watch_views);

  if (views === 0n) return null;

  // `toAmount` already returns a SCALE-scaled bigint, so dividing it by a plain
  // count leaves the result scaled. `formatAmountText` is not the formatter for
  // that — it takes raw text and scales it itself, which would scale a second
  // time — so the scaled value is rendered directly, the same way
  // `formatAmountText` renders its own.
  const scaled = toAmount(row.watch_seconds_weighted) / views;
  const whole = scaled / SCALE_FACTOR;
  const fraction = (scaled % SCALE_FACTOR).toString().padStart(6, '0');

  return `${whole}.${fraction}`;
}

/** The key of the account-wide entry `aggregateResults` returns. */
const ACCOUNT_RESULTS = 'account';

/** One `aggregateResults` entry, all columns as text. */
type ResultRow = {
  results: string | null;
  result_spend: string | null;
  result_rows: string | null;
};

/**
 * AR-11 — `results` and `costPerResult` of a totals row or a campaign row.
 *
 * Without a Meta map (other providers) they are the row's own conversions and
 * CPA. With one, an entry whose ad sets have no mapped goal — or no entry at
 * all, a period without ad-set facts — is null ("—"), never a zero. The cost
 * divides only the spend of the ad sets that have a result.
 */
function toResults(
  row: AggregateRow,
  results: Map<string, ResultRow> | null,
  key: string,
): { results: string | null; costPerResult: string | null } {
  if (!results) {
    return {
      results: formatAmountText(row.conversions),
      costPerResult: formatDerived(
        divideScaled(toAmount(row.spend), toAmount(row.conversions)),
      ),
    };
  }
  const entry = results.get(key);
  if (!entry || toCount(entry.result_rows) === 0n) {
    return { results: null, costPerResult: null };
  }
  return {
    results: formatAmountText(entry.results),
    costPerResult: formatDerived(
      divideScaled(toAmount(entry.result_spend), toAmount(entry.results)),
    ),
  };
}

/** One `aggregateRowResults` entry: a row's results of one kind. */
type TypedResultRow = ResultRow & { result_type: ResultType };

/**
 * AR-13 — `results`, `costPerResult` and `resultType` of a table row.
 *
 * Without a Meta map they are the row's conversions and CPA, with no kind.
 * With one, the row's single kind gives its sum and cost; a campaign whose ad
 * sets report two kinds is `mixed`, with no number, as in Ads Manager; and a
 * row with no kind has no result.
 */
function toRowResults(
  row: AggregateRow,
  results: Map<string, TypedResultRow[]> | null,
  key: string,
): {
  results: string | null;
  costPerResult: string | null;
  resultType: ResultType | null;
} {
  if (!results) return { ...toResults(row, null, key), resultType: null };
  const entries = (results.get(key) ?? []).filter(
    (entry) => toCount(entry.result_rows) > 0n,
  );
  if (entries.length > 1)
    return { results: null, costPerResult: null, resultType: 'mixed' };
  const [entry] = entries;
  if (!entry) return { results: null, costPerResult: null, resultType: null };
  return {
    results: formatAmountText(entry.results),
    costPerResult: formatDerived(
      divideScaled(toAmount(entry.result_spend), toAmount(entry.results)),
    ),
    resultType: entry.result_type,
  };
}

/**
 * AR-12 — the `conversions` sort ("Resultados" in a table card) on a Meta
 * account, ordered by the results the rows show rather than by the raw
 * `conversions` the SQL ranked. In memory: the result of a row needs the
 * hierarchy join the ranking query avoids, and every row is returned anyway.
 * Rows without a result go last either way; ties keep the external-id order.
 * A null direction leaves the SQL order untouched.
 */
function sortByResults<
  T extends { externalId: string; results: string | null },
>(items: T[], direction: SocialAdSortDirection | null): T[] {
  if (!direction) return items;
  const sign = direction === 'asc' ? 1 : -1;
  return [...items].sort((a, b) => {
    if (a.results === null || b.results === null) {
      if (a.results !== b.results) return a.results === null ? 1 : -1;
    } else {
      const delta = toAmount(a.results) - toAmount(b.results);
      if (delta !== 0n) return delta > 0n ? sign : -sign;
    }
    return a.externalId.localeCompare(b.externalId);
  });
}

function toKpiInputs(row: AggregateRow): SocialAdKpiInputs {
  return {
    spend: toAmount(row.spend),
    impressions: toCount(row.impressions),
    clicks: toCount(row.clicks),
    linkClicks: toCount(row.link_clicks),
    leads: toCount(row.leads),
    conversions: toAmount(row.conversions),
    conversionValue: toAmount(row.conversion_value),
    videoViews: toCount(row.video_views),
    messagingConversations: readMessagingConversations(row),
  };
}

/**
 * Conversations for the period, or null when no day carried a value.
 *
 * The day count is what separates the two nulls `SUM` cannot: all-NULL and a
 * genuine zero both arrive here as something falsy, and only the first means
 * "not measured". Same shape as `readVideo` uses for ThruPlays, and kept as a
 * function so the overview, the series and the KPI inputs cannot drift into
 * three slightly different readings of the same pair of columns.
 */
function readMessagingConversations(row: AggregateRow): bigint | null {
  return toCount(row.messaging_conversation_days) > 0n
    ? toCount(row.messaging_conversations)
    : null;
}

/**
 * The stored `actions` payload as the breakdown the catalog reads.
 *
 * Defensive about shape in a way the rest of this file is not, and the reason
 * is where the value comes from: `jsonb` arrives as whatever was written, and
 * rows exist from before `messaging_conversations` was promoted — a future
 * revision of the payload must degrade to "no conversions found" rather than
 * throw inside a dashboard load.
 *
 * `mappingVersion` is deliberately ignored. It stamps how `leads`,
 * `conversions`, `conversion_value` and `video_views` were derived; nothing
 * here feeds those columns, and the raw `counts` map means the same thing under
 * every version — that is what makes reading it version-independent, and why
 * this whole feature needs no bump.
 */
function readStoredActions(value: unknown): MetaActionBreakdown {
  const empty: MetaActionBreakdown = { counts: {}, values: {} };

  if (!value || typeof value !== 'object') return empty;

  const payload = value as Record<string, unknown>;

  return {
    counts: readStringMap(payload.counts),
    values: readStringMap(payload.values),
  };
}

/**
 * Adds one day's action counts into the running per-type totals.
 *
 * The collapse runs **per day**, before the addition, for the same reason the
 * conversion aliases do: a period where Meta reported `page_engagement` on some
 * days and `post_engagement` on others would, if collapsed once at the end,
 * take the larger of two partial sums and lose the days the other name covered.
 * A day is the grain Meta de-duplicated at, so it is the grain the rule runs at.
 *
 * Types no group claims accumulate under their own name — this catalog is not
 * a filter, and a type it has never heard of still belongs in the ranking.
 */
function accumulateActionTypes(
  breakdown: MetaActionBreakdown,
  totals: Map<string, bigint>,
): void {
  const add = (type: string, amount: bigint) => {
    totals.set(type, (totals.get(type) ?? 0n) + amount);
  };

  for (const group of META_ACTION_TYPE_GROUPS) {
    const collapsed = readActionGroup(breakdown, group);

    if (collapsed !== null) add(group.canonical, BigInt(collapsed));
  }

  for (const [type, stored] of Object.entries(breakdown.counts)) {
    // Already counted under its group's canonical name above. Adding it here
    // too is precisely the double count the grouping exists to prevent.
    if (isGroupedActionType(type)) continue;

    const parsed = parseCountText(stored.split('.')[0]);

    if (parsed !== null) add(type, BigInt(parsed));
  }
}

/**
 * The per-type totals as a ranked list, largest first.
 *
 * Ranked here rather than in SQL because the collapse cannot be expressed as a
 * `GROUP BY`: the winning member of a group is chosen per day and then summed,
 * which is two aggregations in sequence over a JSONB payload. The list is one
 * small row per type — twenty-five on the measured account — so ordering it in
 * the process costs nothing worth a query.
 *
 * Ties break on the type name so the order is stable between requests; a table
 * whose rows swap places on refresh reads as a data change.
 */
function rankActionTypes(
  totals: Map<string, bigint>,
  spend: bigint,
): SocialAdActionTypeTotal[] {
  return [...totals.entries()]
    .sort(([leftType, left], [rightType, right]) => {
      if (left !== right) return left > right ? -1 : 1;

      return leftType.localeCompare(rightType);
    })
    .map(([type, count]) => {
      const group = findActionTypeGroup(type);
      const label = findActionTypeLabel(type);

      return {
        type,
        // The raw name when nothing catalogues it, so the row is looked up
        // rather than blank. `known` is what lets the UI mark the difference.
        label: label ?? type,
        count: count.toString(),
        /**
         * Spend divided by this event's count — the same arithmetic the
         * catalogued conversions above already use, over the same rows.
         *
         * **Every row gets one, whatever the campaign's objective was.** That
         * is the point rather than an oversight: the money bought all of it
         * together. An ad optimised for messages also produced link clicks and
         * three-second views, and "what did each of those cost me" is a
         * question the operator gets to ask about any of them. There is no
         * apportioning here and none is possible — the whole spend is the
         * numerator for every row, so the columns do not add up to the budget
         * and are not meant to. Each row answers its own question in
         * isolation: how much was spent in the period per event of this type.
         *
         * Null when nothing was spent, like every other derived figure here:
         * a zero denominator is not a cost of zero.
         */
        costPer: formatDerived(divideScaled(spend, count * 1_000_000n)),
        absorbed: group?.aliases ?? [],
        promoted: group?.promoted ?? false,
        known: label !== null,
      };
    });
}

function readStringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};

  const map: Record<string, string> = {};

  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') map[key] = entry;
  }

  return map;
}

/**
 * Reach, or null — never a sum.
 *
 * Two conditions, and both are about honesty rather than caution. A period where
 * some days reported reach and others did not has no period figure at all: the
 * partial sum would silently describe a subset of the days while being labelled
 * with the whole range. And even when every day reported it, the total is still
 * de-duplicated *per day* — this returns it only for a single-day period, where
 * the daily grain and the period grain are the same thing.
 *
 * Anything wider is `null` plus `reachGranularity`, which is the contract's way
 * of saying the honest answer requires a measurement this system does not have.
 */
function readReach(row: AggregateRow): string | null {
  const days = toCount(row.fact_days);
  const reachDays = toCount(row.reach_days);

  if (days === 0n || days !== 1n) return null;
  if (reachDays !== days) return null;

  const reach = row.reach;

  return reach === null || reach === undefined
    ? null
    : toCount(reach).toString();
}

/** A `SUM(bigint)` result as an exact integer, with NULL meaning zero. */
/**
 * A digit string as a count, keeping "absent" distinct from "zero".
 *
 * `toCount` answers `0n` for a missing value, which is right for a `SUM` over
 * days that had no delivery. It is wrong for period reach: zero people reached
 * and reach never measured are different claims, and only the second one may
 * suppress a KPI rather than report it as zero.
 */
function parseCount(value: string | null | undefined): bigint | null {
  if (value === null || value === undefined) return null;

  const text = String(value).split('.')[0];

  return text.length && /^-?\d+$/.test(text) ? BigInt(text) : null;
}

function toCount(value: string | null | undefined): bigint {
  if (value === null || value === undefined) return 0n;

  // Postgres returns SUM(bigint) as numeric, which can arrive with a trailing
  // `.000` that BigInt() refuses. The fractional part of a sum of integers is
  // always zero, so dropping it loses nothing.
  const text = String(value).split('.')[0];

  return text.length && /^-?\d+$/.test(text) ? BigInt(text) : 0n;
}

/** A `SUM(numeric)` result scaled to 1e6, with NULL meaning zero. */
function toAmount(value: string | null | undefined): bigint {
  if (value === null || value === undefined) return 0n;

  return parseScaledAmount(String(value)) ?? 0n;
}

function scaleCount(count: bigint): bigint {
  return count * SCALE_FACTOR;
}

/** A summed amount as the six-decimal string the API returns. */
function formatAmountText(value: string | null | undefined): string {
  const whole = toAmount(value) / SCALE_FACTOR;
  const fraction = (toAmount(value) % SCALE_FACTOR).toString().padStart(6, '0');

  return `${whole}.${fraction}`;
}

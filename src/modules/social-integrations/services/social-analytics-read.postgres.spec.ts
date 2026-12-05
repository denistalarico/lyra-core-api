import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';

import type { QueryRunner } from 'typeorm';
import { AgencyDataSource } from '../../../database/agency-typeorm.datasource';
import { describePostgresIntegration } from '../../../testing/postgres-integration';
import { SocialAdAccountConnectionEntity } from '../entities/social-ad-account-connection.entity';
import { SocialAdEntity } from '../entities/social-ad-entity.entity';
import { SocialAdMetricDailyEntity } from '../entities/social-ad-metric-daily.entity';
import { SocialAdReachPeriodEntity } from '../entities/social-ad-reach-period.entity';
import { SocialAdSyncRunEntity } from '../entities/social-ad-sync-run.entity';
import { SocialBoostRequestEntity } from '../../social-campaigns/entities/social-boost-request.entity';
import { shiftDay } from '../sync/insights-window';
import { INSIGHTS_ENTITY_LEVELS } from '../sync/social-ad-sync-run.contract';
import type {
  SocialAdCampaignSort,
  SocialAdSortDirection,
} from '../views/social-ad-analytics-campaigns.view';
import type { SocialAdAdSetSort } from '../views/social-ad-analytics-ad-sets.view';
import { SocialAdReachPeriodReadService } from './social-ad-reach-period.read.service';
import { SocialAdSyncConfigService } from './social-ad-sync-config.service';
import { SocialAnalyticsReadService } from './social-analytics-read.service';

/**
 * The analytics aggregation, against a real PostgreSQL.
 *
 * Everything this endpoint returns is the result of a `SUM … GROUP BY`-free
 * aggregate with three filters on it, and none of that is observable through a
 * mocked query builder: a stub for `getRawOne` asserts the fixture the test
 * itself wrote, not that the SQL sums the right rows. The failures worth
 * catching here are all database-shaped — summing two entity levels and doubling
 * every total, `SUM(bigint)` coming back as a numeric string that `BigInt()`
 * refuses, `BETWEEN` excluding its own endpoints, a scope filter that a literal
 * `null` silently turns off.
 *
 * Gated behind the same guard as every other PostgreSQL spec, inside one
 * transaction that is rolled back.
 */
const run = describePostgresIntegration();

run('Social analytics read against PostgreSQL', () => {
  let queryRunner: QueryRunner;
  let service: SocialAnalyticsReadService;

  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const connectionId = randomUUID();
  const otherTenantConnectionId = randomUUID();
  const clientConnectionId = randomUUID();
  const agencyClientId = randomUUID();

  /**
   * Connections used only by the chain assertions.
   *
   * Separate rows rather than reusing the main one: the whole point of those
   * tests is what the run log contains, and sharing a connection would make each
   * one depend on the runs the previous test inserted.
   */
  const chainNotStartedId = randomUUID();
  const chainInProgressId = randomUUID();
  const chainStalledId = randomUUID();
  const chainCompleteId = randomUUID();
  const disconnectedId = randomUUID();
  const twinConnectionId = randomUUID();

  const scope = { tenantId, workspaceId, agencyClientId: null };

  /**
   * One account-level fact. Values are deliberately un-round so that a double
   * count or a dropped row changes the total visibly.
   */
  function insertFact(input: {
    connectionId?: string;
    tenantId?: string;
    metricDate: string;
    entityLevel?: string;
    spend?: string;
    impressions?: string;
    clicks?: string;
    linkClicks?: string;
    leads?: string;
    conversions?: string;
    conversionValue?: string;
    videoViews?: string;
    /**
     * NULL by default, which is what every day before 2026-09-23 holds: both
     * columns arrived with migration 1795700000000, no default and no backfill
     * possible. Defaulting them to a number here would make the "never
     * collected" case — the one the nullable column exists for — untestable.
     */
    thruplays?: string | null;
    videoAvgWatchSeconds?: string | null;
    /**
     * NULL by default too, but for a different reason from the pair above:
     * this column WAS backfilled, so in production a null means a day whose
     * ads started no conversations. Left null here so the "no day reported
     * any" path stays reachable from a fixture.
     */
    messagingConversations?: string | null;
    /**
     * The raw action payload, for the catalogued conversions read out of it.
     *
     * Defaults to an empty pair rather than to a realistic payload: the
     * aggregation skips rows whose `counts` is `{}`, so every fixture that does
     * not opt in stays invisible to it — which keeps the conversion tests from
     * picking up the dozens of facts the rest of this file inserts.
     */
    actions?: {
      counts?: Record<string, string>;
      values?: Record<string, string>;
    };
    reach?: string | null;
    isPartial?: boolean;
    currency?: string;
  }) {
    const reach = input.reach === undefined ? '300' : input.reach;
    const actions = JSON.stringify({
      mappingVersion: 1,
      counts: input.actions?.counts ?? {},
      values: input.actions?.values ?? {},
    });

    return queryRunner.query(`
      INSERT INTO "social_ad_metrics_daily"
        ("tenant_id", "workspace_id", "connection_id", "provider", "source",
         "entity_level", "entity_external_id", "metric_date", "account_timezone",
         "currency", "attribution_setting", "spend", "impressions", "reach",
         "clicks", "link_clicks", "leads", "conversions", "conversion_value",
         "video_views", "thruplays", "video_avg_watch_seconds",
         "messaging_conversations", "actions", "is_partial")
      VALUES (
        '${input.tenantId ?? tenantId}', '${workspaceId}',
        '${input.connectionId ?? connectionId}', 'meta_ads', 'paid',
        '${input.entityLevel ?? 'account'}', 'act_probe_${input.entityLevel ?? 'account'}',
        '${input.metricDate}', 'America/Sao_Paulo',
        '${input.currency ?? 'BRL'}', 'account_default',
        ${input.spend ?? '10.500000'}, ${input.impressions ?? '1000'},
        ${reach === null ? 'NULL' : reach},
        ${input.clicks ?? '20'}, ${input.linkClicks ?? '15'},
        ${input.leads ?? '2'}, ${input.conversions ?? '1.000000'},
        ${input.conversionValue ?? '50.000000'}, ${input.videoViews ?? '100'},
        ${input.thruplays ?? 'NULL'},
        ${input.videoAvgWatchSeconds ?? 'NULL'},
        ${input.messagingConversations ?? 'NULL'},
        '${actions}'::jsonb,
        ${input.isPartial ?? false}
      )
    `);
  }

  /** One campaign-level fact, which is what the campaigns endpoint reads. */
  function insertCampaignFact(input: {
    connectionId?: string;
    campaignExternalId: string;
    metricDate: string;
    spend?: string;
    clicks?: string;
    leads?: string;
    isPartial?: boolean;
    attributionSetting?: string;
  }) {
    return queryRunner.query(`
      INSERT INTO "social_ad_metrics_daily"
        ("tenant_id", "workspace_id", "connection_id", "provider", "source",
         "entity_level", "entity_external_id", "campaign_external_id",
         "metric_date", "account_timezone", "currency", "attribution_setting",
         "spend", "impressions", "reach", "clicks", "link_clicks", "leads",
         "conversions", "conversion_value", "video_views", "is_partial")
      VALUES (
        '${tenantId}', '${workspaceId}',
        '${input.connectionId ?? connectionId}', 'meta_ads', 'paid',
        'campaign', '${input.campaignExternalId}', '${input.campaignExternalId}',
        '${input.metricDate}', 'America/Sao_Paulo', 'BRL',
        '${input.attributionSetting ?? 'account_default'}',
        ${input.spend ?? '10.000000'}, 1000, 300,
        ${input.clicks ?? '20'}, 15, ${input.leads ?? '2'},
        1.000000, 50.000000, 100, ${input.isPartial ?? false}
      )
    `);
  }

  /**
   * One ad-set fact, keyed by the ad set and parented to its campaign.
   *
   * Separate from `insertCampaignFact` because the two differ in exactly the
   * way that matters: here `entity_external_id` and `campaign_external_id` are
   * *different* objects, which is what lets a level-blind query mistake an ad
   * set's money for more of its campaign's.
   */
  function insertAdsetFact(input: {
    connectionId?: string;
    adsetExternalId: string;
    campaignExternalId: string;
    metricDate: string;
    spend?: string;
    clicks?: string;
    leads?: string;
    isPartial?: boolean;
  }) {
    return queryRunner.query(`
      INSERT INTO "social_ad_metrics_daily"
        ("tenant_id", "workspace_id", "connection_id", "provider", "source",
         "entity_level", "entity_external_id", "campaign_external_id",
         "metric_date", "account_timezone", "currency", "attribution_setting",
         "spend", "impressions", "reach", "clicks", "link_clicks", "leads",
         "conversions", "conversion_value", "video_views", "is_partial")
      VALUES (
        '${tenantId}', '${workspaceId}',
        '${input.connectionId ?? connectionId}', 'meta_ads', 'paid',
        'adset', '${input.adsetExternalId}', '${input.campaignExternalId}',
        '${input.metricDate}', 'America/Sao_Paulo', 'BRL', 'account_default',
        ${input.spend ?? '10.000000'}, 1000, 300,
        ${input.clicks ?? '20'}, 15, ${input.leads ?? '2'},
        1.000000, 50.000000, 100, ${input.isPartial ?? false}
      )
    `);
  }

  /** A mirrored campaign, under the full five-part identity. */
  function insertCampaignEntity(input: {
    connectionId?: string;
    externalId: string;
    name: string;
    status?: string;
    effectiveStatus?: string;
    objective?: string;
    archived?: boolean;
  }) {
    return queryRunner.query(`
      INSERT INTO "social_ad_entities"
        ("tenant_id", "workspace_id", "connection_id", "provider",
         "entity_level", "external_id", "name", "status", "effective_status",
         "objective", "archived_at")
      VALUES (
        '${tenantId}', '${workspaceId}',
        '${input.connectionId ?? connectionId}', 'meta_ads',
        'campaign', '${input.externalId}', '${input.name}',
        '${input.status ?? 'ACTIVE'}', '${input.effectiveStatus ?? 'ACTIVE'}',
        '${input.objective ?? 'OUTCOME_LEADS'}',
        ${input.archived ? 'now()' : 'NULL'}
      )
    `);
  }

  /** A mirrored ad set, under the full five-part identity. */
  function insertAdsetEntity(input: {
    connectionId?: string;
    externalId: string;
    campaignExternalId: string;
    name: string;
    status?: string;
    effectiveStatus?: string;
    optimizationGoal?: string;
    billingEvent?: string;
    destinationType?: string;
    archived?: boolean;
  }) {
    return queryRunner.query(`
      INSERT INTO "social_ad_entities"
        ("tenant_id", "workspace_id", "connection_id", "provider",
         "entity_level", "external_id", "campaign_external_id", "name",
         "status", "effective_status", "optimization_goal", "billing_event",
         "destination_type", "archived_at")
      VALUES (
        '${tenantId}', '${workspaceId}',
        '${input.connectionId ?? connectionId}', 'meta_ads',
        'adset', '${input.externalId}', '${input.campaignExternalId}',
        '${input.name}',
        '${input.status ?? 'ACTIVE'}', '${input.effectiveStatus ?? 'ACTIVE'}',
        '${input.optimizationGoal ?? 'LEAD_GENERATION'}',
        '${input.billingEvent ?? 'IMPRESSIONS'}',
        '${input.destinationType ?? 'website'}',
        ${input.archived ? 'now()' : 'NULL'}
      )
    `);
  }

  /** A settled sync run, for the freshness and backfill chain assertions. */
  /** A bare connection in the caller's scope, for a chain-shape fixture. */
  let connectionSeq = 0;

  function insertConnection(id: string) {
    connectionSeq += 1;

    return queryRunner.query(`
      INSERT INTO "social_ad_account_connections"
        ("id", "tenant_id", "workspace_id", "provider", "external_account_id",
         "timezone", "currency")
      VALUES
        ('${id}', '${tenantId}', '${workspaceId}', 'meta_ads',
         'act_chain_extra_${connectionSeq}', 'America/Sao_Paulo', 'BRL')
    `);
  }

  function insertRun(input: {
    connectionId: string;
    runKind: string;
    status: string;
    windowStart?: string | null;
    windowEnd?: string | null;
    finishedAt?: string | null;
    /**
     * What the run recorded that it read.
     *
     * Defaults to every level the insights pipeline currently ingests, so a
     * fixture that is not about coverage keeps meaning what it meant. Tests
     * that *are* about coverage pass the narrower list a pre-I3.4 run stored.
     */
    entityLevels?: readonly string[];
  }) {
    const start = input.windowStart ? `'${input.windowStart}'` : 'NULL';
    const end = input.windowEnd ? `'${input.windowEnd}'` : 'NULL';
    const finished = input.finishedAt ? `'${input.finishedAt}'` : 'NULL';
    const levels = JSON.stringify(input.entityLevels ?? INSIGHTS_ENTITY_LEVELS);

    return queryRunner.query(`
      INSERT INTO "social_ad_sync_runs"
        ("tenant_id", "workspace_id", "connection_id", "provider", "run_kind",
         "status", "window_start", "window_end", "idempotency_key",
         "entity_levels", "finished_at")
      VALUES (
        '${tenantId}', '${workspaceId}', '${input.connectionId}', 'meta_ads',
        '${input.runKind}', '${input.status}', ${start}, ${end},
        '${randomUUID()}', '${levels}'::jsonb, ${finished}
      )
    `);
  }

  const overview = (since: string, until: string, id = connectionId) =>
    service.overview({ ...scope, connectionId: id, since, until });

  const timeseries = (since: string, until: string, id = connectionId) =>
    service.timeseries({ ...scope, connectionId: id, since, until });

  const campaigns = (
    since: string,
    until: string,
    options: {
      id?: string;
      sort?: SocialAdCampaignSort;
      direction?: SocialAdSortDirection;
    } = {},
  ) =>
    service.campaigns({
      ...scope,
      connectionId: options.id ?? connectionId,
      since,
      until,
      sort: options.sort,
      direction: options.direction,
    });

  const adSets = (
    since: string,
    until: string,
    options: {
      id?: string;
      sort?: SocialAdAdSetSort;
      direction?: SocialAdSortDirection;
    } = {},
  ) =>
    service.adSets({
      ...scope,
      connectionId: options.id ?? connectionId,
      since,
      until,
      sort: options.sort,
      direction: options.direction,
    });

  const freshness = (id = connectionId) =>
    service.freshness({ ...scope, connectionId: id });

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();

    queryRunner = AgencyDataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    await queryRunner.query(`
      INSERT INTO "social_ad_account_connections"
        ("id", "tenant_id", "workspace_id", "provider", "external_account_id",
         "timezone", "currency")
      VALUES
        ('${connectionId}', '${tenantId}', '${workspaceId}', 'meta_ads',
         'act_probe_main', 'America/Sao_Paulo', 'BRL'),
        ('${otherTenantConnectionId}', '${randomUUID()}', '${workspaceId}',
         'meta_ads', 'act_probe_other', 'America/Sao_Paulo', 'BRL'),
        ('${clientConnectionId}', '${tenantId}', '${workspaceId}', 'meta_ads',
         'act_probe_client', 'America/Sao_Paulo', 'BRL'),
        ('${chainNotStartedId}', '${tenantId}', '${workspaceId}', 'meta_ads',
         'act_chain_none', 'America/Sao_Paulo', 'BRL'),
        ('${chainInProgressId}', '${tenantId}', '${workspaceId}', 'meta_ads',
         'act_chain_running', 'America/Sao_Paulo', 'BRL'),
        ('${chainStalledId}', '${tenantId}', '${workspaceId}', 'meta_ads',
         'act_chain_stalled', 'America/Sao_Paulo', 'BRL'),
        ('${chainCompleteId}', '${tenantId}', '${workspaceId}', 'meta_ads',
         'act_chain_done', 'America/Sao_Paulo', 'BRL'),
        ('${twinConnectionId}', '${tenantId}', '${workspaceId}', 'meta_ads',
         'act_probe_twin', 'America/Sao_Paulo', 'BRL')
    `);

    // A connection whose credential was revoked but whose history remains.
    await queryRunner.query(`
      INSERT INTO "social_ad_account_connections"
        ("id", "tenant_id", "workspace_id", "provider", "external_account_id",
         "timezone", "currency", "connection_status", "credential_removed_at")
      VALUES
        ('${disconnectedId}', '${tenantId}', '${workspaceId}', 'meta_ads',
         'act_probe_gone', 'America/Sao_Paulo', 'BRL', 'disconnected', now())
    `);

    await queryRunner.query(`
      UPDATE "social_ad_account_connections"
         SET "agency_client_id" = '${agencyClientId}'
       WHERE "id" = '${clientConnectionId}'
    `);

    service = new SocialAnalyticsReadService(
      queryRunner.manager.getRepository(SocialAdAccountConnectionEntity),
      queryRunner.manager.getRepository(SocialAdMetricDailyEntity),
      queryRunner.manager.getRepository(SocialAdEntity),
      queryRunner.manager.getRepository(SocialAdSyncRunEntity),
      queryRunner.manager.getRepository(SocialBoostRequestEntity),
      // The real config, so the chain is measured against the same 90/7 plan
      // production uses rather than numbers invented for the test.
      new SocialAdSyncConfigService(),
      // The real reach cache read, against the same transaction: every assertion
      // here is about a period with no measurement stored, which is the state
      // that must report `periodReach: null` rather than a sum of daily reach.
      new SocialAdReachPeriodReadService(
        queryRunner.manager.getRepository(SocialAdReachPeriodEntity),
      ),
    );
  });

  afterAll(async () => {
    if (queryRunner?.isTransactionActive)
      await queryRunner.rollbackTransaction();
    await queryRunner?.release();
    if (AgencyDataSource.isInitialized) await AgencyDataSource.destroy();
  });

  describe('an account with no facts at all', () => {
    it('answers zeros and null KPIs rather than failing', async () => {
      const result = await overview('2026-01-01', '2026-01-07');

      expect(result.current.spend).toBe('0.000000');
      expect(result.current.impressions).toBe('0');
      expect(result.current.ctr).toBeNull();
      expect(result.current.cpc).toBeNull();
      expect(result.hasPartialData).toBe(false);
      expect(result.lastFactDate).toBeNull();
    });
  });

  describe('aggregation', () => {
    beforeAll(async () => {
      // Three settled days in the current period.
      await insertFact({ metricDate: '2026-08-21', spend: '10.500000' });
      await insertFact({ metricDate: '2026-08-22', spend: '20.250000' });
      await insertFact({ metricDate: '2026-08-23', spend: '30.000000' });

      // A campaign-level row for the same day, carrying the same money. If the
      // aggregate did not filter by level, every total below would double.
      await insertFact({
        metricDate: '2026-08-21',
        entityLevel: 'campaign',
        spend: '10.500000',
      });

      // And an ad-set row for that same day and that same money. I3.4 began
      // ingesting this level, so from now on the table holds three rows
      // describing one day's spend at three grains. A read that forgot its
      // `entity_level` filter would now *triple* rather than double — a
      // regression that would look like a real increase in client spend.
      await insertFact({
        metricDate: '2026-08-21',
        entityLevel: 'adset',
        spend: '10.500000',
      });
    });

    it('sums only the account level, never account plus campaign plus ad set', async () => {
      const result = await overview('2026-08-21', '2026-08-23');

      // 10.5 + 20.25 + 30 — neither the campaign nor the ad-set row appears.
      expect(result.current.spend).toBe('60.750000');
      expect(result.current.impressions).toBe('3000');
    });

    it('includes both endpoints of the range', async () => {
      // A BETWEEN that excluded its bounds would return only 2026-08-22.
      const result = await overview('2026-08-21', '2026-08-23');

      expect(result.current.clicks).toBe('60');
    });

    it('excludes days outside the range', async () => {
      const result = await overview('2026-08-22', '2026-08-22');

      expect(result.current.spend).toBe('20.250000');
    });

    it('derives KPIs from the summed totals, not per day', async () => {
      const result = await overview('2026-08-21', '2026-08-23');

      // 60 clicks / 3000 impressions = 2%, and 60.75 / 60 per click.
      expect(result.current.ctr).toBe('2.000000');
      expect(result.current.cpc).toBe('1.012500');
    });

    it('reports the most recent day held, beyond the period', async () => {
      const result = await overview('2026-08-21', '2026-08-21');

      expect(result.lastFactDate).toBe('2026-08-23');
    });

    it('returns the account currency and timezone', async () => {
      const result = await overview('2026-08-21', '2026-08-23');

      expect(result.currency).toBe('BRL');
      expect(result.timezone).toBe('America/Sao_Paulo');
    });
  });

  describe('period comparison', () => {
    beforeAll(async () => {
      // The three days immediately before the 08-21→08-23 period.
      await insertFact({ metricDate: '2026-08-18', spend: '10.000000' });
      await insertFact({ metricDate: '2026-08-19', spend: '10.000000' });
      await insertFact({ metricDate: '2026-08-20', spend: '10.000000' });
    });

    it('derives the adjacent window of equal length', async () => {
      const result = await overview('2026-08-21', '2026-08-23');

      expect(result.comparisonPeriod).toEqual({
        since: '2026-08-18',
        until: '2026-08-20',
      });
      expect(result.previous.spend).toBe('30.000000');
    });

    it('reports movement between the two windows', async () => {
      const result = await overview('2026-08-21', '2026-08-23');

      // 60.75 against 30.00.
      expect(result.change.spend.absolute).toBe('30.750000');
      expect(result.change.spend.percent).toBe('102.500000');
    });

    it('reports a null percent when the previous window is empty', async () => {
      // 2026-08-18 is the earliest fact, so this period's predecessor
      // (2026-08-17) holds nothing — a campaign's first period.
      const result = await overview('2026-08-18', '2026-08-18');

      expect(result.previous.spend).toBe('0.000000');
      expect(result.change.spend.absolute).toBe('10.000000');
      expect(result.change.spend.percent).toBeNull();
    });
  });

  describe('partial data', () => {
    beforeAll(async () => {
      await insertFact({
        metricDate: '2026-08-27',
        spend: '5.000000',
        isPartial: true,
      });
    });

    it('flags a period containing a provisional day', async () => {
      const result = await overview('2026-08-27', '2026-08-27');

      expect(result.hasPartialData).toBe(true);
    });

    it('does not flag a period of settled days only', async () => {
      const result = await overview('2026-08-21', '2026-08-23');

      expect(result.hasPartialData).toBe(false);
    });

    it('ignores partiality in the comparison window', async () => {
      // 2026-08-28 compares against 2026-08-27, which is partial. The flag
      // describes the number being shown, not its historical baseline.
      const result = await overview('2026-08-28', '2026-08-28');

      expect(result.hasPartialData).toBe(false);
    });
  });

  describe('reach', () => {
    it('returns the stored figure for a single day', async () => {
      const result = await overview('2026-08-22', '2026-08-22');

      expect(result.current.reach).toBe('300');
      expect(result.current.reachGranularity).toBe('daily');
    });

    it('refuses to sum reach across days', async () => {
      // 300 + 300 + 300 = 900 would be wrong: anyone reached on two days is one
      // person, and no local arithmetic undoes Meta's de-duplication.
      const result = await overview('2026-08-21', '2026-08-23');

      expect(result.current.reach).toBeNull();
      expect(result.current.reachGranularity).toBe('daily');
    });
  });

  describe('scope', () => {
    it('refuses a connection in another tenant as not found', async () => {
      await expect(
        overview('2026-08-21', '2026-08-23', otherTenantConnectionId),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses a client connection while in agency context', async () => {
      // The agency scope passes `agencyClientId: null`, which must match only
      // rows where the column IS NULL. A literal null would be read by TypeORM
      // as "no filter" and would return this row.
      await expect(
        overview('2026-08-21', '2026-08-23', clientConnectionId),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('never sums facts belonging to another connection', async () => {
      await insertFact({
        connectionId: clientConnectionId,
        metricDate: '2026-08-22',
        spend: '999.000000',
      });

      const result = await overview('2026-08-22', '2026-08-22');

      expect(result.current.spend).toBe('20.250000');
    });
  });

  describe('precision', () => {
    it('sums money exactly across many days', async () => {
      const period = { since: '2027-01-01', until: '2027-01-10' };

      for (let day = 1; day <= 10; day += 1) {
        await insertFact({
          metricDate: `2027-01-${String(day).padStart(2, '0')}`,
          spend: '0.100000',
        });
      }

      const result = await overview(period.since, period.until);

      // Ten times 0.1 through a double is 0.9999999999999999.
      expect(result.current.spend).toBe('1.000000');
    });

    it('reads a count beyond the safe integer ceiling without rounding', async () => {
      await insertFact({
        metricDate: '2027-02-01',
        impressions: '9007199254740993',
        clicks: '0',
      });

      const result = await overview('2027-02-01', '2027-02-01');

      expect(result.current.impressions).toBe('9007199254740993');
    });
  });

  describe('timeseries', () => {
    it('returns one ascending point per calendar day', async () => {
      const result = await timeseries('2026-08-21', '2026-08-23');

      expect(result.points.map((point) => point.date)).toEqual([
        '2026-08-21',
        '2026-08-22',
        '2026-08-23',
      ]);
      expect(result.seriesMode).toBe('continuous');
    });

    it('marks an unobserved day with nulls rather than zeros', async () => {
      // 2026-08-24 and 2026-08-25 have no facts.
      const result = await timeseries('2026-08-23', '2026-08-25');
      const gap = result.points[1];

      expect(gap.date).toBe('2026-08-24');
      expect(gap.hasData).toBe(false);
      // Zeros here would draw a confident zero where the truth is "unknown".
      expect(gap.spend).toBeNull();
      expect(gap.impressions).toBeNull();
      expect(gap.reach).toBeNull();
      expect(gap.ctr).toBeNull();
      expect(result.observedDays).toBe(1);
    });

    it('reports a day that was read as having data', async () => {
      const result = await timeseries('2026-08-22', '2026-08-22');
      const point = result.points[0];

      expect(point.hasData).toBe(true);
      expect(point.spend).toBe('20.250000');
      expect(point.impressions).toBe('1000');
    });

    it('charts one point per day, not one per level', async () => {
      // §19 for the chart. 2026-08-21 carries an account row, a campaign row
      // and (since I3.4) an ad-set row, all with the same 10.50. A series that
      // lost its `entity_level` filter would plot 31.50 for that day and, worse,
      // would still look like a plausible chart.
      const result = await timeseries('2026-08-21', '2026-08-21');

      expect(result.points).toHaveLength(1);
      expect(result.points[0].spend).toBe('10.500000');
      expect(result.points[0].impressions).toBe('1000');
    });

    it('returns the real daily reach, the one grain where it is honest', async () => {
      const result = await timeseries('2026-08-22', '2026-08-22');

      expect(result.points[0].reach).toBe('300');
    });

    it('derives KPIs per day rather than over the period', async () => {
      const result = await timeseries('2026-08-21', '2026-08-23');

      // Each day is 20 clicks over 1000 impressions.
      expect(result.points.map((point) => point.ctr)).toEqual([
        '2.000000',
        '2.000000',
        '2.000000',
      ]);
      // Spend differs per day, so CPC must too.
      expect(result.points[0].cpc).toBe('0.525000');
      expect(result.points[1].cpc).toBe('1.012500');
    });

    it('sums only account-level facts', async () => {
      // 2026-08-21 also holds a campaign-level row of the same money.
      const result = await timeseries('2026-08-21', '2026-08-21');

      expect(result.points[0].spend).toBe('10.500000');
    });

    it('flags the provisional day and only that day', async () => {
      const result = await timeseries('2026-08-26', '2026-08-27');

      expect(result.points[0].isPartial).toBe(false);
      expect(result.points[0].hasData).toBe(false);
      expect(result.points[1].isPartial).toBe(true);
      expect(result.hasPartialData).toBe(true);
    });

    it('refuses a connection outside the caller scope', async () => {
      await expect(
        timeseries('2026-08-21', '2026-08-23', otherTenantConnectionId),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('keeps the video fields null on a day that predates their collection', async () => {
      // A fully observed day — the fixture writes spend, impressions and the
      // rest — that simply has no ThruPlay figure. `hasData` is true and the
      // two video fields stay null, because a collection gap is not a zero.
      const result = await timeseries('2026-08-21', '2026-08-21');

      expect(result.points[0]).toMatchObject({
        hasData: true,
        thruplays: null,
        videoAvgWatchSeconds: null,
      });
    });

    it('returns ThruPlays and the watch-time average per day', async () => {
      // One account-level row per day is the grain the unique key enforces, so
      // each point reports that day's own figures — no weighting happens here.
      // The weighting that matters is across days, and the overview owns it;
      // `readWeightedAverage` is shared so both read the column identically.
      await insertFact({
        metricDate: '2027-01-20',
        videoViews: '100',
        thruplays: '40',
        videoAvgWatchSeconds: '5.0000',
      });
      await insertFact({
        metricDate: '2027-01-21',
        videoViews: '300',
        thruplays: '60',
        videoAvgWatchSeconds: '9.0000',
      });

      const result = await timeseries('2027-01-20', '2027-01-21');

      expect(result.points[0].thruplays).toBe('40');
      expect(result.points[0].videoAvgWatchSeconds).toBe('5.000000');
      expect(result.points[1].thruplays).toBe('60');
      expect(result.points[1].videoAvgWatchSeconds).toBe('9.000000');
    });

    it('weights the period average by views, never averaging the averages', async () => {
      // The days above: 100 views at 5s and 300 at 9s. Weighted, that is
      // (100×5 + 300×9) / 400 = 8 seconds. A mean of the two daily means would
      // say 7, weighting a quiet day the same as a busy one.
      const result = await overview('2027-01-20', '2027-01-21');

      expect(result.current.videoAvgWatchSeconds).toBe('8.000000');
      expect(result.current.thruplays).toBe('100');
    });
  });

  describe('messaging conversations', () => {
    it('sums conversations and derives the cost per conversation', async () => {
      await insertFact({
        metricDate: '2027-01-25',
        spend: '60.000000',
        messagingConversations: '4',
      });
      await insertFact({
        metricDate: '2027-01-26',
        spend: '60.000000',
        messagingConversations: '2',
      });

      const result = await overview('2027-01-25', '2027-01-26');

      expect(result.current.messagingConversations).toBe('6');
      // 120 / 6 — the quotient of two sums, not a mean of two daily costs,
      // which would have said 12.5 by weighting a 4-conversation day the same
      // as a 2-conversation one.
      expect(result.current.costPerConversation).toBe('20.000000');
    });

    it('keeps the cost per conversation off the cost per lead', async () => {
      // The operator's real shape: more conversations than leads over the same
      // spend. Each cost must come from its own denominator.
      await insertFact({
        metricDate: '2027-01-27',
        spend: '220.000000',
        leads: '4',
        messagingConversations: '11',
      });

      const result = await overview('2027-01-27', '2027-01-27');

      expect(result.current.costPerConversation).toBe('20.000000');
      expect(result.current.cpl).toBe('55.000000');
    });

    it('answers null, not zero, when no day reported the field', async () => {
      // The distinction the nullable column exists for. A period with real
      // spend and no conversation figure has not measured none — and a `0`
      // here would report a collection gap as a campaign that failed.
      await insertFact({ metricDate: '2027-01-28', spend: '50.000000' });

      const result = await overview('2027-01-28', '2027-01-28');

      expect(result.current.messagingConversations).toBeNull();
      expect(result.current.costPerConversation).toBeNull();
    });

    it('distinguishes a measured zero from an unmeasured day', async () => {
      // Both arrive as falsy out of SQL and only the day count separates them.
      // A measured zero is a result: the ads ran and started no conversations.
      await insertFact({
        metricDate: '2027-01-29',
        spend: '50.000000',
        messagingConversations: '0',
      });

      const result = await overview('2027-01-29', '2027-01-29');

      expect(result.current.messagingConversations).toBe('0');
      // Still null: zero conversations has no cost per conversation, for the
      // same reason every other zero denominator does.
      expect(result.current.costPerConversation).toBeNull();
    });

    it('reports the day figure on the series, not a running total', async () => {
      const result = await timeseries('2027-01-25', '2027-01-26');

      expect(result.points[0].messagingConversations).toBe('4');
      expect(result.points[1].messagingConversations).toBe('2');
    });
  });

  /**
   * Conversions read out of the stored `actions` payload.
   *
   * Dates sit in February 2027 so these fixtures cannot collide with the
   * January ones above, which other tests in this file assert exact totals
   * over. The freshness test that pins "the newest closed day" reads a
   * different connection, so these do not disturb it.
   */
  describe('catalogued conversions', () => {
    const shopConnection = '33333333-3333-4333-8333-333333333333';

    beforeAll(async () => {
      await insertConnection(shopConnection);

      await insertFact({
        connectionId: shopConnection,
        metricDate: '2027-02-10',
        spend: '100.000000',
        actions: {
          counts: { purchase: '2.000000', add_to_cart: '10.000000' },
          values: { purchase: '400.000000' },
        },
      });
      await insertFact({
        connectionId: shopConnection,
        metricDate: '2027-02-11',
        spend: '100.000000',
        actions: {
          counts: { purchase: '3.000000', add_to_cart: '15.000000' },
          values: { purchase: '600.000000' },
        },
      });
    });

    const conversionsOf = async (id: string) => {
      const result = await service.overview({
        ...scope,
        connectionId: shopConnection,
        since: '2027-02-10',
        until: '2027-02-11',
      });

      return result.conversions.find((one) => one.id === id) ?? null;
    };

    it('sums an event across days and derives its cost', async () => {
      const purchases = await conversionsOf('purchase');

      expect(purchases?.count).toBe('5');
      expect(purchases?.value).toBe('1000.000000');
      // 200 / 5.
      expect(purchases?.costPer).toBe('40.000000');
    });

    /**
     * The KPI the operator asked for first. It divides the purchase value by
     * spend — not the whole `conversionValue`, which also carries leads and
     * registrations on an account running both.
     */
    it('derives ROAS from the purchase value alone', async () => {
      const purchases = await conversionsOf('purchase');

      // 1000 / 200.
      expect(purchases?.roas).toBe('5.000000');
    });

    /**
     * `add_to_cart` CAN carry money, and here it did not. The distinction is
     * the one the nullable columns exist for, one level down: an event priced
     * at zero and an event priced not at all both sum to zero, and only the
     * first is a measurement. A `0.000000` here would report a working shop as
     * one that earns nothing.
     */
    it('answers null value for a monetary event the account never priced', async () => {
      const carts = await conversionsOf('add_to_cart');

      expect(carts?.count).toBe('25');
      expect(carts?.value).toBeNull();
      expect(carts?.roas).toBeNull();
      // Still costed: spend over count needs no value at all.
      expect(carts?.costPer).toBe('8.000000');
    });

    it('never gives a non-monetary event a value or a ROAS', async () => {
      const searchConnection = '55555555-5555-4555-8555-555555555555';

      await insertConnection(searchConnection);
      await insertFact({
        connectionId: searchConnection,
        metricDate: '2027-02-14',
        spend: '20.000000',
        // Meta sent a value; the catalog says this event has none, so the
        // number must not appear.
        actions: {
          counts: { search: '4.000000' },
          values: { search: '99.000000' },
        },
      });

      const result = await service.overview({
        ...scope,
        connectionId: searchConnection,
        since: '2027-02-14',
        until: '2027-02-14',
      });

      const searches = result.conversions.find((one) => one.id === 'search');

      expect(searches?.count).toBe('4');
      expect(searches?.value).toBeNull();
      expect(searches?.roas).toBeNull();
      expect(searches?.costPer).toBe('5.000000');
    });

    /**
     * An account with no pixel gets an empty list, not twenty null rows. The
     * rest of this file's fixtures carry an empty payload, so this also pins
     * that they stay invisible here.
     */
    it('omits events the account never reported', async () => {
      const result = await service.overview({
        ...scope,
        connectionId,
        since: '2027-01-25',
        until: '2027-01-29',
      });

      expect(result.conversions).toEqual([]);
    });

    /**
     * The alias rule at the level that matters: the collapse happens per day,
     * so a period where Meta switched alias mid-way still counts each day once
     * rather than dropping the days that used the second name.
     */
    it('collapses aliases per day rather than once per period', async () => {
      const aliasConnection = '44444444-4444-4444-8444-444444444444';

      await insertConnection(aliasConnection);
      await insertFact({
        connectionId: aliasConnection,
        metricDate: '2027-02-12',
        spend: '10.000000',
        actions: { counts: { purchase: '1.000000' } },
      });
      await insertFact({
        connectionId: aliasConnection,
        metricDate: '2027-02-13',
        spend: '10.000000',
        actions: { counts: { omni_purchase: '1.000000' } },
      });

      const result = await service.overview({
        ...scope,
        connectionId: aliasConnection,
        since: '2027-02-12',
        until: '2027-02-13',
      });

      expect(
        result.conversions.find((one) => one.id === 'purchase')?.count,
      ).toBe('2');
    });

    /**
     * The claim that let this ship without a mapping version bump, checked
     * end to end rather than only in the unit test: a payload full of
     * catalogued events must leave the promoted columns alone.
     */
    it('leaves leads and conversions untouched', async () => {
      const result = await service.overview({
        ...scope,
        connectionId: shopConnection,
        since: '2027-02-10',
        until: '2027-02-11',
      });

      // The fixture's own column values, not anything the payload implied.
      expect(result.current.leads).toBe('4');
      expect(result.current.conversions).toBe('2.000000');
    });
  });

  /**
   * The ranked action-type table, read out of the same `actions` payload.
   *
   * The fixtures below reproduce the *shape* of the production account's
   * payload — the duplicate engagement names, the four lead spellings, the two
   * messaging counts that disagree — because those are the cases the grouping
   * exists for and none of them can be exercised by a tidy fixture.
   */
  describe('ranked action types', () => {
    const actionsConnection = '66666666-6666-4666-8666-666666666666';

    beforeAll(async () => {
      await insertConnection(actionsConnection);

      // Two days, so the per-day collapse is actually exercised: collapsing
      // once over the summed payload would give the same answer here only by
      // accident, and the alias-switch test below is what separates them.
      await insertFact({
        connectionId: actionsConnection,
        metricDate: '2027-03-10',
        spend: '50.000000',
        actions: {
          counts: {
            page_engagement: '500.000000',
            post_engagement: '500.000000',
            video_view: '400.000000',
            link_click: '25.000000',
            lead: '2.000000',
            'onsite_conversion.lead': '2.000000',
            'onsite_conversion.lead_grouped': '2.000000',
            onsite_web_lead: '2.000000',
            'onsite_conversion.messaging_conversation_started_7d': '5.000000',
            'onsite_conversion.total_messaging_connection': '6.000000',
          },
        },
      });
      await insertFact({
        connectionId: actionsConnection,
        metricDate: '2027-03-11',
        spend: '50.000000',
        actions: {
          counts: {
            page_engagement: '536.000000',
            post_engagement: '536.000000',
            video_view: '562.000000',
            link_click: '25.000000',
            some_future_meta_type: '9.000000',
          },
        },
      });
    });

    const actionTypes = async () => {
      const result = await service.overview({
        ...scope,
        connectionId: actionsConnection,
        since: '2027-03-10',
        until: '2027-03-11',
      });

      return result.actionTypes;
    };

    const rowFor = async (type: string) =>
      (await actionTypes()).find((one) => one.type === type) ?? null;

    /**
     * The headline failure this table exists to avoid. Both names carried the
     * same figure on every day, so the answer is 1 036 — not 2 072.
     */
    it('counts two names for one event once', async () => {
      const engagement = await rowFor('page_engagement');

      expect(engagement?.count).toBe('1036');
    });

    it('never lists the absorbed alias as a row of its own', async () => {
      const rows = await actionTypes();

      expect(rows.map((one) => one.type)).not.toContain('post_engagement');
    });

    /** The collapse has to be visible, or the alias is simply missing. */
    it('names the aliases it folded into the row', async () => {
      const engagement = await rowFor('page_engagement');

      expect(engagement?.absorbed).toContain('post_engagement');
    });

    it('reports four names for one lead as one lead count', async () => {
      const leads = await rowFor('lead');

      expect(leads?.count).toBe('2');
    });

    /**
     * 5 and 6 are two counts of one overlapping thing. The fuller one is the
     * answer; 11 would be the sum of a double count.
     */
    it('takes the larger member when two messaging counts disagree', async () => {
      const conversations = await rowFor(
        'onsite_conversion.messaging_conversation_started_7d',
      );

      expect(conversations?.count).toBe('6');
    });

    it('ranks by count, largest first', async () => {
      const rows = await actionTypes();

      expect(rows[0]?.type).toBe('page_engagement');
      expect(rows[1]?.type).toBe('video_view');
    });

    /**
     * A type no catalog knows still belongs in the ranking — the whole point
     * of this table is to show what the account actually reported.
     */
    it('shows an uncatalogued type under its own name', async () => {
      const unknown = await rowFor('some_future_meta_type');

      expect(unknown?.count).toBe('9');
      expect(unknown?.label).toBe('some_future_meta_type');
      expect(unknown?.known).toBe(false);
    });

    it('marks a type that already has a card of its own', async () => {
      expect((await rowFor('lead'))?.promoted).toBe(true);
      expect((await rowFor('video_view'))?.promoted).toBe(false);
    });

    /**
     * Cost per event, on every row.
     *
     * Two days at 50 each is 100 spent; the collapsed engagement row is 1 036,
     * so an engagement cost R$ 0,0965…. No Meta call is involved and none
     * could be: the division is spend over count, both of which are already in
     * the rows this method read.
     */
    it('divides the period spend by each type', async () => {
      const engagement = await rowFor('page_engagement');

      expect(engagement?.costPer).toBe('0.096525');
    });

    it('costs every type, not only the campaign objective', async () => {
      // The decision this column encodes. The budget bought all of these
      // events together — an ad optimised for one still produced the others —
      // so each row answers what an event of its type cost. There is no
      // apportioning, so the numerator is the same everywhere and the rows
      // deliberately do not sum to the spend.
      const clicks = await rowFor('link_click');

      // 100 over 50 link clicks.
      expect(clicks?.costPer).toBe('2.000000');

      // And an uncatalogued type is costed too: 100 over 9.
      expect((await rowFor('some_future_meta_type'))?.costPer).toBe(
        '11.111111',
      );
    });

    it('costs the collapsed count, never one alias in isolation', async () => {
      // Dividing by 500 rather than by the collapsed 1 036 would double the
      // cost of the single most prominent row in the table.
      const engagement = await rowFor('page_engagement');

      expect(engagement?.count).toBe('1036');
      expect(engagement?.costPer).not.toBe('0.200000');
    });

    it('gives every row a cost', async () => {
      // A row without one reads as "this event was free", which no event here
      // was: the same spend bought all of them.
      for (const row of await actionTypes()) {
        expect(row.costPer).not.toBeNull();
      }
    });

    it('labels a catalogued type in pt-BR', async () => {
      const video = await rowFor('video_view');

      expect(video?.label).toBe('Visualizações do vídeo (3s)');
      expect(video?.known).toBe(true);
    });

    /**
     * A day reporting only the canonical name and a day reporting only the
     * alias must add to the total of both. Collapsing once over the whole
     * period would pick one name and silently drop the other day.
     */
    it('adds days that reported the event under different names', async () => {
      const switching = '77777777-7777-4777-8777-777777777777';

      await insertConnection(switching);
      await insertFact({
        connectionId: switching,
        metricDate: '2027-04-10',
        actions: { counts: { page_engagement: '7.000000' } },
      });
      await insertFact({
        connectionId: switching,
        metricDate: '2027-04-11',
        actions: { counts: { post_engagement: '4.000000' } },
      });

      const result = await service.overview({
        ...scope,
        connectionId: switching,
        since: '2027-04-10',
        until: '2027-04-11',
      });

      expect(
        result.actionTypes.find((one) => one.type === 'page_engagement')?.count,
      ).toBe('11');
    });
  });

  describe('campaigns', () => {
    beforeAll(async () => {
      await insertCampaignEntity({
        externalId: 'camp-big',
        name: 'Big spender',
        objective: 'OUTCOME_SALES',
      });
      await insertCampaignEntity({
        externalId: 'camp-small',
        name: 'Small spender',
        status: 'PAUSED',
        effectiveStatus: 'CAMPAIGN_PAUSED',
      });
      await insertCampaignEntity({
        externalId: 'camp-old',
        name: 'Archived campaign',
        archived: true,
      });

      // The same external id under a different connection, with a different
      // name: if the identity join were by external_id alone, this name could
      // surface for the main connection's spend.
      await insertCampaignEntity({
        connectionId: twinConnectionId,
        externalId: 'camp-big',
        name: 'Another tenant campaign',
      });

      await insertCampaignFact({
        campaignExternalId: 'camp-big',
        metricDate: '2026-09-01',
        spend: '100.000000',
        clicks: '50',
        leads: '10',
      });
      await insertCampaignFact({
        campaignExternalId: 'camp-big',
        metricDate: '2026-09-02',
        spend: '50.000000',
        clicks: '25',
        leads: '5',
      });
      await insertCampaignFact({
        campaignExternalId: 'camp-small',
        metricDate: '2026-09-01',
        spend: '10.000000',
        clicks: '40',
        leads: '1',
      });
      await insertCampaignFact({
        campaignExternalId: 'camp-old',
        metricDate: '2026-09-01',
        spend: '30.000000',
        clicks: '5',
        leads: '0',
      });
      // A campaign with facts only outside the tested window.
      await insertCampaignFact({
        campaignExternalId: 'camp-absent',
        metricDate: '2026-10-15',
        spend: '999.000000',
      });

      /**
       * Two ad-set rows belonging to `camp-big`, carrying that campaign's own
       * money broken down.
       *
       * This is what the table actually looks like after I3.4, and it is the
       * shape that makes the campaign table's `entity_level = 'campaign'`
       * filter load-bearing rather than incidental: these rows share the
       * campaign's `campaign_external_id`, so a query that grouped by that
       * column without pinning the level would add each campaign's spend to
       * its own ad sets' — reporting 300 where the truth is 150.
       */
      await insertAdsetFact({
        adsetExternalId: 'adset-big-a',
        campaignExternalId: 'camp-big',
        metricDate: '2026-09-01',
        spend: '60.000000',
        clicks: '30',
        leads: '6',
      });
      await insertAdsetFact({
        adsetExternalId: 'adset-big-b',
        campaignExternalId: 'camp-big',
        metricDate: '2026-09-01',
        spend: '40.000000',
        clicks: '20',
        leads: '4',
      });
    });

    it('aggregates each campaign across the period', async () => {
      const result = await campaigns('2026-09-01', '2026-09-02');
      const big = result.items.find((item) => item.externalId === 'camp-big');

      expect(big?.spend).toBe('150.000000');
      expect(big?.clicks).toBe('75');
      expect(big?.leads).toBe('15');
      // 150 / 15
      expect(big?.cpl).toBe('10.000000');
    });

    it('ignores the ad-set rows that roll up into the same campaign', async () => {
      // §19, stated directly. The ad sets of `camp-big` hold 100.00 between
      // them on 2026-09-01; the campaign table must still report the campaign's
      // own 150.00 for the period, not 250.00.
      const result = await campaigns('2026-09-01', '2026-09-02');
      const big = result.items.find((item) => item.externalId === 'camp-big');

      expect(big?.spend).toBe('150.000000');
    });

    it('does not list an ad set as though it were a campaign', async () => {
      // The rows exist and share a `campaign_external_id`; nothing about them
      // should reach a table whose grain is the campaign.
      const result = await campaigns('2026-09-01', '2026-09-02');

      expect(result.items.map((item) => item.externalId)).not.toContain(
        'adset-big-a',
      );
    });

    it('carries name, status, effective status and objective', async () => {
      const result = await campaigns('2026-09-01', '2026-09-02');
      const small = result.items.find(
        (item) => item.externalId === 'camp-small',
      );

      expect(small?.name).toBe('Small spender');
      expect(small?.status).toBe('PAUSED');
      expect(small?.effectiveStatus).toBe('CAMPAIGN_PAUSED');
      expect(small?.objective).toBe('OUTCOME_LEADS');
    });

    it('includes an archived campaign that spent in the period', async () => {
      const result = await campaigns('2026-09-01', '2026-09-02');
      const archived = result.items.find(
        (item) => item.externalId === 'camp-old',
      );

      // Hiding it would make this page's total disagree with the overview's.
      expect(archived?.archived).toBe(true);
      expect(archived?.spend).toBe('30.000000');
    });

    it('never takes a name from another connection with the same id', async () => {
      const result = await campaigns('2026-09-01', '2026-09-02');
      const big = result.items.find((item) => item.externalId === 'camp-big');

      // Meta campaign ids are unique per Business, not globally.
      expect(big?.name).toBe('Big spender');
      expect(big?.name).not.toBe('Another tenant campaign');
    });

    it('keeps a campaign whose hierarchy row was never mirrored', async () => {
      const result = await campaigns('2026-10-15', '2026-10-15');
      const absent = result.items.find(
        (item) => item.externalId === 'camp-absent',
      );

      // Present with its spend and a null name — dropping it would understate
      // the account's total.
      expect(absent).toBeDefined();
      expect(absent?.name).toBeNull();
      expect(absent?.spend).toBe('999.000000');
    });

    it('omits a campaign with no delivery in the period', async () => {
      const result = await campaigns('2026-09-01', '2026-09-02');

      expect(
        result.items.some((item) => item.externalId === 'camp-absent'),
      ).toBe(false);
    });

    it('defaults to spend descending', async () => {
      const result = await campaigns('2026-09-01', '2026-09-02');

      expect(result.sort).toBe('spend');
      expect(result.direction).toBe('desc');
      expect(result.items.map((item) => item.externalId)).toEqual([
        'camp-big',
        'camp-old',
        'camp-small',
      ]);
    });

    it('sorts by a derived KPI in SQL, agreeing with the reported value', async () => {
      const result = await campaigns('2026-09-01', '2026-09-02', {
        sort: 'cpc',
        direction: 'asc',
      });

      // camp-small: 10/40 = 0.25; camp-big: 150/75 = 2; camp-old: 30/5 = 6.
      expect(result.items.map((item) => item.externalId)).toEqual([
        'camp-small',
        'camp-big',
        'camp-old',
      ]);
      expect(result.items[0].cpc).toBe('0.250000');
    });

    it('sorts ascending when asked', async () => {
      const result = await campaigns('2026-09-01', '2026-09-02', {
        sort: 'spend',
        direction: 'asc',
      });

      expect(result.items[0].externalId).toBe('camp-small');
    });

    it('returns null reach for a multi-day period', async () => {
      const result = await campaigns('2026-09-01', '2026-09-02');
      const big = result.items.find((item) => item.externalId === 'camp-big');

      expect(big?.reach).toBeNull();
    });

    it('returns the daily reach for a single-day period', async () => {
      const result = await campaigns('2026-09-01', '2026-09-01');
      const big = result.items.find((item) => item.externalId === 'camp-big');

      expect(big?.reach).toBe('300');
    });

    it('flags a campaign whose period contains a provisional day', async () => {
      await insertCampaignFact({
        campaignExternalId: 'camp-live',
        metricDate: '2026-09-03',
        isPartial: true,
      });

      const result = await campaigns('2026-09-03', '2026-09-03');
      const live = result.items.find((item) => item.externalId === 'camp-live');

      expect(live?.hasPartialData).toBe(true);
    });

    it('ignores facts measured under another attribution setting', async () => {
      await insertCampaignFact({
        campaignExternalId: 'camp-big',
        metricDate: '2026-09-04',
        spend: '777.000000',
        attributionSetting: 'seven_day_click',
      });

      const result = await campaigns('2026-09-04', '2026-09-04');

      // A second way of measuring the same delivery is a different fact, not
      // more spend.
      expect(result.items.some((item) => item.externalId === 'camp-big')).toBe(
        false,
      );
    });

    it('refuses a connection outside the caller scope', async () => {
      await expect(
        campaigns('2026-09-01', '2026-09-02', { id: otherTenantConnectionId }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('adSets', () => {
    beforeAll(async () => {
      await insertAdsetEntity({
        externalId: 'adset-big',
        campaignExternalId: 'camp-big',
        name: 'Big spender adset',
        optimizationGoal: 'OFFSITE_CONVERSIONS',
        destinationType: 'website',
      });
      await insertAdsetEntity({
        externalId: 'adset-small',
        campaignExternalId: 'camp-small',
        name: 'Small spender adset',
        status: 'PAUSED',
        effectiveStatus: 'ADSET_PAUSED',
      });
      await insertAdsetEntity({
        externalId: 'adset-old',
        campaignExternalId: 'camp-old',
        name: 'Archived adset',
        archived: true,
      });

      // The same external id under a different connection, with a different
      // name: if the identity join were by external_id alone, this name could
      // surface for the main connection's spend.
      await insertAdsetEntity({
        connectionId: twinConnectionId,
        externalId: 'adset-big',
        campaignExternalId: 'camp-big',
        name: 'Another tenant adset',
      });

      await insertAdsetFact({
        adsetExternalId: 'adset-big',
        campaignExternalId: 'camp-big',
        metricDate: '2026-09-11',
        spend: '100.000000',
        clicks: '50',
        leads: '10',
      });
      await insertAdsetFact({
        adsetExternalId: 'adset-big',
        campaignExternalId: 'camp-big',
        metricDate: '2026-09-12',
        spend: '50.000000',
        clicks: '25',
        leads: '5',
      });
      await insertAdsetFact({
        adsetExternalId: 'adset-small',
        campaignExternalId: 'camp-small',
        metricDate: '2026-09-11',
        spend: '10.000000',
        clicks: '40',
        leads: '1',
      });
      await insertAdsetFact({
        adsetExternalId: 'adset-old',
        campaignExternalId: 'camp-old',
        metricDate: '2026-09-11',
        spend: '30.000000',
        clicks: '5',
        leads: '0',
      });
      // An ad set with facts only outside the tested window.
      await insertAdsetFact({
        adsetExternalId: 'adset-absent',
        campaignExternalId: 'camp-absent',
        metricDate: '2026-10-16',
        spend: '999.000000',
      });

      /**
       * A campaign-level fact for `camp-big` over the same window, sharing that
       * campaign's id. This is what makes `entity_level = 'adset'` load-bearing
       * here rather than incidental: a query that grouped by
       * `campaign_external_id` without pinning the level would add the
       * campaign's own row into `adset-big`'s total.
       */
      await insertCampaignFact({
        campaignExternalId: 'camp-big',
        metricDate: '2026-09-11',
        spend: '500.000000',
        clicks: '5',
        leads: '5',
      });
    });

    it('aggregates each ad set across the period', async () => {
      const result = await adSets('2026-09-11', '2026-09-12');
      const big = result.items.find((item) => item.externalId === 'adset-big');

      expect(big?.spend).toBe('150.000000');
      expect(big?.clicks).toBe('75');
      expect(big?.leads).toBe('15');
      // 150 / 15
      expect(big?.cpl).toBe('10.000000');
    });

    it('ignores the campaign-level row that shares the same campaign id', async () => {
      // The campaign fact holds 500.00 on 2026-09-11 under `camp-big`; the
      // ad-set table must still report `adset-big`'s own 150.00 for the
      // period, not 650.00.
      const result = await adSets('2026-09-11', '2026-09-12');
      const big = result.items.find((item) => item.externalId === 'adset-big');

      expect(big?.spend).toBe('150.000000');
    });

    it('does not list a campaign as though it were an ad set', async () => {
      const result = await adSets('2026-09-11', '2026-09-12');

      expect(result.items.map((item) => item.externalId)).not.toContain(
        'camp-big',
      );
    });

    it('carries the parent campaign id', async () => {
      const result = await adSets('2026-09-11', '2026-09-12');
      const big = result.items.find((item) => item.externalId === 'adset-big');

      expect(big?.campaignExternalId).toBe('camp-big');
    });

    it('carries name, status, effective status and the ad-set-only fields', async () => {
      const result = await adSets('2026-09-11', '2026-09-12');
      const small = result.items.find(
        (item) => item.externalId === 'adset-small',
      );

      expect(small?.name).toBe('Small spender adset');
      expect(small?.status).toBe('PAUSED');
      expect(small?.effectiveStatus).toBe('ADSET_PAUSED');
      expect(small?.optimizationGoal).toBe('LEAD_GENERATION');
      expect(small?.billingEvent).toBe('IMPRESSIONS');
      expect(small?.destinationType).toBe('website');
    });

    it('includes an archived ad set that spent in the period', async () => {
      const result = await adSets('2026-09-11', '2026-09-12');
      const archived = result.items.find(
        (item) => item.externalId === 'adset-old',
      );

      expect(archived?.archived).toBe(true);
      expect(archived?.spend).toBe('30.000000');
    });

    it('never takes a name from another connection with the same id', async () => {
      const result = await adSets('2026-09-11', '2026-09-12');
      const big = result.items.find((item) => item.externalId === 'adset-big');

      expect(big?.name).toBe('Big spender adset');
      expect(big?.name).not.toBe('Another tenant adset');
    });

    it('keeps an ad set whose hierarchy row was never mirrored', async () => {
      const result = await adSets('2026-10-16', '2026-10-16');
      const absent = result.items.find(
        (item) => item.externalId === 'adset-absent',
      );

      expect(absent).toBeDefined();
      expect(absent?.name).toBeNull();
      expect(absent?.campaignExternalId).toBe('camp-absent');
      expect(absent?.spend).toBe('999.000000');
    });

    it('omits an ad set with no delivery in the period', async () => {
      const result = await adSets('2026-09-11', '2026-09-12');

      expect(
        result.items.some((item) => item.externalId === 'adset-absent'),
      ).toBe(false);
    });

    it('defaults to spend descending', async () => {
      const result = await adSets('2026-09-11', '2026-09-12');

      expect(result.sort).toBe('spend');
      expect(result.direction).toBe('desc');
      expect(result.items.map((item) => item.externalId)).toEqual([
        'adset-big',
        'adset-old',
        'adset-small',
      ]);
    });

    it('sorts by a derived KPI in SQL, agreeing with the reported value', async () => {
      const result = await adSets('2026-09-11', '2026-09-12', {
        sort: 'cpc',
        direction: 'asc',
      });

      // adset-small: 10/40 = 0.25; adset-big: 150/75 = 2; adset-old: 30/5 = 6.
      expect(result.items.map((item) => item.externalId)).toEqual([
        'adset-small',
        'adset-big',
        'adset-old',
      ]);
      expect(result.items[0].cpc).toBe('0.250000');
    });

    it('sorts ascending when asked', async () => {
      const result = await adSets('2026-09-11', '2026-09-12', {
        sort: 'spend',
        direction: 'asc',
      });

      expect(result.items[0].externalId).toBe('adset-small');
    });

    it('returns null reach for a multi-day period', async () => {
      const result = await adSets('2026-09-11', '2026-09-12');
      const big = result.items.find((item) => item.externalId === 'adset-big');

      expect(big?.reach).toBeNull();
    });

    it('returns the daily reach for a single-day period', async () => {
      const result = await adSets('2026-09-11', '2026-09-11');
      const big = result.items.find((item) => item.externalId === 'adset-big');

      expect(big?.reach).toBe('300');
    });

    it('flags an ad set whose period contains a provisional day', async () => {
      await insertAdsetFact({
        adsetExternalId: 'adset-live',
        campaignExternalId: 'camp-live',
        metricDate: '2026-09-13',
        isPartial: true,
      });

      const result = await adSets('2026-09-13', '2026-09-13');
      const live = result.items.find(
        (item) => item.externalId === 'adset-live',
      );

      expect(live?.hasPartialData).toBe(true);
    });

    it('refuses a connection outside the caller scope', async () => {
      await expect(
        adSets('2026-09-11', '2026-09-12', { id: otherTenantConnectionId }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('freshness', () => {
    it('reports no chain when the connection has no backfill run', async () => {
      const result = await freshness(chainNotStartedId);

      expect(result.backfill.status).toBe('not_started');
      expect(result.backfill.anchor).toBeNull();
      expect(result.backfill.complete).toBe(false);
      expect(result.backfill.stalled).toBe(false);
    });

    it('reports a chain in progress and the anchor it started with', async () => {
      await insertRun({
        connectionId: chainInProgressId,
        runKind: 'backfill',
        status: 'succeeded',
        windowStart: '2026-08-13',
        windowEnd: '2026-08-19',
      });
      await insertRun({
        connectionId: chainInProgressId,
        runKind: 'backfill',
        status: 'queued',
        windowStart: '2026-08-06',
        windowEnd: '2026-08-12',
      });

      const result = await freshness(chainInProgressId);

      expect(result.backfill.status).toBe('in_progress');
      expect(result.backfill.anchor).toBe('2026-08-19');
      expect(result.backfill.chunksTotal).toBe(13);
      expect(result.backfill.chunksSucceeded).toBe(1);
      expect(result.backfill.chunksInFlight).toBe(1);
    });

    it('keeps the original anchor rather than recomputing from today', async () => {
      const result = await freshness(chainInProgressId);

      // The chain above is anchored well in the past. An anchor derived from
      // the current date would slide every remaining chunk boundary.
      expect(result.backfill.anchor).toBe('2026-08-19');
    });

    it('reports a stalled chain when the first uncovered chunk gave up', async () => {
      await insertRun({
        connectionId: chainStalledId,
        runKind: 'backfill',
        status: 'succeeded',
        windowStart: '2026-08-13',
        windowEnd: '2026-08-19',
      });
      await insertRun({
        connectionId: chainStalledId,
        runKind: 'backfill',
        status: 'dead_letter',
        windowStart: '2026-08-06',
        windowEnd: '2026-08-12',
      });

      const result = await freshness(chainStalledId);

      expect(result.backfill.status).toBe('stalled');
      expect(result.backfill.stalled).toBe(true);
      expect(result.backfill.complete).toBe(false);
    });

    it('lets a later success outrank an earlier failure', async () => {
      // The resume endpoint's whole purpose, seen from the read side.
      await insertRun({
        connectionId: chainStalledId,
        runKind: 'backfill',
        status: 'succeeded',
        windowStart: '2026-08-06',
        windowEnd: '2026-08-12',
      });

      const result = await freshness(chainStalledId);

      expect(result.backfill.status).toBe('in_progress');
      expect(result.backfill.chunksSucceeded).toBe(2);
    });

    it('reports a complete chain when every chunk has a succeeded run', async () => {
      // Thirteen chunks of the 90-day plan anchored at 2026-08-19.
      const anchor = '2026-08-19';
      let until = anchor;

      for (let index = 0; index < 13; index += 1) {
        const days = index === 12 ? 6 : 7;
        const since = shiftDay(until, -(days - 1));

        await insertRun({
          connectionId: chainCompleteId,
          runKind: 'backfill',
          status: 'succeeded',
          windowStart: since,
          windowEnd: until,
        });

        until = shiftDay(since, -1);
      }

      const result = await freshness(chainCompleteId);

      expect(result.backfill.status).toBe('complete');
      expect(result.backfill.complete).toBe(true);
      expect(result.backfill.chunksSucceeded).toBe(13);
      expect(result.backfill.anchor).toBe(anchor);
    });

    /**
     * §24, from the read side.
     *
     * The planner's own answer is asserted in its unit spec. This is the other
     * half: the freshness card computes chain state through the *same*
     * `resolveChunkState`, over its own query, and the two must not disagree.
     * A card reading "complete" while the planner was still fetching ad-set
     * history is precisely the silent hole this design exists to prevent.
     */
    it('does not report a pre-ad-set chain as complete', async () => {
      const legacyId = randomUUID();

      await insertConnection(legacyId);

      const anchor = '2026-08-19';
      let until = anchor;

      for (let index = 0; index < 13; index += 1) {
        const days = index === 12 ? 6 : 7;
        const since = shiftDay(until, -(days - 1));

        await insertRun({
          connectionId: legacyId,
          runKind: 'backfill',
          status: 'succeeded',
          windowStart: since,
          windowEnd: until,
          // The exact shape production holds: thirteen succeeded chunks,
          // every one of them recorded before ad-set insights existed.
          entityLevels: ['account', 'campaign'],
        });

        until = shiftDay(since, -1);
      }

      const result = await freshness(legacyId);

      expect(result.backfill.status).toBe('in_progress');
      expect(result.backfill.complete).toBe(false);
      // Nothing is covered: every chunk needs re-reading at the new level.
      expect(result.backfill.chunksSucceeded).toBe(0);
      // The anchor still comes from those runs, so the re-read lands on the
      // original boundaries rather than a plan cut from today.
      expect(result.backfill.anchor).toBe(anchor);
    });

    it('reports complete once the narrow chain has been re-read wider', async () => {
      const upgradedId = randomUUID();

      await insertConnection(upgradedId);

      const anchor = '2026-08-19';
      let until = anchor;

      for (let index = 0; index < 13; index += 1) {
        const days = index === 12 ? 6 : 7;
        const since = shiftDay(until, -(days - 1));

        // The original narrow run stays in the log — nothing deletes history —
        // and the wider one is what certifies the window.
        await insertRun({
          connectionId: upgradedId,
          runKind: 'backfill',
          status: 'succeeded',
          windowStart: since,
          windowEnd: until,
          entityLevels: ['account', 'campaign'],
        });
        await insertRun({
          connectionId: upgradedId,
          runKind: 'backfill',
          status: 'succeeded',
          windowStart: since,
          windowEnd: until,
        });

        until = shiftDay(since, -1);
      }

      const result = await freshness(upgradedId);

      expect(result.backfill.status).toBe('complete');
      expect(result.backfill.chunksSucceeded).toBe(13);
    });

    it('reports the newest closed and partial days separately', async () => {
      const result = await freshness();

      // The main connection holds settled days through 2026-08-23, plus a
      // provisional 2026-08-27 and later precision fixtures.
      expect(result.metrics.latestPartialMetricDate).toBe('2026-08-27');
      expect(result.metrics.latestClosedMetricDate).toBe('2027-02-01');
      expect(result.metrics.latestMetricDate).toBe('2027-02-01');
      expect(result.hasPartialData).toBe(true);
      expect(result.metrics.latestMetricsSyncedAt).not.toBeNull();
    });

    it('reports no metrics for a connection that has none', async () => {
      const result = await freshness(chainNotStartedId);

      expect(result.metrics.latestMetricDate).toBeNull();
      expect(result.metrics.latestClosedMetricDate).toBeNull();
      expect(result.metrics.latestPartialMetricDate).toBeNull();
      expect(result.hasPartialData).toBe(false);
    });

    it('reports the latest successful daily and intraday runs', async () => {
      await insertRun({
        connectionId: chainNotStartedId,
        runKind: 'daily',
        status: 'succeeded',
        finishedAt: '2026-08-27T09:00:00Z',
      });
      await insertRun({
        connectionId: chainNotStartedId,
        runKind: 'intraday',
        status: 'succeeded',
        finishedAt: '2026-08-27T18:00:00Z',
      });
      // A failed daily run must not be reported as the latest successful one.
      await insertRun({
        connectionId: chainNotStartedId,
        runKind: 'daily',
        status: 'failed',
        finishedAt: '2026-08-27T21:00:00Z',
      });

      const result = await freshness(chainNotStartedId);

      expect(result.runs.latestSuccessfulDailyRun).toBe(
        '2026-08-27T09:00:00.000Z',
      );
      expect(result.runs.latestSuccessfulIntradayRun).toBe(
        '2026-08-27T18:00:00.000Z',
      );
    });

    it('refuses a connection outside the caller scope', async () => {
      await expect(freshness(otherTenantConnectionId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('a disconnected connection', () => {
    beforeAll(async () => {
      await insertFact({
        connectionId: disconnectedId,
        metricDate: '2026-07-10',
        spend: '42.000000',
      });
      await insertCampaignFact({
        connectionId: disconnectedId,
        campaignExternalId: 'camp-history',
        metricDate: '2026-07-10',
        spend: '42.000000',
      });
    });

    /**
     * The reason this read path does not use `SocialAdCredentialResolver`.
     *
     * The resolver refuses a connection whose credential was removed, which is
     * correct for a sync and would be wrong here: the stored history is still
     * true, still the client's, and still what somebody needs while they sort
     * the credential out.
     */
    it('still answers the overview from stored history', async () => {
      const result = await service.overview({
        ...scope,
        connectionId: disconnectedId,
        since: '2026-07-10',
        until: '2026-07-10',
      });

      expect(result.current.spend).toBe('42.000000');
    });

    it('still answers the timeseries', async () => {
      const result = await timeseries(
        '2026-07-10',
        '2026-07-10',
        disconnectedId,
      );

      expect(result.points[0].hasData).toBe(true);
      expect(result.points[0].spend).toBe('42.000000');
    });

    it('still answers campaigns', async () => {
      const result = await campaigns('2026-07-10', '2026-07-10', {
        id: disconnectedId,
      });

      expect(result.items[0].spend).toBe('42.000000');
    });

    it('reports the status as data rather than as a refusal', async () => {
      const result = await freshness(disconnectedId);

      expect(result.connectionStatus).toBe('disconnected');
      expect(result.metrics.latestMetricDate).toBe('2026-07-10');
    });

    it('still appears in the picker, labelled as no longer updating', async () => {
      const items = await service.listConnections(scope);
      const row = items.find((item) => item.id === disconnectedId);

      // Hiding it would make its history unreachable from the dashboard, which
      // is the opposite of why the read path tolerates a dead credential.
      expect(row).toBeDefined();
      expect(row?.connectionStatus).toBe('disconnected');
    });
  });

  describe('the analytics connection picker', () => {
    it('lists the connections of the caller scope', async () => {
      const items = await service.listConnections(scope);
      const ids = items.map((item) => item.id);

      expect(ids).toContain(connectionId);
      expect(ids).toContain(twinConnectionId);
    });

    it('never lists a connection from another tenant', async () => {
      const items = await service.listConnections(scope);

      expect(items.map((item) => item.id)).not.toContain(
        otherTenantConnectionId,
      );
    });

    it('never lists a client connection while in agency context', async () => {
      const items = await service.listConnections(scope);

      // The agency scope passes `agencyClientId: null`, which must match only
      // rows where the column IS NULL rather than every client's row.
      expect(items.map((item) => item.id)).not.toContain(clientConnectionId);
    });

    it('lists the client connection only under that client scope', async () => {
      const items = await service.listConnections({
        tenantId,
        workspaceId,
        agencyClientId,
      });

      expect(items.map((item) => item.id)).toEqual([clientConnectionId]);
    });

    it('masks the ad account id and exposes no credential state', async () => {
      const items = await service.listConnections(scope);
      const row = items.find((item) => item.id === connectionId);

      // `act_probe_main` is short enough that masking keeps the last four
      // characters — what matters is that the raw value never appears.
      expect(row?.maskedAccountId).not.toBe('act_probe_main');
      expect(row?.maskedAccountId).toContain('•');

      for (const field of [
        'accessTokenEncrypted',
        'hasCredential',
        'tokenExpiresAt',
        'scopes',
        'externalAccountId',
      ]) {
        expect(row).not.toHaveProperty(field);
      }
    });

    it('omits a connection that never reached an ad account', async () => {
      const abandonedId = randomUUID();

      // An OAuth attempt the operator abandoned: stored, in scope, and with no
      // `external_account_id` it will never acquire. It cannot hold a single
      // fact, so listing it would offer an unnamed account that reports zeros
      // forever.
      await queryRunner.query(`
        INSERT INTO "social_ad_account_connections"
          ("id", "tenant_id", "workspace_id", "provider", "connection_status")
        VALUES
          ('${abandonedId}', '${tenantId}', '${workspaceId}', 'meta_ads', 'error')
      `);

      const items = await service.listConnections(scope);

      expect(items.map((item) => item.id)).not.toContain(abandonedId);
      // The settings screen still shows it — resolving a failed attempt is
      // that screen's job, and this filter must not be read as hiding it.
      expect(items.length).toBeGreaterThan(0);
    });

    it('carries the currency and timezone the dashboard formats with', async () => {
      const items = await service.listConnections(scope);
      const row = items.find((item) => item.id === connectionId);

      expect(row?.currency).toBe('BRL');
      expect(row?.timezone).toBe('America/Sao_Paulo');
    });
  });

  /**
   * AR-11 — "Resultados" as Ads Manager counts them: each ad set's own
   * optimization event, falling back to the campaign objective.
   */
  describe('results by optimization goal', () => {
    const metaId = randomUUID();
    const googleId = randomUUID();
    const day = '2027-03-10';

    function insertResultFact(input: {
      connectionId: string;
      provider?: string;
      level: 'account' | 'adset' | 'ad';
      adset?: string;
      campaign?: string;
      spend: string;
      linkClicks?: string;
      leads?: string;
      conversions?: string;
      messagingConversations?: string | null;
      thruplays?: string;
      actions?: Record<string, string>;
    }) {
      const campaign = input.campaign ? `'${input.campaign}'` : 'NULL';
      const actions = input.actions
        ? `'${JSON.stringify({ counts: input.actions, values: {}, mappingVersion: 1 })}'::jsonb`
        : 'DEFAULT';
      return queryRunner.query(`
        INSERT INTO "social_ad_metrics_daily"
          ("tenant_id", "workspace_id", "connection_id", "provider", "source",
           "entity_level", "entity_external_id", "campaign_external_id",
           "metric_date", "account_timezone", "currency", "attribution_setting",
           "spend", "impressions", "reach", "clicks", "link_clicks", "leads",
           "conversions", "conversion_value", "video_views",
           "messaging_conversations", "thruplays", "actions", "is_partial")
        VALUES (
          '${tenantId}', '${workspaceId}', '${input.connectionId}',
          '${input.provider ?? 'meta_ads'}', 'paid', '${input.level}',
          '${input.adset ?? 'act_results'}', ${campaign},
          '${day}', 'America/Sao_Paulo', 'BRL', 'account_default',
          ${input.spend}, 1000, 300, 20, ${input.linkClicks ?? '0'},
          ${input.leads ?? '0'}, ${input.conversions ?? '0'}, 0, 0,
          ${input.messagingConversations ?? 'NULL'},
          ${input.thruplays ?? 'NULL'}, ${actions}, false
        )
      `);
    }

    beforeAll(async () => {
      await queryRunner.query(`
        INSERT INTO "social_ad_account_connections"
          ("id", "tenant_id", "workspace_id", "provider", "external_account_id",
           "timezone", "currency")
        VALUES
          ('${metaId}', '${tenantId}', '${workspaceId}', 'meta_ads',
           'act_results_meta', 'America/Sao_Paulo', 'BRL'),
          ('${googleId}', '${tenantId}', '${workspaceId}', 'google_ads',
           'google_results', 'America/Sao_Paulo', 'BRL')
      `);

      // A: engagement campaign whose ad set optimizes for conversations.
      await insertCampaignEntity({
        connectionId: metaId,
        externalId: 'cmp_a',
        name: 'A',
        objective: 'OUTCOME_ENGAGEMENT',
      });
      await insertAdsetEntity({
        connectionId: metaId,
        externalId: 'set_a',
        campaignExternalId: 'cmp_a',
        name: 'A1',
        optimizationGoal: 'CONVERSATIONS',
      });
      await insertResultFact({
        connectionId: metaId,
        level: 'adset',
        adset: 'set_a',
        campaign: 'cmp_a',
        spend: '30.000000',
        leads: '1',
        messagingConversations: '6',
      });
      // B: awareness — no result, and its spend stays out of the cost.
      await insertCampaignEntity({
        connectionId: metaId,
        externalId: 'cmp_b',
        name: 'B',
        objective: 'OUTCOME_AWARENESS',
      });
      await insertAdsetEntity({
        connectionId: metaId,
        externalId: 'set_b',
        campaignExternalId: 'cmp_b',
        name: 'B1',
        optimizationGoal: 'REACH',
      });
      await insertResultFact({
        connectionId: metaId,
        level: 'adset',
        adset: 'set_b',
        campaign: 'cmp_b',
        spend: '50.000000',
        messagingConversations: '2',
      });
      // C: an unmirrored ad set falls back to its campaign's objective.
      await insertCampaignEntity({
        connectionId: metaId,
        externalId: 'cmp_c',
        name: 'C',
        objective: 'MESSAGES',
      });
      await insertResultFact({
        connectionId: metaId,
        level: 'adset',
        adset: 'set_c',
        campaign: 'cmp_c',
        spend: '10.000000',
        messagingConversations: '4',
      });
      // D: lead goal — only the leads count, not the conversations beside them.
      await insertCampaignEntity({
        connectionId: metaId,
        externalId: 'cmp_d',
        name: 'D',
        objective: 'OUTCOME_LEADS',
      });
      await insertAdsetEntity({
        connectionId: metaId,
        externalId: 'set_d',
        campaignExternalId: 'cmp_d',
        name: 'D1',
        optimizationGoal: 'LEAD_GENERATION',
      });
      await insertResultFact({
        connectionId: metaId,
        level: 'adset',
        adset: 'set_d',
        campaign: 'cmp_d',
        spend: '20.000000',
        leads: '3',
        messagingConversations: '5',
      });
      // The account row Meta reports, with no conversions at all.
      await insertResultFact({
        connectionId: metaId,
        level: 'account',
        spend: '110.000000',
        leads: '4',
        messagingConversations: '17',
      });

      await insertResultFact({
        connectionId: googleId,
        provider: 'google_ads',
        level: 'account',
        spend: '40.000000',
        conversions: '8.000000',
      });

      // Campaign rows come from the campaign facts; the results from the ad sets.
      for (const id of ['cmp_a', 'cmp_b', 'cmp_c', 'cmp_d'])
        await insertCampaignFact({
          connectionId: metaId,
          campaignExternalId: id,
          metricDate: day,
        });

      // AR-12 — ads: one under set_a (goal CONVERSATIONS) through the mirror,
      // one unmirrored ad of campaign D (objective OUTCOME_LEADS).
      await queryRunner.query(`
        INSERT INTO "social_ad_entities"
          ("tenant_id", "workspace_id", "connection_id", "provider",
           "entity_level", "external_id", "parent_external_id",
           "campaign_external_id", "name", "status", "effective_status")
        VALUES ('${tenantId}', '${workspaceId}', '${metaId}', 'meta_ads',
                'ad', 'ad_a', 'set_a', 'cmp_a', 'Ad A', 'ACTIVE', 'ACTIVE')
      `);
      await insertResultFact({
        connectionId: metaId,
        level: 'ad',
        adset: 'ad_a',
        campaign: 'cmp_a',
        spend: '12.000000',
        leads: '1',
        messagingConversations: '3',
      });
      await insertResultFact({
        connectionId: metaId,
        level: 'ad',
        adset: 'ad_d',
        campaign: 'cmp_d',
        spend: '8.000000',
        leads: '2',
        messagingConversations: '5',
      });
    });

    it('counts each ad set by its own goal on the overview', async () => {
      const result = await service.overview({
        ...scope,
        connectionId: metaId,
        since: day,
        until: day,
      });

      // 6 conversations (A) + 4 conversations (C) + 3 leads (D).
      expect(result.current.results).toBe('13.000000');
      // (30 + 10 + 20) / 13: the awareness spend is not in it.
      expect(result.current.costPerResult).toBe('4.615385');
      expect(result.current.conversions).toBe('0.000000');
      expect(result.current.leads).toBe('4');
      // The day before has no ad-set facts: no result, not a zero.
      expect(result.previous.results).toBeNull();
      expect(result.previous.costPerResult).toBeNull();
    });

    it('reports the results of each campaign', async () => {
      const result = await service.campaigns({
        ...scope,
        connectionId: metaId,
        since: day,
        until: day,
      });
      const rows = new Map(result.items.map((item) => [item.externalId, item]));

      expect(rows.get('cmp_a')?.results).toBe('6.000000');
      expect(rows.get('cmp_a')?.costPerResult).toBe('5.000000');
      expect(rows.get('cmp_b')?.results).toBeNull();
      expect(rows.get('cmp_c')?.results).toBe('4.000000');
      expect(rows.get('cmp_d')?.results).toBe('3.000000');
    });

    it('keeps conversions as the result of other providers', async () => {
      const result = await service.overview({
        ...scope,
        connectionId: googleId,
        since: day,
        until: day,
      });

      expect(result.current.results).toBe('8.000000');
      expect(result.current.costPerResult).toBe('5.000000');
    });

    it('puts the results on each day of the series (AR-12)', async () => {
      const account = await service.timeseries({
        ...scope,
        connectionId: metaId,
        since: '2027-03-09',
        until: day,
      });
      const [before, point] = account.points;

      expect(point.results).toBe('13.000000');
      expect(point.costPerResult).toBe('4.615385');
      expect(before.results).toBeNull();

      const campaign = await service.timeseries({
        ...scope,
        connectionId: metaId,
        since: day,
        until: day,
        campaignExternalId: 'cmp_d',
      });
      expect(campaign.points[0].results).toBe('3.000000');
      expect(campaign.points[0].costPerResult).toBe('6.666667');
    });

    it('reports the results of each ad set and ranks them (AR-12)', async () => {
      const result = await service.adSets({
        ...scope,
        connectionId: metaId,
        since: day,
        until: day,
        sort: 'conversions',
        direction: 'desc',
      });

      // Raw conversions are all zero; the order is the results', null last.
      expect(
        result.items.map((item) => [item.externalId, item.results]),
      ).toEqual([
        ['set_a', '6.000000'],
        ['set_c', '4.000000'],
        ['set_d', '3.000000'],
        ['set_b', null],
      ]);
    });

    it("counts each ad by its ad set's goal (AR-12)", async () => {
      const result = await service.ads({
        ...scope,
        connectionId: metaId,
        since: day,
        until: day,
      });
      const rows = new Map(result.items.map((item) => [item.externalId, item]));

      // Through the mirror: set_a optimizes for conversations.
      expect(rows.get('ad_a')?.results).toBe('3.000000');
      expect(rows.get('ad_a')?.costPerResult).toBe('4.000000');
      // Unmirrored: campaign D's objective, the leads.
      expect(rows.get('ad_d')?.results).toBe('2.000000');
    });

    /**
     * AR-13 — every kind on the rows, named; only the lead kinds on the
     * cards. Its own connection, so the totals above stay as they are.
     */
    describe('kinds of result (AR-13)', () => {
      const kindsId = randomUUID();

      beforeAll(async () => {
        await queryRunner.query(`
          INSERT INTO "social_ad_account_connections"
            ("id", "tenant_id", "workspace_id", "provider", "external_account_id",
             "timezone", "currency")
          VALUES ('${kindsId}', '${tenantId}', '${workspaceId}', 'meta_ads',
                  'act_results_kinds', 'America/Sao_Paulo', 'BRL')
        `);
        // V: one ThruPlay ad set and one conversations ad set — "mixed".
        await insertCampaignEntity({
          connectionId: kindsId,
          externalId: 'cmp_v',
          name: 'V',
          objective: 'OUTCOME_ENGAGEMENT',
        });
        await insertAdsetEntity({
          connectionId: kindsId,
          externalId: 'set_v1',
          campaignExternalId: 'cmp_v',
          name: 'V1',
          optimizationGoal: 'THRUPLAY',
        });
        await insertAdsetEntity({
          connectionId: kindsId,
          externalId: 'set_v2',
          campaignExternalId: 'cmp_v',
          name: 'V2',
          optimizationGoal: 'CONVERSATIONS',
        });
        await insertResultFact({
          connectionId: kindsId,
          level: 'adset',
          adset: 'set_v1',
          campaign: 'cmp_v',
          spend: '40.000000',
          thruplays: '900',
          messagingConversations: '1',
        });
        await insertResultFact({
          connectionId: kindsId,
          level: 'adset',
          adset: 'set_v2',
          campaign: 'cmp_v',
          spend: '20.000000',
          messagingConversations: '5',
        });
        // W: post engagement, read from the action counts.
        await insertCampaignEntity({
          connectionId: kindsId,
          externalId: 'cmp_w',
          name: 'W',
          objective: 'OUTCOME_ENGAGEMENT',
        });
        await insertAdsetEntity({
          connectionId: kindsId,
          externalId: 'set_w',
          campaignExternalId: 'cmp_w',
          name: 'W1',
          optimizationGoal: 'POST_ENGAGEMENT',
        });
        await insertResultFact({
          connectionId: kindsId,
          level: 'adset',
          adset: 'set_w',
          campaign: 'cmp_w',
          spend: '25.000000',
          actions: { post_engagement: '625.000000', video_view: '612.000000' },
        });
        // L: traffic — a result on its row, not a lead on the cards.
        await insertCampaignEntity({
          connectionId: kindsId,
          externalId: 'cmp_l',
          name: 'L',
          objective: 'OUTCOME_TRAFFIC',
        });
        await insertAdsetEntity({
          connectionId: kindsId,
          externalId: 'set_l',
          campaignExternalId: 'cmp_l',
          name: 'L1',
          optimizationGoal: 'LINK_CLICKS',
        });
        await insertResultFact({
          connectionId: kindsId,
          level: 'adset',
          adset: 'set_l',
          campaign: 'cmp_l',
          spend: '10.000000',
          linkClicks: '50',
        });
        await insertResultFact({
          connectionId: kindsId,
          level: 'account',
          adset: 'act_results_kinds',
          spend: '95.000000',
        });
        for (const id of ['cmp_v', 'cmp_w', 'cmp_l'])
          await insertCampaignFact({
            connectionId: kindsId,
            campaignExternalId: id,
            metricDate: day,
          });
      });

      it('adds up only the lead kinds on the overview and the series', async () => {
        const overview = await service.overview({
          ...scope,
          connectionId: kindsId,
          since: day,
          until: day,
        });
        // Only set_v2's 5 conversations, at its own 20.
        expect(overview.current.results).toBe('5.000000');
        expect(overview.current.costPerResult).toBe('4.000000');

        const series = await service.timeseries({
          ...scope,
          connectionId: kindsId,
          since: day,
          until: day,
        });
        expect(series.points[0].results).toBe('5.000000');
      });

      it('names the kind of each ad set and campaign', async () => {
        const sets = await service.adSets({
          ...scope,
          connectionId: kindsId,
          since: day,
          until: day,
        });
        const set = new Map(sets.items.map((item) => [item.externalId, item]));
        expect(set.get('set_v1')).toMatchObject({
          results: '900.000000',
          costPerResult: '0.044444',
          resultType: 'thruplays',
        });
        expect(set.get('set_v2')?.resultType).toBe('messaging_conversations');
        expect(set.get('set_w')).toMatchObject({
          results: '625.000000',
          costPerResult: '0.040000',
          resultType: 'post_engagement',
        });
        expect(set.get('set_l')).toMatchObject({
          results: '50.000000',
          resultType: 'link_clicks',
        });

        const campaigns = await service.campaigns({
          ...scope,
          connectionId: kindsId,
          since: day,
          until: day,
        });
        const campaign = new Map(
          campaigns.items.map((item) => [item.externalId, item]),
        );
        // Two kinds: no number, like Ads Manager.
        expect(campaign.get('cmp_v')).toMatchObject({
          results: null,
          costPerResult: null,
          resultType: 'mixed',
        });
        expect(campaign.get('cmp_w')?.resultType).toBe('post_engagement');
      });
    });
  });
});

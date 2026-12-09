import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { currentDayIn, currentHourIn, shiftDay } from '../sync/insights-window';
import { SocialAdBreakdownConfigService } from './social-ad-breakdown-config.service';
import { SocialAdBreakdownSyncService } from './social-ad-breakdown-sync.service';
import {
  SocialAdConnectionService,
  type SocialAdSchedulableConnection,
} from './social-ad-connection.service';

/**
 * The account's local hour after which its previous day is worth reading.
 *
 * Six: after the daily insights sync (04:00) and the period-reach prewarm
 * (05:00). The three spend the same business quota, so they are staggered.
 */
const LOCAL_START_HOUR = 6;

/**
 * Trailing window re-read each day, ending on the account's yesterday.
 *
 * Re-reading the tail rather than only yesterday is what makes the first pass
 * double as the backfill and lets late attribution corrections land. Bounded by
 * `MAX_INSIGHTS_WINDOW_DAYS` (90); 30 matches the dashboard's default range.
 */
const WINDOW_DAYS = 30;

/**
 * Ingests Meta Ads breakdowns (age/gender, device, placement, hour) every day.
 *
 * ## Why this exists
 *
 * `SocialAdBreakdownSyncService.syncBreakdowns` was only reachable through a
 * manual endpoint, and nothing called it. With `SOCIAL_ADS_BREAKDOWNS_ENABLED`
 * on, `social_ad_breakdown_daily` still stayed empty for every account nobody
 * had pressed the button for, and every breakdown chart showed
 * "métrica ainda não disponível".
 *
 * Its own scheduler, not a `SocialAdSyncSegment`, for the reasons
 * `SocialAdReachPeriodScheduler` documents: that union is the run log's stored
 * contract, and a failure here must not interrupt the sync that pays for the
 * product.
 *
 * ## Idempotence
 *
 * Writes are upserts, so a repeated pass is harmless to the data and only costs
 * quota. To keep the hourly tick from re-reading all day, each connection is
 * remembered per account-local day after a pass that did not throw. The memory
 * is process-local: a restart costs at most one extra pass per connection. A
 * pass that throws is *not* remembered, so the next tick retries, which is also
 * the natural backoff for a rate-limited account.
 */
@Injectable()
export class SocialAdBreakdownScheduler {
  private readonly logger = new Logger(SocialAdBreakdownScheduler.name);

  /** connectionId → account-local day on which a pass last completed. */
  private readonly lastPassDay = new Map<string, string>();

  constructor(
    private readonly config: SocialAdBreakdownConfigService,
    private readonly connectionService: SocialAdConnectionService,
    private readonly breakdownSync: SocialAdBreakdownSyncService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async tick(): Promise<void> {
    // Before listing: a deployment with the gate closed must not read the
    // connection table, nor log a failure per account, for a switch nobody
    // turned on.
    if (!this.config.enabled) return;

    try {
      await this.syncDue();
    } catch (error) {
      // Swallowed on purpose: never an unhandled rejection. Name only — a driver
      // error's message can carry statement fragments.
      this.logger.error(
        `Social ad breakdown scheduling failed: ${
          error instanceof Error ? error.name : 'unknown'
        }`,
      );
    }
  }

  /** Ingests every Meta connection whose local morning has arrived. */
  async syncDue(now: Date = new Date()): Promise<number> {
    const connections = await this.connectionService.listSchedulable([
      'meta_ads',
    ]);

    let synced = 0;

    for (const connection of connections) {
      const today = currentDayIn(connection.timezone, now);

      if (!this.isDue(connection, now, today)) continue;

      const until = shiftDay(today, -1);

      try {
        await this.breakdownSync.syncBreakdowns({
          tenantId: connection.tenantId,
          workspaceId: connection.workspaceId,
          agencyClientId: connection.agencyClientId,
          companyContextId: connection.companyContextId ?? null,
          connectionId: connection.connectionId,
          since: shiftDay(until, -(WINDOW_DAYS - 1)),
          until,
        });

        this.lastPassDay.set(connection.connectionId, today);
        synced += 1;
      } catch (error) {
        // One account's failure is not the tick's: an expired token must not
        // stop every other account from being read.
        this.logger.error(
          `Social ad breakdown sync failed for ${connection.connectionId}: ${
            error instanceof Error ? error.name : 'unknown'
          }`,
        );
      }
    }

    return synced;
  }

  private isDue(
    connection: SocialAdSchedulableConnection,
    now: Date,
    today: string,
  ): boolean {
    return (
      currentHourIn(connection.timezone, now) >= LOCAL_START_HOUR &&
      this.lastPassDay.get(connection.connectionId) !== today
    );
  }
}

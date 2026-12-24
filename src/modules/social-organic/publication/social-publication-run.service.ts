import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, LessThan, Repository } from 'typeorm';
import {
  SocialPublicationEntity,
  SocialPublicationFailureReason,
} from './entities/social-publication.entity';
import { SocialPublicationNotificationPublisher } from './social-publication-notification.publisher';

const AGENCY_CONNECTION = 'agency';

export const SOCIAL_PUBLICATION_LEASE_MS = 10 * 60_000;

export type SocialPublicationExternalIdentity = {
  publishedAt: Date;
  externalPublicationId: string | null;
  externalPermalink: string | null;
  providerMetadata?: Record<string, unknown>;
};

export type SocialPublicationProcessingIdentity = {
  outcome: 'processing';
  externalPublicationId: string;
  providerMetadata?: Record<string, unknown>;
};

export type SocialPublicationExistenceCheckResult =
  | ({ outcome: 'published' } & SocialPublicationExternalIdentity)
  | { outcome: 'absent' }
  | { outcome: 'unsafe_to_retry' };

/** Provider-aware safety hook; adapters implement this in a later task. */
export interface SocialPublicationExistenceChecker {
  checkExisting(
    publication: SocialPublicationEntity,
  ): Promise<SocialPublicationExistenceCheckResult>;
}

export type SocialPublicationRecoverySummary = {
  published: number;
  requeued: number;
  failed: number;
  skipped: number;
};

/**
 * Rows returned by TypeORM's Postgres driver.
 *
 * SELECT returns `rows`; UPDATE ... RETURNING returns `[rows, rowCount]`.
 */
/**
 * CTE fragment run in the same statement that marks a publication live: the
 * Planner item becomes `posted` (terminal; see the Planner status rules).
 * Expects a preceding `published` CTE returning `content_item_id`.
 */
const MARK_CONTENT_POSTED = `posted AS (
         UPDATE social_content_items
            SET planning_status = 'posted',
                updated_at = now()
          WHERE id IN (SELECT content_item_id FROM published)
            AND planning_status <> 'posted'
       )`;

/** A schedule later than this is held for an explicit operator decision. */
export const MAX_RELEASE_LATENESS_MS = 60 * 60_000;

function returnedRows<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];

  const [first] = result as unknown[];
  return Array.isArray(first) ? (first as T[]) : (result as T[]);
}

/** All publication queue writes live here so lease ownership is never optional. */
@Injectable()
export class SocialPublicationRunService {
  private readonly logger = new Logger(SocialPublicationRunService.name);

  constructor(
    @InjectRepository(SocialPublicationEntity, AGENCY_CONNECTION)
    private readonly publicationsRepository: Repository<SocialPublicationEntity>,
    @InjectDataSource(AGENCY_CONNECTION)
    private readonly dataSource: DataSource,
    private readonly notificationPublisher?: SocialPublicationNotificationPublisher,
  ) {}

  /**
   * Moves due Lyra-owned schedules into the worker queue.
   *
   * Recovery protection: a schedule is NOT released while its channel is
   * offline (asset not active/publishable, or observed `unhealthy`), and a
   * schedule that missed its time by more than `MAX_RELEASE_LATENESS_MS` is
   * never released on its own. Both stay `scheduled`, visible in the Planner,
   * and need an explicit `publishNow` or `reschedule`. Without this, a
   * reconnect would fire every held post at once, hours late.
   * A schedule created with a time already in the past (`scheduled_at <
   * created_at`) keeps the documented "publish at the next tick" behavior.
   */
  async releaseScheduled(
    input: {
      now?: Date;
      limit?: number;
      maxLatenessMs?: number;
    } = {},
  ): Promise<number> {
    const now = input.now ?? new Date();
    const lateCutoff = new Date(
      now.getTime() - (input.maxLatenessMs ?? MAX_RELEASE_LATENESS_MS),
    );
    const limit = Math.max(1, Math.trunc(input.limit ?? 100));
    /**
     * An item the operator marked `cancelled` in the Planner must not go out:
     * its due schedules are cancelled instead of released.
     */
    await this.dataSource.query(
      `UPDATE social_publications AS publication
          SET status = 'cancelled',
              cancelled_at = now(),
              updated_at = now()
         FROM social_content_items AS item
        WHERE publication.content_item_id = item.id
          AND item.planning_status = 'cancelled'
          AND publication.status = 'scheduled'
          AND publication.scheduled_at <= $1`,
      [now],
    );
    const result: unknown = await this.dataSource.query(
      `WITH due AS (
         SELECT publication.id
           FROM social_publications AS publication
           JOIN social_organic_assets AS asset
             ON asset.id = publication.asset_id
          WHERE publication.status = 'scheduled'
            AND publication.scheduled_at <= $1
            AND (publication.scheduled_at >= $3
                 OR publication.scheduled_at < publication.created_at)
            AND asset.status = 'active'
            AND asset.is_publish_enabled = true
            AND (asset.last_health_status IS NULL
                 OR asset.last_health_status <> 'unhealthy')
          ORDER BY publication.scheduled_at, publication.created_at
          FOR UPDATE OF publication SKIP LOCKED
          LIMIT $2
       )
       UPDATE social_publications AS publication
          SET status = 'queued',
              available_at = $1,
              updated_at = now()
         FROM due
        WHERE publication.id = due.id
          AND publication.status = 'scheduled'
       RETURNING publication.id`,
      [now, limit, lateCutoff],
    );

    return returnedRows(result).length;
  }

  /**
   * Claims due rows in disjoint batches across workers.
   *
   * `MA4` hold: a row whose asset is `last_health_status = 'unhealthy'` is
   * never claimed here — it stays `queued`/`processing` untouched rather
   * than moving to `failed`, so the hold is naturally reversible the moment
   * a later health check reports `healthy`/`degraded` again. `NULL` (never
   * checked yet) does not block; only an observed `unhealthy` does.
   *
   * The same hold applies when the asset is no longer `active` (revoked,
   * permission lost, archived — e.g. a voluntary disconnect that preserved
   * its schedules) or has publishing disabled. This is the same eligibility
   * `releaseScheduled` uses, re-checked at claim time because the asset can
   * change between release and claim. A held row is left untouched (no
   * attempt, no `failed`) and is claimed once the asset is eligible again.
   *
   * `FOR SHARE OF asset SKIP LOCKED` closes the race with a disconnect: the
   * disconnect locks the asset row before revoking it, so a row whose asset
   * is being changed right now is skipped for this tick (never waited on, so
   * the queue cannot stall), and an asset cannot be revoked between this
   * check and the lease. Shared locks do not conflict with each other, so
   * workers and other assets are unaffected.
   */
  async claim(input: {
    workerId: string;
    limit: number;
    now?: Date;
  }): Promise<SocialPublicationEntity[]> {
    const now = input.now ?? new Date();
    const limit = Math.max(1, Math.trunc(input.limit));

    const ids = await this.dataSource.transaction(async (manager) => {
      const rows = await manager.query<{ id: string }[]>(
        `SELECT publication.id
           FROM social_publications AS publication
           JOIN social_organic_assets AS asset
             ON asset.id = publication.asset_id
          WHERE (publication.status = 'queued'
                 OR (publication.status = 'processing' AND publication.locked_by IS NULL))
            AND publication.available_at <= $1
            AND asset.status = 'active'
            AND asset.is_publish_enabled = true
            AND (asset.last_health_status IS NULL
                 OR asset.last_health_status <> 'unhealthy')
          ORDER BY publication.available_at, publication.created_at
          FOR UPDATE OF publication SKIP LOCKED
          FOR SHARE OF asset SKIP LOCKED
          LIMIT $2`,
        [now, limit],
      );

      if (rows.length === 0) return [];

      const result: unknown = await manager.query(
        `UPDATE social_publications
            SET status = 'processing',
                locked_at = $2,
                locked_by = $3,
                attempts = attempts + 1,
                updated_at = now()
          WHERE id = ANY($1::uuid[])
            AND (status = 'queued'
                 OR (status = 'processing' AND locked_by IS NULL))
          RETURNING id`,
        [rows.map((row) => row.id), now, input.workerId],
      );

      return returnedRows<{ id: string }>(result).map((row) => row.id);
    });

    if (ids.length === 0) return [];

    return this.publicationsRepository.find({
      where: ids.map((id) => ({ id })),
    });
  }

  async markPublished(input: {
    publicationId: string;
    lockedBy: string;
    identity: SocialPublicationExternalIdentity;
  }): Promise<boolean> {
    const result: unknown = await this.dataSource.query(
      `WITH published AS (
         UPDATE social_publications
            SET status = 'published',
                published_at = $3,
                external_publication_id = $4,
                external_permalink = $5,
                provider_metadata = $6::jsonb,
                last_error_code = NULL,
                failure_reason = NULL,
                locked_at = NULL,
                locked_by = NULL,
                updated_at = now()
          WHERE id = $1
            AND status = 'processing'
            AND locked_by = $2
          RETURNING id, content_item_id
       ), ${MARK_CONTENT_POSTED}
       SELECT id FROM published`,
      [
        input.publicationId,
        input.lockedBy,
        input.identity.publishedAt,
        input.identity.externalPublicationId,
        input.identity.externalPermalink,
        JSON.stringify(input.identity.providerMetadata ?? {}),
      ],
    );

    return returnedRows(result).length > 0;
  }

  /** Persists a provider container and releases it for a later reconcile poll. */
  async markProcessing(input: {
    publicationId: string;
    lockedBy: string;
    externalPublicationId: string;
    providerMetadata?: Record<string, unknown>;
    availableAt: Date;
  }): Promise<boolean> {
    const result: unknown = await this.dataSource.query(
      `UPDATE social_publications
          SET status = 'processing',
              external_publication_id = $3,
              provider_metadata = $4::jsonb,
              available_at = $5,
              last_error_code = NULL,
              failure_reason = NULL,
              locked_at = NULL,
              locked_by = NULL,
              updated_at = now()
        WHERE id = $1
          AND status = 'processing'
          AND locked_by = $2
        RETURNING id`,
      [
        input.publicationId,
        input.lockedBy,
        input.externalPublicationId,
        JSON.stringify(input.providerMetadata ?? {}),
        input.availableAt,
      ],
    );

    return returnedRows(result).length > 0;
  }

  async markFailed(input: {
    publicationId: string;
    lockedBy: string;
    reason: SocialPublicationFailureReason;
    errorCode: string;
  }): Promise<boolean> {
    return this.finishFailure(input);
  }

  async reschedule(input: {
    publicationId: string;
    lockedBy: string;
    reason: SocialPublicationFailureReason;
    errorCode: string;
    availableAt: Date;
  }): Promise<boolean> {
    const result: unknown = await this.dataSource.query(
      `UPDATE social_publications
          SET status = 'queued',
              available_at = $3,
              last_error_code = $4,
              failure_reason = $5,
              locked_at = NULL,
              locked_by = NULL,
              updated_at = now()
        WHERE id = $1
          AND status = 'processing'
          AND locked_by = $2
        RETURNING id`,
      [
        input.publicationId,
        input.lockedBy,
        input.availableAt,
        input.errorCode,
        input.reason,
      ],
    );

    return returnedRows(result).length > 0;
  }

  /**
   * Checks the provider before touching every stale lease. A missing or
   * inconclusive check fails closed and never makes the row publishable again.
   */
  async recoverStale(input: {
    checker: SocialPublicationExistenceChecker;
    now?: Date;
    leaseMs?: number;
    limit?: number;
  }): Promise<SocialPublicationRecoverySummary> {
    const now = input.now ?? new Date();
    const expiredBefore = new Date(
      now.getTime() - (input.leaseMs ?? SOCIAL_PUBLICATION_LEASE_MS),
    );
    const stale = await this.publicationsRepository.find({
      where: { status: 'processing', lockedAt: LessThan(expiredBefore) },
      order: { lockedAt: 'ASC' },
      take: Math.max(1, Math.trunc(input.limit ?? 20)),
    });
    const summary: SocialPublicationRecoverySummary = {
      published: 0,
      requeued: 0,
      failed: 0,
      skipped: 0,
    };

    for (const publication of stale) {
      if (!publication.lockedBy || !publication.lockedAt) {
        summary.skipped += 1;
        continue;
      }

      let check: SocialPublicationExistenceCheckResult;

      try {
        check = await input.checker.checkExisting(publication);
      } catch {
        summary.skipped += 1;
        continue;
      }

      if (check.outcome === 'published') {
        if (
          await this.finishRecoveredPublished(
            publication,
            check,
            publication.lockedBy,
          )
        ) {
          summary.published += 1;
        } else {
          summary.skipped += 1;
        }
        continue;
      }

      if (
        check.outcome === 'absent' &&
        publication.attempts < publication.maxAttempts
      ) {
        if (
          await this.requeueRecovered(publication, publication.lockedBy, now)
        ) {
          summary.requeued += 1;
        } else {
          summary.skipped += 1;
        }
        continue;
      }

      if (
        await this.finishFailure({
          publicationId: publication.id,
          lockedBy: publication.lockedBy,
          reason: 'unknown',
          errorCode:
            check.outcome === 'unsafe_to_retry'
              ? 'retry_safety_unavailable'
              : 'lease_attempts_exhausted',
          expectedLockedAt: publication.lockedAt,
        })
      ) {
        summary.failed += 1;
      } else {
        summary.skipped += 1;
      }
    }

    if (summary.published + summary.requeued + summary.failed > 0) {
      this.logger.warn(
        `Recovered stale Social publications: ${JSON.stringify(summary)}`,
      );
    }

    return summary;
  }

  private async requeueRecovered(
    publication: SocialPublicationEntity,
    lockedBy: string,
    now: Date,
  ): Promise<boolean> {
    const result: unknown = await this.dataSource.query(
      `UPDATE social_publications
          SET status = 'queued',
              available_at = $4,
              last_error_code = 'lease_expired',
              failure_reason = 'unknown',
              locked_at = NULL,
              locked_by = NULL,
              updated_at = now()
        WHERE id = $1
          AND status = 'processing'
          AND locked_by = $2
          AND locked_at = $3
        RETURNING id`,
      [publication.id, lockedBy, publication.lockedAt, now],
    );

    return returnedRows(result).length > 0;
  }

  private async finishRecoveredPublished(
    publication: SocialPublicationEntity,
    identity: SocialPublicationExternalIdentity,
    lockedBy: string,
  ): Promise<boolean> {
    const result: unknown = await this.dataSource.query(
      `WITH published AS (
         UPDATE social_publications
            SET status = 'published',
                published_at = $4,
                external_publication_id = $5,
                external_permalink = $6,
                provider_metadata = $7::jsonb,
                last_error_code = NULL,
                failure_reason = NULL,
                locked_at = NULL,
                locked_by = NULL,
                updated_at = now()
          WHERE id = $1
            AND status = 'processing'
            AND locked_by = $2
            AND locked_at = $3
          RETURNING id, content_item_id
       ), ${MARK_CONTENT_POSTED}
       SELECT id FROM published`,
      [
        publication.id,
        lockedBy,
        publication.lockedAt,
        identity.publishedAt,
        identity.externalPublicationId,
        identity.externalPermalink,
        JSON.stringify(identity.providerMetadata ?? {}),
      ],
    );

    return returnedRows(result).length > 0;
  }

  private async finishFailure(input: {
    publicationId: string;
    lockedBy: string;
    reason: SocialPublicationFailureReason;
    errorCode: string;
    expectedLockedAt?: Date;
  }): Promise<boolean> {
    const result: unknown = await this.dataSource.query(
      `UPDATE social_publications
          SET status = 'failed',
              last_error_code = $3,
              failure_reason = $4,
              locked_at = NULL,
              locked_by = NULL,
              updated_at = now()
        WHERE id = $1
          AND status = 'processing'
          AND locked_by = $2
          ${input.expectedLockedAt ? 'AND locked_at = $5' : ''}
        RETURNING id,
                  tenant_id AS "tenantId",
                  workspace_id AS "workspaceId",
                  agency_client_id AS "agencyClientId",
                  content_item_id AS "contentItemId",
                  failure_reason AS "failureReason",
                  idempotency_key AS "idempotencyKey"`,
      [
        input.publicationId,
        input.lockedBy,
        input.errorCode,
        input.reason,
        ...(input.expectedLockedAt ? [input.expectedLockedAt] : []),
      ],
    );

    const failed =
      returnedRows<
        Pick<
          SocialPublicationEntity,
          | 'id'
          | 'tenantId'
          | 'workspaceId'
          | 'agencyClientId'
          | 'contentItemId'
          | 'failureReason'
          | 'idempotencyKey'
        >
      >(result)[0] ?? null;
    if (failed) {
      await this.notificationPublisher?.publishFailure(failed);
      return true;
    }
    return false;
  }
}

import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';
import type {
  SocialOrganicConnectionScope,
  SocialOrganicPublicationCancellationHook,
} from '../connections/social-organic-connection.service';

/**
 * Publications that have not started running: `scheduled` (waiting for its
 * time) and `queued` (released, not yet claimed). `processing` is never
 * touched — it may already be talking to the provider.
 */
const PENDING_STATUSES = ['scheduled', 'queued'];

/**
 * Applies the one explicit choice "disconnect AND cancel the future posts".
 *
 * Runs inside the disconnect transaction, so the asset revocation and the
 * cancellation commit or roll back together. The cancellation is a single
 * guarded UPDATE: a row the scheduler/worker moved to `processing` in the
 * meantime no longer matches and keeps running, and rows a concurrent
 * scheduler tick holds are waited for and re-checked, never skipped.
 * Calling it again finds nothing left and returns 0.
 */
@Injectable()
export class SocialPublicationDisconnectCancellation implements SocialOrganicPublicationCancellationHook {
  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
  ) {}

  async cancelForAssets(input: {
    manager: EntityManager;
    scope: SocialOrganicConnectionScope;
    assetIds: readonly string[];
    reason: 'connection_disconnected';
    actorUserId?: string | null;
  }): Promise<number> {
    if (input.assetIds.length === 0) return 0;
    const rows: unknown = await input.manager.query(
      `UPDATE social_publications
          SET status = 'cancelled',
              cancelled_at = now(),
              cancelled_by_id = $5,
              updated_at = now()
        WHERE tenant_id = $1
          AND workspace_id = $2
          AND agency_client_id IS NOT DISTINCT FROM $3
          AND asset_id = ANY($4::uuid[])
          AND status = ANY($6::text[])
        RETURNING id`,
      [
        input.scope.tenantId,
        input.scope.workspaceId,
        input.scope.agencyClientId,
        [...input.assetIds],
        input.actorUserId ?? null,
        PENDING_STATUSES,
      ],
    );
    return countRows(rows);
  }

  async countPendingByAsset(input: {
    manager?: EntityManager;
    scope: SocialOrganicConnectionScope;
    assetIds: readonly string[];
  }): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (input.assetIds.length === 0) return counts;
    const rows: Array<{ assetId: string; total: number }> = await (
      input.manager ?? this.dataSource
    ).query(
      `SELECT asset_id AS "assetId", count(*)::int AS "total"
         FROM social_publications
        WHERE tenant_id = $1
          AND workspace_id = $2
          AND agency_client_id IS NOT DISTINCT FROM $3
          AND asset_id = ANY($4::uuid[])
          AND status = ANY($5::text[])
        GROUP BY asset_id`,
      [
        input.scope.tenantId,
        input.scope.workspaceId,
        input.scope.agencyClientId,
        [...input.assetIds],
        PENDING_STATUSES,
      ],
    );
    for (const row of rows) counts.set(row.assetId, Number(row.total));
    return counts;
  }
}

/** `UPDATE ... RETURNING` is `[rows, affected]` on pg through TypeORM. */
function countRows(result: unknown): number {
  if (!Array.isArray(result)) return 0;
  const [first] = result as unknown[];
  return Array.isArray(first) ? first.length : result.length;
}

import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { FilesService } from '../../../common/files/files.service';
import {
  SENSITIVE_BUSINESS_MODES,
  sensitiveMediaRetentionDays,
} from '../../platform-privacy/privacy-core/privacy-sensitive-data';

const BATCH_SIZE = 100;
const MAX_BATCHES_PER_RUN = 10;

type ExpiringAsset = { id: string; object_key: string };

/**
 * LGPD — erases the media received in conversations of a company whose
 * Business Mode handles sensitive data (privacy-core
 * `SENSITIVE_DATA_BY_BUSINESS_MODE`), once it is older than
 * `sensitiveMediaRetentionDays()` counted from its arrival.
 *
 * The company's mode comes from `leadflow_client_settings`: the company's own
 * row, else the Agency Client's legacy row (no company), and the agency row
 * for the agency's own Inbox. The mode the agent runtime stamped on the
 * conversation also counts.
 *
 * Per asset: the storage object goes first; only then the row becomes
 * `expired` (no object key) and its derivatives are deleted. A failed object
 * delete leaves the row `available`, so the next run retries it; a repeated
 * run is harmless (the delete is idempotent, the update is guarded). The
 * message keeps its text; the Inbox shows the file as removed.
 *
 * Like the contribution retention (PRIV-D11), it has no on/off flag: only the
 * period is configurable.
 */
@Injectable()
export class InboxSensitiveMediaRetentionWorker {
  private readonly logger = new Logger(InboxSensitiveMediaRetentionWorker.name);
  private running = false;

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly filesService: FilesService,
  ) {}

  @Interval(60 * 60_000)
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const expired = await this.run();
      if (expired)
        this.logger.log({ event: 'sensitive_media_expired', expired });
    } catch (error) {
      this.logger.warn(
        `Sensitive media retention failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    } finally {
      this.running = false;
    }
  }

  /** One pass; returns how many assets were expired (for the specs). */
  async run(now = new Date()): Promise<number> {
    if (!SENSITIVE_BUSINESS_MODES.length) return 0;
    const cutoff = new Date(
      now.getTime() - sensitiveMediaRetentionDays() * 24 * 60 * 60_000,
    );
    let expired = 0;
    const failed = new Set<string>();
    for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
      const assets = await this.findExpiring(cutoff, [...failed]);
      for (const asset of assets) {
        if (await this.expire(asset)) expired += 1;
        else failed.add(asset.id);
      }
      if (assets.length < BATCH_SIZE) break;
    }
    return expired;
  }

  private findExpiring(cutoff: Date, skip: string[]) {
    return this.dataSource.query<ExpiringAsset[]>(
      `SELECT a.id, a.object_key
         FROM inbox_media_assets a
         JOIN inbox_conversations c
           ON c.id = a.conversation_id
          AND c.tenant_id = a.tenant_id
          AND c.workspace_id = a.workspace_id
        WHERE a.status = 'available'
          AND a.object_key IS NOT NULL
          AND COALESCE(a.available_at, a.created_at) < $2
          AND NOT (a.id = ANY($3::uuid[]))
          AND (
            c.business_mode = ANY($1::text[])
            OR EXISTS (
              SELECT 1 FROM leadflow_client_settings s
               WHERE s.tenant_id = c.tenant_id
                 AND s.workspace_id = c.workspace_id
                 AND s.business_mode_key = ANY($1::text[])
                 AND (
                   (s.context_type = 'client'
                     AND s.agency_client_id = c.agency_client_id
                     AND (
                       s.company_context_id = c.company_context_id
                       OR (s.company_context_id IS NULL AND NOT EXISTS (
                         SELECT 1 FROM leadflow_client_settings own
                          WHERE own.tenant_id = c.tenant_id
                            AND own.workspace_id = c.workspace_id
                            AND own.context_type = 'client'
                            AND own.agency_client_id = c.agency_client_id
                            AND own.company_context_id = c.company_context_id
                       ))
                     ))
                   OR (s.context_type = 'agency'
                     AND s.agency_client_id IS NULL
                     AND c.agency_client_id IS NULL)
                 )
            )
          )
        ORDER BY COALESCE(a.available_at, a.created_at) ASC
        LIMIT $4`,
      [SENSITIVE_BUSINESS_MODES, cutoff, skip, BATCH_SIZE],
    );
  }

  private async expire(asset: ExpiringAsset): Promise<boolean> {
    try {
      await this.filesService.deleteObject({
        bucket: 'private',
        path: asset.object_key,
      });
    } catch {
      return false;
    }
    await this.dataSource.transaction(async (manager) => {
      const updated: [unknown[], number] = await manager.query(
        `UPDATE inbox_media_assets
            SET status = 'expired',
                object_key = NULL,
                metadata = COALESCE(metadata, '{}'::jsonb)
                  || jsonb_build_object('expiredAt', now(), 'expiredReason', 'sensitive_data_retention'),
                updated_at = now()
          WHERE id = $1 AND status = 'available' AND object_key = $2`,
        [asset.id, asset.object_key],
      );
      if (!updated[1]) return;
      await manager.query(
        `DELETE FROM inbox_media_derivatives WHERE media_asset_id = $1`,
        [asset.id],
      );
    });
    return true;
  }
}

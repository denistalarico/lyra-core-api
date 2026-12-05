import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 2026-12-05 — LGPD: the media received in conversations of a Business Mode
 * that handles sensitive data (Óticas: the prescription) is erased after the
 * retention period (`InboxSensitiveMediaRetentionWorker`). The row stays, so
 * the message still shows that a file was received, with the new status
 * `expired` and no object key. Only the CHECK changes.
 */
export class AllowExpiredInboxMedia1806700000000 implements MigrationInterface {
  name = 'AllowExpiredInboxMedia1806700000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE inbox_media_assets DROP CONSTRAINT IF EXISTS chk_inbox_media_status`,
    );
    await q.query(
      `ALTER TABLE inbox_media_assets ADD CONSTRAINT chk_inbox_media_status
         CHECK (status IN ('pending','processing','available','failed','expired'))`,
    );
  }

  /** Fails while an expired asset exists: erased files cannot come back. */
  async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE inbox_media_assets DROP CONSTRAINT IF EXISTS chk_inbox_media_status`,
    );
    await q.query(
      `ALTER TABLE inbox_media_assets ADD CONSTRAINT chk_inbox_media_status
         CHECK (status IN ('pending','processing','available','failed'))`,
    );
  }
}

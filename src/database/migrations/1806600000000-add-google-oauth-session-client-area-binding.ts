import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 2026-12-05 — Google OAuth from the Client Area. Like the Meta connections
 * (`metadata.clientAreaBinding`), an attempt started by a company Owner keeps
 * the Client Area session that started it, so the callback and the confirm
 * step re-check that live session and Owner before any credential is bound.
 */
export class AddGoogleOAuthSessionClientAreaBinding1806600000000 implements MigrationInterface {
  name = 'AddGoogleOAuthSessionClientAreaBinding1806600000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE social_google_oauth_sessions ADD COLUMN IF NOT EXISTS client_area_binding jsonb NULL`,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE social_google_oauth_sessions DROP COLUMN IF EXISTS client_area_binding`,
    );
  }
}

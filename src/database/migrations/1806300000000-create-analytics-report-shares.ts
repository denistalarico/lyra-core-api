import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * AR-2 — public link of an emitted Analytics report (D-AR-9, D-AR-10).
 *
 * `analytics_report_shares` serves both products (`product` + `report_id`
 * point at `social_analytics_reports` or `leadflow_analytics_reports`, so no
 * FK). Only `sha256(token)` is stored: the token itself is shown once, at
 * creation. `company_name` freezes the client's name at share time (the
 * public page has no request context to read it from).
 *
 * `html_storage_key` keeps, next to the PDF, the exact HTML the PDF was
 * printed from: the public page shows it in a sandboxed iframe.
 *
 * Additive and idempotent (the PostgreSQL spec runs it more than once).
 */
export class CreateAnalyticsReportShares1806300000000 implements MigrationInterface {
  name = 'CreateAnalyticsReportShares1806300000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE IF NOT EXISTS analytics_report_shares (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      workspace_id uuid NOT NULL,
      agency_client_id uuid NULL,
      company_context_id uuid NULL,
      product varchar(16) NOT NULL,
      report_id uuid NOT NULL,
      token_hash char(64) NOT NULL,
      company_name varchar(160) NULL,
      created_by_id uuid NULL,
      client_area_user_id uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      revoked_at timestamptz NULL,
      expires_at timestamptz NULL,
      last_accessed_at timestamptz NULL,
      access_count integer NOT NULL DEFAULT 0,
      CONSTRAINT "UQ_analytics_report_shares_token_hash" UNIQUE (token_hash),
      CONSTRAINT "CK_analytics_report_shares_product" CHECK (product IN ('social','leadflow'))
    )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_analytics_report_shares_report" ON analytics_report_shares (product, report_id)`,
    );
    for (const table of [
      'social_analytics_reports',
      'leadflow_analytics_reports',
    ])
      await q.query(
        `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS html_storage_key text NULL`,
      );
  }

  async down(q: QueryRunner): Promise<void> {
    for (const table of [
      'leadflow_analytics_reports',
      'social_analytics_reports',
    ])
      await q.query(
        `ALTER TABLE ${table} DROP COLUMN IF EXISTS html_storage_key`,
      );
    await q.query(`DROP TABLE IF EXISTS analytics_report_shares`);
  }
}

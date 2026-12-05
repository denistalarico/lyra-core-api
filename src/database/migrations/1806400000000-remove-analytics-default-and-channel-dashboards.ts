import type { MigrationInterface, QueryRunner } from 'typeorm';

const PRODUCTS = ['social', 'leadflow'] as const;

/**
 * AR-10 (D-AR-12) — removes the editable Visão Geral and the channel tabs of
 * Analytics. The Dashboard is now code, and only reports stay as rows.
 *
 * Each removed row is copied first to `*_dashboards_backup_1806400000000`:
 *  - the copy keeps `agency_client_id`, so the permanent deletion of a client
 *    (schema-driven purge) takes its backup rows too;
 *  - AI insight cards are left out of the copy: they are frozen readings of
 *    the numbers, and the YouTube retention that removes them from the live
 *    table does not know about the backup.
 *
 * Issued PDFs stay; the ones that came from a removed row lose `dashboard_id`.
 */
export class RemoveAnalyticsDefaultAndChannelDashboards1806400000000 implements MigrationInterface {
  name = 'RemoveAnalyticsDefaultAndChannelDashboards1806400000000';

  async up(q: QueryRunner): Promise<void> {
    for (const product of PRODUCTS) {
      const table = `${product}_analytics_dashboards`;
      const backup = `${table}_backup_1806400000000`;
      const removed = `SELECT id FROM ${table} WHERE is_default OR channel_key IS NOT NULL`;

      await q.query(`CREATE TABLE IF NOT EXISTS ${backup} (LIKE ${table})`);
      await q.query(
        `INSERT INTO ${backup}
         SELECT d.* FROM ${table} d
          WHERE d.id IN (${removed})
            AND NOT EXISTS (SELECT 1 FROM ${backup} b WHERE b.id = d.id)`,
      );
      await q.query(
        `UPDATE ${backup} b
            SET layout = jsonb_set(b.layout, '{sections}', (
              SELECT COALESCE(jsonb_agg(
                       CASE WHEN jsonb_typeof(s.section->'cards') = 'array'
                         THEN jsonb_set(s.section, '{cards}', (
                           SELECT COALESCE(jsonb_agg(c.card ORDER BY c.ord), '[]'::jsonb)
                             FROM jsonb_array_elements(s.section->'cards')
                                  WITH ORDINALITY AS c(card, ord)
                            WHERE c.card->>'kind' IS DISTINCT FROM 'insight'))
                         ELSE s.section END
                       ORDER BY s.ord), '[]'::jsonb)
                FROM jsonb_array_elements(b.layout->'sections')
                     WITH ORDINALITY AS s(section, ord)))
          WHERE jsonb_typeof(b.layout->'sections') = 'array'`,
      );
      await q.query(
        `UPDATE ${product}_analytics_reports
            SET dashboard_id = NULL
          WHERE dashboard_id IN (${removed})`,
      );
      await q.query(
        `DELETE FROM ${table} WHERE is_default OR channel_key IS NOT NULL`,
      );
    }
  }

  /**
   * Restores nothing, on purpose: the defaults live in code and the current
   * API neither seeds nor lists these rows. The backup tables stay for a
   * manual restore.
   */
  async down(): Promise<void> {}
}

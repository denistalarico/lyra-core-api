import { randomUUID } from 'node:crypto';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import { AgencyDataSource } from '../agency-typeorm.datasource';
import { RemoveAnalyticsDefaultAndChannelDashboards1806400000000 } from './1806400000000-remove-analytics-default-and-channel-dashboards';

const run = describePostgresIntegration();

run(
  'remove Analytics default and channel dashboards against PostgreSQL',
  () => {
    beforeAll(async () => {
      if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
    });

    afterAll(async () => {
      if (AgencyDataSource.isInitialized) await AgencyDataSource.destroy();
    });

    it.each([
      ['social', 'instagram'],
      ['leadflow', 'service'],
    ])(
      '%s: backs up and removes only the fixed rows; up is repeatable and down restores nothing',
      async (product, channel) => {
        const migration =
          new RemoveAnalyticsDefaultAndChannelDashboards1806400000000();
        const runner = AgencyDataSource.createQueryRunner();
        const table = `${product}_analytics_dashboards`;
        const reports = `${product}_analytics_reports`;
        const backup = `${table}_backup_1806400000000`;
        const scope = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
        const layout = {
          version: 1,
          sections: [
            {
              id: 's',
              channel,
              title: 'Canal',
              cards: [
                { id: 'a', kind: 'kpi' },
                { id: 'b', kind: 'insight', body: 'leitura congelada' },
                { id: 'c', kind: 'chart' },
              ],
            },
          ],
        };
        const insert = async (
          name: string,
          isDefault: boolean,
          channelKey: string | null,
        ) =>
          (
            (await runner.query(
              `INSERT INTO ${table}
               (tenant_id, workspace_id, agency_client_id, company_context_id, name, is_default, channel_key, layout)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) RETURNING id`,
              [...scope, name, isDefault, channelKey, JSON.stringify(layout)],
            )) as { id: string }[]
          )[0].id;
        const emit = async (dashboardId: string) =>
          (
            (await runner.query(
              `INSERT INTO ${reports}
               (tenant_id, workspace_id, agency_client_id, company_context_id, dashboard_id, title, channels, period_since, period_until, page_mode)
             VALUES ($1, $2, $3, $4, $5, 'PDF', '[]'::jsonb, '2026-10-01', '2026-10-26', 'continuous') RETURNING id`,
              [...scope, dashboardId],
            )) as { id: string }[]
          )[0].id;
        const ids = async (from: string) =>
          (
            (await runner.query(`SELECT id FROM ${from} WHERE tenant_id = $1`, [
              scope[0],
            ])) as { id: string }[]
          )
            .map((row) => row.id)
            .sort();

        await runner.connect();
        await runner.startTransaction();
        try {
          const overview = await insert('Visão Geral', true, null);
          const tab = await insert('Canal', false, channel);
          const report = await insert('Relatório', false, null);
          const fromOverview = await emit(overview);
          const fromReport = await emit(report);

          await migration.up(runner);
          await migration.up(runner);
          await migration.down();

          expect(await ids(table)).toEqual([report]);
          expect(await ids(backup)).toEqual([overview, tab].sort());
          const kept = (await runner.query(
            `SELECT agency_client_id, layout FROM ${backup} WHERE id = $1`,
            [tab],
          )) as { agency_client_id: string; layout: typeof layout }[];
          expect(kept[0].agency_client_id).toBe(scope[2]);
          expect(
            kept[0].layout.sections[0].cards.map((card) => card.id),
          ).toEqual(['a', 'c']);
          expect(
            await runner.query(
              `SELECT id, dashboard_id FROM ${reports} WHERE tenant_id = $1 ORDER BY dashboard_id NULLS FIRST`,
              [scope[0]],
            ),
          ).toEqual([
            { id: fromOverview, dashboard_id: null },
            { id: fromReport, dashboard_id: report },
          ]);
        } finally {
          await runner.rollbackTransaction();
          await runner.release();
        }
      },
    );
  },
);

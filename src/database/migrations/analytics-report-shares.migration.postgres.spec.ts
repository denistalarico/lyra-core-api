import { describePostgresIntegration } from '../../testing/postgres-integration';
import { AgencyDataSource } from '../agency-typeorm.datasource';
import { CreateAnalyticsReportShares1806300000000 } from './1806300000000-create-analytics-report-shares';

const run = describePostgresIntegration();

type Column = { column_name: string; data_type: string; is_nullable: string };

run('analytics report shares migration (AR-2) against PostgreSQL', () => {
  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
  });

  afterAll(async () => {
    if (AgencyDataSource.isInitialized) await AgencyDataSource.destroy();
  });

  it('runs up, inspects table/columns/constraints, runs down, then up again', async () => {
    const migration = new CreateAnalyticsReportShares1806300000000();
    const q = AgencyDataSource.createQueryRunner();
    const columns = (table: string) =>
      q.query(
        `SELECT column_name, data_type, is_nullable FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1`,
        [table],
      ) as Promise<Column[]>;
    const htmlColumns = async () =>
      (
        await Promise.all(
          ['social_analytics_reports', 'leadflow_analytics_reports'].map(
            async (table) =>
              (await columns(table)).filter(
                (c) => c.column_name === 'html_storage_key',
              ),
          ),
        )
      ).flat();

    await q.connect();
    await q.startTransaction();
    try {
      // The disposable test database may already have this migration applied.
      await migration.down(q);
      await migration.up(q);
      // Idempotent: a second `up` on a migrated database is a no-op.
      await migration.up(q);

      const shares = await columns('analytics_report_shares');
      const byName = new Map(shares.map((c) => [c.column_name, c]));
      expect([...byName.keys()].sort()).toEqual(
        [
          'id',
          'tenant_id',
          'workspace_id',
          'agency_client_id',
          'company_context_id',
          'product',
          'report_id',
          'token_hash',
          'company_name',
          'created_by_id',
          'client_area_user_id',
          'created_at',
          'revoked_at',
          'expires_at',
          'last_accessed_at',
          'access_count',
        ].sort(),
      );
      expect(byName.get('token_hash')).toMatchObject({
        data_type: 'character',
        is_nullable: 'NO',
      });
      expect(byName.get('expires_at')?.is_nullable).toBe('YES');

      const htmlAfterUp = await htmlColumns();
      expect(htmlAfterUp).toHaveLength(2);
      for (const column of htmlAfterUp)
        expect(column).toMatchObject({ data_type: 'text', is_nullable: 'YES' });

      const index = (await q.query(
        `SELECT indexdef FROM pg_indexes WHERE tablename = 'analytics_report_shares'
            AND indexname = 'IDX_analytics_report_shares_report'`,
      )) as Array<{ indexdef: string }>;
      expect(index[0]?.indexdef).toContain('(product, report_id)');

      const tenant = '10000000-0000-4000-8000-0000000000a2';
      const insert = (product: string, hash: string) =>
        q.query(
          `INSERT INTO analytics_report_shares (tenant_id, workspace_id, product, report_id, token_hash)
           VALUES ($1, $1, $2, gen_random_uuid(), $3) RETURNING access_count, revoked_at`,
          [tenant, product, hash],
        ) as Promise<Array<{ access_count: number; revoked_at: Date | null }>>;

      await q.query('SAVEPOINT bad_product');
      await expect(insert('agency', 'a'.repeat(64))).rejects.toThrow(
        /CK_analytics_report_shares_product/,
      );
      await q.query('ROLLBACK TO SAVEPOINT bad_product');

      const [row] = await insert('social', 'b'.repeat(64));
      expect(row).toEqual({ access_count: 0, revoked_at: null });

      await q.query('SAVEPOINT duplicate_hash');
      await expect(insert('leadflow', 'b'.repeat(64))).rejects.toThrow(
        /UQ_analytics_report_shares_token_hash/,
      );
      await q.query('ROLLBACK TO SAVEPOINT duplicate_hash');

      await migration.down(q);
      expect(await columns('analytics_report_shares')).toHaveLength(0);
      expect(await htmlColumns()).toHaveLength(0);

      await migration.up(q);
      expect(await columns('analytics_report_shares')).toHaveLength(16);
      expect(await htmlColumns()).toHaveLength(2);
    } finally {
      await q.rollbackTransaction();
      await q.release();
    }
  });
});

import { randomUUID } from 'crypto';
import { AgencyDataSource } from '../agency-typeorm.datasource';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import { PrivacyContributionGrain1806100000000 } from './1806100000000-priv-02-contribution-grain';

const run = describePostgresIntegration();

/**
 * PRIV-02 — the contribution grain at the schema level (lyra_agency_test only).
 */
run('PRIV-02 contribution grain against PostgreSQL', () => {
  const tenantId = randomUUID();
  const workspaceId = randomUUID();

  const link = (input: {
    agencyClientId: string | null;
    companyContextId: string | null;
    workspace?: string;
  }) =>
    AgencyDataSource.query(
      `INSERT INTO leadflow_telemetry_identity_links
         (id, tenant_id, workspace_id, context_type, agency_client_id,
          company_context_id, scope_pseudonym)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        randomUUID(),
        tenantId,
        input.workspace ?? workspaceId,
        input.agencyClientId ? 'client' : 'agency',
        input.agencyClientId,
        input.companyContextId,
        randomUUID(),
      ],
    );

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
    const runner = AgencyDataSource.createQueryRunner();
    try {
      const migration = new PrivacyContributionGrain1806100000000();
      await migration.up(runner);
      await migration.up(runner); // idempotent
    } finally {
      await runner.release();
    }
  });

  afterEach(async () => {
    await AgencyDataSource.query(
      `DELETE FROM leadflow_telemetry_identity_links WHERE tenant_id = $1`,
      [tenantId],
    );
  });

  afterAll(async () => {
    if (AgencyDataSource.isInitialized) await AgencyDataSource.destroy();
  });

  it('allows one link per company of the same client', async () => {
    const client = randomUUID();
    await link({ agencyClientId: client, companyContextId: randomUUID() });
    await expect(
      link({ agencyClientId: client, companyContextId: randomUUID() }),
    ).resolves.toBeDefined();
  });

  it('refuses a second link for the same company', async () => {
    const client = randomUUID();
    const company = randomUUID();
    await link({ agencyClientId: client, companyContextId: company });
    await expect(
      link({ agencyClientId: client, companyContextId: company }),
    ).rejects.toThrow(/UQ_lf_telemetry_identity_company/);
  });

  it('refuses a second own-context link in the same workspace', async () => {
    await link({ agencyClientId: null, companyContextId: null });
    await expect(
      link({ agencyClientId: null, companyContextId: null }),
    ).rejects.toThrow(/UQ_lf_telemetry_identity_own_context/);
  });

  it('refuses a managed-client link without a company (legacy_unassigned)', async () => {
    await expect(
      link({ agencyClientId: randomUUID(), companyContextId: null }),
    ).rejects.toThrow(/CK_lf_telemetry_identity_company_grain/);
  });

  it('dropped the I6 per-client unique index', async () => {
    const rows = await AgencyDataSource.query<Array<{ indexname: string }>>(
      `SELECT indexname FROM pg_indexes
        WHERE tablename = 'leadflow_telemetry_identity_links'`,
    );
    const names = rows.map((row) => row.indexname);
    expect(names).not.toContain('UQ_lf_telemetry_identity_scope');
    expect(names).toEqual(
      expect.arrayContaining([
        'UQ_lf_telemetry_identity_company',
        'UQ_lf_telemetry_identity_own_context',
        'IDX_lf_telemetry_identity_company_scope',
      ]),
    );
  });

  it('cascades facts with their identity link and refuses orphans', async () => {
    const pseudonym = randomUUID();
    await AgencyDataSource.query(
      `INSERT INTO leadflow_telemetry_identity_links
         (id, tenant_id, workspace_id, context_type, scope_pseudonym)
       VALUES ($1, $2, $3, 'agency', $4)`,
      [randomUUID(), tenantId, randomUUID(), pseudonym],
    );
    const fact = (scope: string) =>
      AgencyDataSource.query(
        `INSERT INTO leadflow_product_telemetry_daily
           (id, scope_pseudonym, observed_on, metric_key, dimension_key,
            metric_value, sample_size, source_period_from, source_period_to)
         VALUES ($1, $2, '2026-10-01', 'paid_impressions', 'all', 1, 1,
                 '2026-10-01', '2026-10-02')`,
        [randomUUID(), scope],
      );
    await fact(pseudonym);
    await expect(fact(randomUUID())).rejects.toThrow(/foreign key/i);

    await AgencyDataSource.query(
      `DELETE FROM leadflow_telemetry_identity_links WHERE scope_pseudonym = $1`,
      [pseudonym],
    );
    const [{ count }] = await AgencyDataSource.query<[{ count: string }]>(
      `SELECT COUNT(*)::text AS count FROM leadflow_product_telemetry_daily
        WHERE scope_pseudonym = $1`,
      [pseudonym],
    );
    expect(count).toBe('0');
  });

  it('adds company_context_id to the telemetry audit', async () => {
    const [column] = await AgencyDataSource.query<
      Array<{ is_nullable: string }>
    >(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_name = 'leadflow_telemetry_audit_events'
          AND column_name = 'company_context_id'`,
    );
    expect(column?.is_nullable).toBe('YES');
  });
});

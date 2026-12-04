import { ConflictException, ForbiddenException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AgencyDataSource } from '../../database/agency-typeorm.datasource';
import { CreateAnalyticsReportShares1806300000000 } from '../../database/migrations/1806300000000-create-analytics-report-shares';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import { AgencyUserProfileEntity } from '../agency/entities/agency-settings.entities';
import { AnalyticsReportShareEntity } from './analytics-report-share.entity';
import { AnalyticsReportSharesService } from './analytics-report-shares.service';

const run = describePostgresIntegration();

/**
 * AR-2 review: the SQL the unit specs mock (ownership, company name, advisory
 * lock, live-first order) and the retention races, on a real PostgreSQL.
 * Rows are committed under a fresh tenant and deleted afterwards.
 */
run('AnalyticsReportSharesService against PostgreSQL (AR-2)', () => {
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const caUser = randomUUID();
  let scope: {
    tenantId: string;
    workspaceId: string;
    agencyClientId: string;
    companyContextId: string;
  };
  let agencyDashboard: string;
  let ownDashboard: string;
  let service: AnalyticsReportSharesService;

  const q = <T = unknown>(sql: string, params: unknown[] = []) =>
    AgencyDataSource.query<T>(sql, params);

  const insertReport = async (
    overrides: {
      dashboardId?: string | null;
      createdById?: string | null;
      storageKey?: string | null;
      createdAt?: string;
    } = {},
  ) => {
    const [row] = await q<Array<{ id: string }>>(
      `INSERT INTO social_analytics_reports
         (tenant_id, workspace_id, agency_client_id, company_context_id, dashboard_id,
          title, period_since, period_until, storage_key, created_by_id, created_at)
       VALUES ($1, $2, $3, $4, $5, 'R', '2026-09-01', '2026-09-30', $6, $7, $8)
       RETURNING id`,
      [
        tenantId,
        workspaceId,
        scope.agencyClientId,
        scope.companyContextId,
        overrides.dashboardId ?? null,
        overrides.storageKey === undefined ? 'r.pdf' : overrides.storageKey,
        overrides.createdById ?? null,
        overrides.createdAt ?? new Date().toISOString(),
      ],
    );
    return row.id;
  };
  const reportExists = async (id: string) =>
    (
      await q<unknown[]>(
        `SELECT 1 FROM social_analytics_reports WHERE id = $1`,
        [id],
      )
    ).length === 1;
  const agencyActor = { userId: randomUUID(), clientAreaUserId: null };
  const clientActor = { userId: caUser, clientAreaUserId: caUser };

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
    // Idempotent; the disposable test database may not have it yet.
    const runner = AgencyDataSource.createQueryRunner();
    try {
      await new CreateAnalyticsReportShares1806300000000().up(runner);
    } finally {
      await runner.release();
    }

    const [contact] = await q<Array<{ id: string }>>(
      `INSERT INTO contacts (tenant_id, workspace_id, display_name, type)
       VALUES ($1, $2, ' Padaria Central ', 'organization') RETURNING id`,
      [tenantId, workspaceId],
    );
    const [client] = await q<Array<{ id: string }>>(
      `INSERT INTO agency_clients (tenant_id, workspace_id, display_name)
       VALUES ($1, $2, 'Grupo Central') RETURNING id`,
      [tenantId, workspaceId],
    );
    const [company] = await q<Array<{ id: string }>>(
      `INSERT INTO agency_client_company_contexts
         (tenant_id, workspace_id, agency_client_id, company_contact_id)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [tenantId, workspaceId, client.id, contact.id],
    );
    scope = {
      tenantId,
      workspaceId,
      agencyClientId: client.id,
      companyContextId: company.id,
    };
    const dashboard = async (owner: string | null) =>
      (
        await q<Array<{ id: string }>>(
          `INSERT INTO social_analytics_dashboards
             (tenant_id, workspace_id, agency_client_id, company_context_id, name,
              client_area_owner_user_id)
           VALUES ($1, $2, $3, $4, 'D', $5) RETURNING id`,
          [tenantId, workspaceId, client.id, company.id, owner],
        )
      )[0].id;
    agencyDashboard = await dashboard(null);
    ownDashboard = await dashboard(caUser);

    service = new AnalyticsReportSharesService(
      AgencyDataSource.getRepository(AnalyticsReportShareEntity),
      AgencyDataSource.getRepository(AgencyUserProfileEntity),
      {} as never,
    );
  });

  afterAll(async () => {
    if (!AgencyDataSource.isInitialized) return;
    for (const table of [
      'analytics_report_shares',
      'social_analytics_reports',
      'social_analytics_dashboards',
      'agency_client_company_contexts',
      'agency_clients',
      'contacts',
    ])
      await q(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    await AgencyDataSource.destroy();
  });

  it('Client Area: shares its own emission of its own report, never one of the agency report', async () => {
    const fromAgency = await insertReport({
      dashboardId: agencyDashboard,
      createdById: caUser,
    });
    const fromOwn = await insertReport({
      dashboardId: ownDashboard,
      createdById: caUser,
    });

    await expect(
      service.assertMayShareFrom(scope, 'social', agencyDashboard, clientActor),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.create(scope, 'social', fromAgency, clientActor, null),
    ).rejects.toBeInstanceOf(ForbiddenException);

    await expect(
      service.assertMayShareFrom(scope, 'social', ownDashboard, clientActor),
    ).resolves.toBeUndefined();
    const { token } = await service.create(
      scope,
      'social',
      fromOwn,
      clientActor,
      null,
    );

    // The Bridge carries no names: the company contact's is read and frozen.
    const resolved = await service.resolve(token);
    expect(resolved && service.publicView(resolved)).toMatchObject({
      companyName: 'Padaria Central',
    });
  });

  it('refuses an emission without a stored PDF (409)', async () => {
    const old = await insertReport({ storageKey: null });

    await expect(
      service.create(scope, 'social', old, agencyActor, null),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('lists live links first, with the real total', async () => {
    const id = await insertReport();
    const first = await service.create(scope, 'social', id, agencyActor, 'X');
    await service.create(scope, 'social', id, agencyActor, 'X');
    await service.revoke(scope, 'social', first.share.id, agencyActor);
    await service.create(scope, 'social', id, agencyActor, 'X');

    const { items, total } = await service.list(
      scope,
      'social',
      id,
      agencyActor,
    );
    expect(total).toBe(3);
    expect(items.map((item) => item.revokedAt === null)).toEqual([
      true,
      true,
      false,
    ]);
  });

  it('deleting an emission revokes its links; the token then resolves to nothing', async () => {
    const id = await insertReport();
    const { token } = await service.create(
      scope,
      'social',
      id,
      agencyActor,
      'X',
    );

    await expect(
      service.deleteReport(scope, 'social', id),
    ).resolves.toMatchObject({ id });
    expect(await reportExists(id)).toBe(false);
    await expect(service.resolve(token)).resolves.toBeNull();
    const [share] = await q<Array<{ revoked_at: Date | null }>>(
      `SELECT revoked_at FROM analytics_report_shares WHERE report_id = $1`,
      [id],
    );
    expect(share.revoked_at).not.toBeNull();
  });

  describe('retention', () => {
    // A scope of its own, so the counts are exact.
    let retention: typeof scope;

    beforeEach(async () => {
      const [client] = await q<Array<{ id: string }>>(
        `INSERT INTO agency_clients (tenant_id, workspace_id, display_name)
         VALUES ($1, $2, 'Retention') RETURNING id`,
        [tenantId, workspaceId],
      );
      retention = { ...scope, agencyClientId: client.id };
    });

    const insertIn = async (createdAt: string) =>
      (
        await q<Array<{ id: string }>>(
          `INSERT INTO social_analytics_reports
             (tenant_id, workspace_id, agency_client_id, company_context_id,
              title, period_since, period_until, storage_key, created_at)
           VALUES ($1, $2, $3, $4, 'R', '2026-09-01', '2026-09-30', 'r.pdf', $5)
           RETURNING id`,
          [
            tenantId,
            workspaceId,
            retention.agencyClientId,
            retention.companyContextId,
            createdAt,
          ],
        )
      )[0].id;

    it('with 200 shared emissions, the new one survives and nothing is deleted', async () => {
      await q(
        `WITH r AS (
           INSERT INTO social_analytics_reports
             (tenant_id, workspace_id, agency_client_id, company_context_id,
              title, period_since, period_until, storage_key, created_at)
           SELECT $1, $2, $3, $4, 'R', '2026-09-01', '2026-09-30', 'r.pdf',
                  now() - make_interval(mins => g)
             FROM generate_series(1, 200) g
           RETURNING id)
         INSERT INTO analytics_report_shares
           (tenant_id, workspace_id, agency_client_id, company_context_id, product,
            report_id, token_hash)
         SELECT $1, $2, $3, $4, 'social', r.id, md5(r.id::text) || md5(random()::text)
           FROM r`,
        [
          tenantId,
          workspaceId,
          retention.agencyClientId,
          retention.companyContextId,
        ],
      );
      const fresh = await insertIn(new Date().toISOString());

      await expect(
        service.pruneReports(retention, 'social', fresh, 200),
      ).resolves.toEqual([]);
      expect(await reportExists(fresh)).toBe(true);
      await expect(
        service.create(retention, 'social', fresh, agencyActor, null),
      ).resolves.toMatchObject({ token: expect.any(String) as unknown });
    });

    it('a link made while retention waits for the lock is respected', async () => {
      const old = await insertIn('2026-01-01T00:00:00Z');
      const fresh = await insertIn('2026-02-01T00:00:00Z');
      const key = [
        'analytics-report-retention',
        'social',
        retention.tenantId,
        retention.workspaceId,
        retention.agencyClientId,
        retention.companyContextId,
      ].join(':');

      // Another request is making a link to `old`: it holds the scope lock.
      const linker = AgencyDataSource.createQueryRunner();
      await linker.connect();
      await linker.startTransaction();
      try {
        await linker.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);

        const pruned = service.pruneReports(retention, 'social', fresh, 1);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await linker.query(
          `INSERT INTO analytics_report_shares
             (tenant_id, workspace_id, agency_client_id, company_context_id, product,
              report_id, token_hash)
           VALUES ($1, $2, $3, $4, 'social', $5, $6)`,
          [
            retention.tenantId,
            retention.workspaceId,
            retention.agencyClientId,
            retention.companyContextId,
            old,
            'c'.repeat(64),
          ],
        );
        await linker.commitTransaction();

        await expect(pruned).resolves.toEqual([]);
        expect(await reportExists(old)).toBe(true);
      } finally {
        if (linker.isTransactionActive) await linker.rollbackTransaction();
        await linker.release();
      }
    });

    it('without a link, the oldest unprotected emission goes', async () => {
      const old = await insertIn('2026-01-01T00:00:00Z');
      const fresh = await insertIn('2026-02-01T00:00:00Z');

      const removed = await service.pruneReports(retention, 'social', fresh, 1);
      expect(removed.map((row) => row.id)).toEqual([old]);
      expect(await reportExists(old)).toBe(false);
      expect(await reportExists(fresh)).toBe(true);
    });
  });
});

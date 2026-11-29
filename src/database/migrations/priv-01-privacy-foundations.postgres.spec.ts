import { randomUUID } from 'crypto';
import { AgencyDataSource } from '../agency-typeorm.datasource';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import { assertSafePostgresTarget } from '../../testing/postgres-integration-guard';
import { PrivacyFoundations1806000000000 } from './1806000000000-priv-01-privacy-foundations';

const run = describePostgresIntegration();

/**
 * PRIV-01 migration against a real PostgreSQL: append-only for EVERY decision
 * row (Agency rows included), notice immutability, actor_capacity CHECK,
 * jurisdiction default — and idempotency (specs re-run `up()`).
 */
run('PRIV-01 privacy foundations against PostgreSQL', () => {
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const noticeId = randomUUID();
  const freeNoticeId = randomUUID();
  const purposeKey = `priv01_test_${noticeId.slice(0, 8)}`;

  const insertNotice = (id: string, version: number) =>
    AgencyDataSource.query(
      `INSERT INTO leadflow_telemetry_consent_notices
         (id, purpose_key, version, locale, title, body, content_hash,
          categories, retention_days, k_anonymity_threshold,
          legal_review_status, status, effective_at)
       VALUES ($1, $2, $3, 'pt-BR', 'Título', 'Corpo', $4,
               '[]'::jsonb, 90, 5, 'pending', 'active', now())`,
      [id, purposeKey, version, 'a'.repeat(64)],
    );

  const insertDecision = (
    agencyClientId: string | null,
    companyContextId: string | null,
    actorCapacity: string | null = null,
  ) =>
    AgencyDataSource.query(
      `INSERT INTO leadflow_telemetry_consents
         (tenant_id, workspace_id, context_type, agency_client_id,
          company_context_id, notice_id, purpose_key, status, actor_surface,
          actor_capacity, notice_version, notice_content_hash, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'opted_in', 'agency', $8, 1, $9, now())
       RETURNING id`,
      [
        tenantId,
        workspaceId,
        agencyClientId ? 'client' : 'agency',
        agencyClientId,
        companyContextId,
        noticeId,
        purposeKey,
        actorCapacity,
        'a'.repeat(64),
      ],
    ) as Promise<Array<{ id: string }>>;

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
    const runner = AgencyDataSource.createQueryRunner();
    try {
      const migration = new PrivacyFoundations1806000000000();
      await migration.up(runner);
      await migration.up(runner); // idempotent
    } finally {
      await runner.release();
    }
    await insertNotice(noticeId, 1);
    await insertNotice(freeNoticeId, 2);
  });

  afterAll(async () => {
    assertSafePostgresTarget();
    await AgencyDataSource.transaction(async (manager) => {
      await manager.query(`SET LOCAL session_replication_role = 'replica'`);
      await manager.query(
        'DELETE FROM leadflow_telemetry_consents WHERE tenant_id = $1',
        [tenantId],
      );
      await manager.query(
        'DELETE FROM leadflow_telemetry_consent_notices WHERE purpose_key = $1',
        [purposeKey],
      );
      await manager.query(`SET LOCAL session_replication_role = 'origin'`);
    });
    if (AgencyDataSource.isInitialized) await AgencyDataSource.destroy();
  });

  it('defaults the notice jurisdiction to BR', async () => {
    const [row] = (await AgencyDataSource.query(
      'SELECT jurisdiction FROM leadflow_telemetry_consent_notices WHERE id = $1',
      [noticeId],
    )) as Array<{ jurisdiction: string }>;
    expect(row.jurisdiction).toBe('BR');
  });

  it('rejects UPDATE and DELETE of an Agency decision row (company_context_id NULL)', async () => {
    const [{ id }] = await insertDecision(null, null, 'agency_owner_own_context');
    await expect(
      AgencyDataSource.query(
        `UPDATE leadflow_telemetry_consents SET status = 'opted_out' WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow('append-only');
    await expect(
      AgencyDataSource.query(
        'DELETE FROM leadflow_telemetry_consents WHERE id = $1',
        [id],
      ),
    ).rejects.toThrow('append-only');
  });

  it('still rejects UPDATE and DELETE of a company-scoped row', async () => {
    const [{ id }] = await insertDecision(randomUUID(), randomUUID());
    await expect(
      AgencyDataSource.query(
        'DELETE FROM leadflow_telemetry_consents WHERE id = $1',
        [id],
      ),
    ).rejects.toThrow('append-only');
  });

  it('accepts only known actor capacities', async () => {
    await expect(
      insertDecision(randomUUID(), randomUUID(), 'agency_admin_on_behalf_of_client'),
    ).resolves.toHaveLength(1);
    await expect(
      insertDecision(null, null, 'agency_manager_for_fun'),
    ).rejects.toThrow();
  });

  it('keeps notice content immutable but lets legal status and retirement change', async () => {
    await expect(
      AgencyDataSource.query(
        `UPDATE leadflow_telemetry_consent_notices SET body = 'Outro texto' WHERE id = $1`,
        [noticeId],
      ),
    ).rejects.toThrow('immutable');
    await expect(
      AgencyDataSource.query(
        `UPDATE leadflow_telemetry_consent_notices SET content_hash = $2 WHERE id = $1`,
        [noticeId, 'b'.repeat(64)],
      ),
    ).rejects.toThrow('immutable');
    await expect(
      AgencyDataSource.query(
        `UPDATE leadflow_telemetry_consent_notices SET legal_review_status = 'rejected', status = 'retired' WHERE id = $1`,
        [noticeId],
      ),
    ).resolves.toBeDefined();
  });

  it('refuses to delete a notice a decision references, allows an unreferenced one', async () => {
    await insertDecision(null, null);
    await expect(
      AgencyDataSource.query(
        'DELETE FROM leadflow_telemetry_consent_notices WHERE id = $1',
        [noticeId],
      ),
    ).rejects.toThrow('immutable');
    await expect(
      AgencyDataSource.query(
        'DELETE FROM leadflow_telemetry_consent_notices WHERE id = $1',
        [freeNoticeId],
      ),
    ).resolves.toBeDefined();
  });
});

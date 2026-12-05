import { randomUUID } from 'crypto';
import { AgencyDataSource } from '../../../database/agency-typeorm.datasource';
import { AllowExpiredInboxMedia1806700000000 } from '../../../database/migrations/1806700000000-allow-expired-inbox-media';
import type { FilesService } from '../../../common/files/files.service';
import { deleteFixtureTenant } from '../../../testing/fixture-tenant';
import { describePostgresIntegration } from '../../../testing/postgres-integration';
import { InboxSensitiveMediaRetentionWorker } from './inbox-sensitive-media-retention.worker';

const run = describePostgresIntegration();
const DAY = 24 * 60 * 60_000;

run('InboxSensitiveMediaRetentionWorker PostgreSQL', () => {
  const tenantId = randomUUID();
  const deleteObject = jest.fn<Promise<void>, [{ path: string }]>();
  let worker: InboxSensitiveMediaRetentionWorker;

  const reset = () =>
    deleteFixtureTenant(AgencyDataSource, tenantId, [
      'inbox_media_derivatives',
      'inbox_media_assets',
      'inbox_conversations',
      'leadflow_client_settings',
      // Cascades to agency_client_company_contexts.
      'agency_clients',
      'contacts',
    ]);

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
    const runner = AgencyDataSource.createQueryRunner();
    try {
      await new AllowExpiredInboxMedia1806700000000().up(runner);
    } finally {
      await runner.release();
    }
    worker = new InboxSensitiveMediaRetentionWorker(AgencyDataSource, {
      deleteObject,
    } as unknown as FilesService);
  });

  afterAll(async () => {
    if (AgencyDataSource.isInitialized) {
      await reset();
      await AgencyDataSource.destroy();
    }
  });

  beforeEach(async () => {
    await reset();
    deleteObject.mockReset().mockResolvedValue(undefined);
  });

  type Company = { agencyClientId: string; companyContextId: string };

  /** Agency settings without a company; client settings with `company`, or legacy (company null). */
  async function settings(
    workspaceId: string,
    mode: string,
    company?: { agencyClientId: string; companyContextId: string | null },
  ) {
    await AgencyDataSource.query(
      `INSERT INTO leadflow_client_settings
         (tenant_id, workspace_id, context_type, agency_client_id, company_context_id, business_mode_key)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        tenantId,
        workspaceId,
        company ? 'client' : 'agency',
        company?.agencyClientId ?? null,
        company?.companyContextId ?? null,
        mode,
      ],
    );
  }

  async function company(workspaceId: string): Promise<Company> {
    const [contact] = await AgencyDataSource.query<Array<{ id: string }>>(
      `INSERT INTO contacts (tenant_id, workspace_id, type, display_name)
       VALUES ($1, $2, 'organization', 'Ótica Fixture') RETURNING id`,
      [tenantId, workspaceId],
    );
    const [client] = await AgencyDataSource.query<Array<{ id: string }>>(
      `INSERT INTO agency_clients (tenant_id, workspace_id, contact_id, display_name)
       VALUES ($1, $2, $3, 'Ótica Fixture') RETURNING id`,
      [tenantId, workspaceId, contact.id],
    );
    const [context] = await AgencyDataSource.query<Array<{ id: string }>>(
      `INSERT INTO agency_client_company_contexts
         (tenant_id, workspace_id, agency_client_id, company_contact_id)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [tenantId, workspaceId, client.id, contact.id],
    );
    return { agencyClientId: client.id, companyContextId: context.id };
  }

  async function conversation(
    workspaceId: string,
    options: { company?: Company; businessMode?: string } = {},
  ) {
    const [row] = await AgencyDataSource.query<Array<{ id: string }>>(
      `INSERT INTO inbox_conversations
         (tenant_id, workspace_id, agency_client_id, company_context_id, scope_kind,
          status, source, business_mode, ai_enabled, ownership_state,
          ownership_version, qualification_status)
       VALUES ($1, $2, $3, $4, $5, 'open', 'whatsapp', $6, false, 'paused', 1, 'pending')
       RETURNING id`,
      [
        tenantId,
        workspaceId,
        options.company?.agencyClientId ?? null,
        options.company?.companyContextId ?? null,
        options.company ? 'company' : 'agency',
        options.businessMode ?? 'general',
      ],
    );
    return row.id;
  }

  async function asset(
    workspaceId: string,
    conversationId: string,
    ageDays: number,
  ) {
    const id = randomUUID();
    const availableAt = new Date(Date.now() - ageDays * DAY);
    await AgencyDataSource.query(
      `INSERT INTO inbox_media_assets
         (id, tenant_id, workspace_id, conversation_id, message_id, channel_id,
          kind, provider, external_media_id, object_key, status, available_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'image', 'meta', $7, $8, 'available', $9)`,
      [
        id,
        tenantId,
        workspaceId,
        conversationId,
        randomUUID(),
        randomUUID(),
        `ext-${id}`,
        `tenants/${tenantId}/inbox/${id}`,
        availableAt,
      ],
    );
    await AgencyDataSource.query(
      `INSERT INTO inbox_media_derivatives
         (tenant_id, workspace_id, media_asset_id, kind, status, content, processor_version)
       VALUES ($1, $2, $3, 'vision', 'available', 'OD -1,25', 'vision-v1')`,
      [tenantId, workspaceId, id],
    );
    return id;
  }

  const state = async (id: string) => {
    const [row] = await AgencyDataSource.query<
      Array<{
        status: string;
        object_key: string | null;
        reason: string | null;
        derivatives: number;
      }>
    >(
      `SELECT status, object_key, metadata->>'expiredReason' AS reason,
              (SELECT count(*)::int FROM inbox_media_derivatives d WHERE d.media_asset_id = a.id) AS derivatives
         FROM inbox_media_assets a WHERE id = $1`,
      [id],
    );
    return row;
  };

  it('expires old media of an optical company (agency and client scopes, or a stamped conversation) and nothing else', async () => {
    const agencyWs = randomUUID();
    await settings(agencyWs, 'optical_store');
    const agencyConversation = await conversation(agencyWs);
    const oldAgency = await asset(agencyWs, agencyConversation, 91);
    const recentAgency = await asset(agencyWs, agencyConversation, 30);

    const clientWs = randomUUID();
    // The company's own settings row.
    const optical = await company(clientWs);
    await settings(clientWs, 'optical_store', optical);
    const oldCompany = await asset(
      clientWs,
      await conversation(clientWs, { company: optical }),
      120,
    );
    // Only the Agency Client's legacy row (no company): it applies.
    const legacy = await company(clientWs);
    await settings(clientWs, 'optical_store', {
      agencyClientId: legacy.agencyClientId,
      companyContextId: null,
    });
    const oldLegacy = await asset(
      clientWs,
      await conversation(clientWs, { company: legacy }),
      120,
    );
    // Legacy row says optical, the company's own row says retail: own wins.
    const retail = await company(clientWs);
    await settings(clientWs, 'optical_store', {
      agencyClientId: retail.agencyClientId,
      companyContextId: null,
    });
    await settings(clientWs, 'retail_store', retail);
    const otherCompany = await asset(
      clientWs,
      await conversation(clientWs, { company: retail }),
      120,
    );
    // Same workspace, agency's own Inbox: a client's mode does not reach it.
    const agencyOfClientWs = await asset(
      clientWs,
      await conversation(clientWs),
      120,
    );

    const stampedWs = randomUUID();
    const stamped = await asset(
      stampedWs,
      await conversation(stampedWs, { businessMode: 'optical_store' }),
      100,
    );

    await expect(worker.run()).resolves.toBe(4);

    for (const id of [oldAgency, oldCompany, oldLegacy, stamped]) {
      expect(await state(id)).toEqual({
        status: 'expired',
        object_key: null,
        reason: 'sensitive_data_retention',
        derivatives: 0,
      });
    }
    for (const id of [recentAgency, otherCompany, agencyOfClientWs]) {
      expect(await state(id)).toMatchObject({
        status: 'available',
        derivatives: 1,
      });
    }
    expect(deleteObject).toHaveBeenCalledTimes(4);
    await expect(worker.run()).resolves.toBe(0);
  });

  it('keeps the row available when the storage delete fails, so the next run retries', async () => {
    const ws = randomUUID();
    await settings(ws, 'optical_store');
    const id = await asset(ws, await conversation(ws), 200);
    deleteObject.mockRejectedValueOnce(new Error('s3 down'));

    await expect(worker.run()).resolves.toBe(0);
    expect(await state(id)).toMatchObject({
      status: 'available',
      derivatives: 1,
    });

    await expect(worker.run()).resolves.toBe(1);
    expect(await state(id)).toMatchObject({
      status: 'expired',
      object_key: null,
    });
  });
});

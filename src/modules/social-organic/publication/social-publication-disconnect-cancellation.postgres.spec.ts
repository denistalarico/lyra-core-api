import { randomUUID } from 'node:crypto';
import { AgencyDataSource } from '../../../database/agency-typeorm.datasource';
import { describePostgresIntegration } from '../../../testing/postgres-integration';
import { SocialPublicationDisconnectCancellation } from './social-publication-disconnect-cancellation';
import { SocialPublicationEntity } from './entities/social-publication.entity';
import { SocialPublicationRunService } from './social-publication-run.service';

const run = describePostgresIntegration();

run('SocialPublicationDisconnectCancellation against PostgreSQL', () => {
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const otherTenantId = randomUUID();
  const otherWorkspaceId = randomUUID();
  const planId = randomUUID();
  const contentItemId = randomUUID();
  const otherPlanId = randomUUID();
  const otherContentItemId = randomUUID();
  const connectionId = randomUUID();
  const otherConnectionId = randomUUID();
  const assetA = randomUUID();
  const assetB = randomUUID();
  const foreignAsset = randomUUID();

  const scope = {
    tenantId,
    workspaceId,
    agencyClientId: null,
    companyContextId: null,
  };
  const hook = () =>
    new SocialPublicationDisconnectCancellation(AgencyDataSource);

  async function insertPublication(input: {
    asset: string;
    status: string;
    tenant?: string;
    workspace?: string;
    content?: string;
    connection?: string;
    scheduledAt?: Date;
  }) {
    const id = randomUUID();
    await AgencyDataSource.query(
      `INSERT INTO social_publications
         ("id", "tenant_id", "workspace_id", "agency_client_id",
          "content_item_id", "destination_id", "provider", "connection_id",
          "asset_id", "external_asset_id", "status", "scheduled_at",
          "payload_snapshot", "payload_hash", "idempotency_key",
          "available_at", "locked_at", "locked_by")
       VALUES ($1, $2, $3, NULL, $4, NULL, 'meta', $5, $6, $7, $8, $9,
               '{}'::jsonb, $10, $11, $9, $12, $13)`,
      [
        id,
        input.tenant ?? tenantId,
        input.workspace ?? workspaceId,
        input.content ?? contentItemId,
        input.connection ?? connectionId,
        input.asset,
        `external-${input.asset}`,
        input.status,
        input.scheduledAt ?? new Date(Date.now() + 3_600_000),
        'a'.repeat(64),
        `key-${id}`,
        input.status === 'processing' ? new Date() : null,
        input.status === 'processing' ? 'worker-1' : null,
      ],
    );
    return id;
  }

  async function statusOf(id: string) {
    const rows: Array<{
      status: string;
      cancelled_by_id: string | null;
      cancelled_at: Date | null;
    }> = await AgencyDataSource.query(
      `SELECT status, cancelled_by_id, cancelled_at FROM social_publications WHERE id = $1`,
      [id],
    );
    return rows[0];
  }

  const clear = () =>
    AgencyDataSource.query(
      `DELETE FROM social_publications WHERE content_item_id = ANY($1::uuid[])`,
      [[contentItemId, otherContentItemId]],
    );

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
    for (const [plan, content, tenant, workspace] of [
      [planId, contentItemId, tenantId, workspaceId],
      [otherPlanId, otherContentItemId, otherTenantId, otherWorkspaceId],
    ]) {
      await AgencyDataSource.query(
        `INSERT INTO social_plans
           (id, tenant_id, workspace_id, title, period_start, period_end)
         VALUES ($1, $2, $3, 'disconnect test plan', '2026-12-01', '2026-12-31')`,
        [plan, tenant, workspace],
      );
      await AgencyDataSource.query(
        `INSERT INTO social_content_items
           (id, tenant_id, workspace_id, plan_id, title)
         VALUES ($1, $2, $3, $4, 'disconnect test content')`,
        [content, tenant, workspace, plan],
      );
    }
    for (const [connection, tenant, workspace] of [
      [connectionId, tenantId, workspaceId],
      [otherConnectionId, otherTenantId, otherWorkspaceId],
    ]) {
      await AgencyDataSource.query(
        `INSERT INTO social_organic_connections
           (id, tenant_id, workspace_id, provider, authorization_method)
         VALUES ($1, $2, $3, 'meta', 'oauth_user')`,
        [connection, tenant, workspace],
      );
    }
    for (const [asset, connection, tenant, workspace] of [
      [assetA, connectionId, tenantId, workspaceId],
      [assetB, connectionId, tenantId, workspaceId],
      [foreignAsset, otherConnectionId, otherTenantId, otherWorkspaceId],
    ]) {
      await AgencyDataSource.query(
        `INSERT INTO social_organic_assets
           (id, tenant_id, workspace_id, connection_id, provider, asset_type,
            external_asset_id, status, is_publish_enabled)
         VALUES ($1, $2, $3, $4, 'meta', 'facebook_page', $5, 'active', true)`,
        [asset, tenant, workspace, connection, `external-${asset}`],
      );
    }
  });

  afterEach(clear);

  afterAll(async () => {
    try {
      await clear();
      await AgencyDataSource.query(
        `DELETE FROM social_organic_assets WHERE id = ANY($1::uuid[])`,
        [[assetA, assetB, foreignAsset]],
      );
      await AgencyDataSource.query(
        `DELETE FROM social_organic_connections WHERE id = ANY($1::uuid[])`,
        [[connectionId, otherConnectionId]],
      );
      await AgencyDataSource.query(
        `DELETE FROM social_plans WHERE id = ANY($1::uuid[])`,
        [[planId, otherPlanId]],
      );
    } finally {
      if (AgencyDataSource.isInitialized) await AgencyDataSource.destroy();
    }
  });

  it('cancels only scheduled and queued posts of the given assets, and records who did it', async () => {
    const scheduled = await insertPublication({
      asset: assetA,
      status: 'scheduled',
    });
    const queued = await insertPublication({ asset: assetA, status: 'queued' });
    const processing = await insertPublication({
      asset: assetA,
      status: 'processing',
    });
    const published = await insertPublication({
      asset: assetA,
      status: 'published',
    });
    const failed = await insertPublication({ asset: assetA, status: 'failed' });
    const otherAsset = await insertPublication({
      asset: assetB,
      status: 'scheduled',
    });
    const actor = randomUUID();

    const cancelled = await AgencyDataSource.transaction((manager) =>
      hook().cancelForAssets({
        manager,
        scope,
        assetIds: [assetA],
        reason: 'connection_disconnected',
        actorUserId: actor,
      }),
    );

    expect(cancelled).toBe(2);
    expect((await statusOf(scheduled)).status).toBe('cancelled');
    expect((await statusOf(scheduled)).cancelled_by_id).toBe(actor);
    expect((await statusOf(scheduled)).cancelled_at).toBeInstanceOf(Date);
    expect((await statusOf(queued)).status).toBe('cancelled');
    // Already running, finished or failed: never touched retroactively.
    expect((await statusOf(processing)).status).toBe('processing');
    expect((await statusOf(published)).status).toBe('published');
    expect((await statusOf(failed)).status).toBe('failed');
    // Another asset of the same connection keeps its schedule.
    expect((await statusOf(otherAsset)).status).toBe('scheduled');
  });

  it('is idempotent: a second call finds nothing left to cancel', async () => {
    await insertPublication({ asset: assetA, status: 'scheduled' });
    const call = () =>
      AgencyDataSource.transaction((manager) =>
        hook().cancelForAssets({
          manager,
          scope,
          assetIds: [assetA],
          reason: 'connection_disconnected',
        }),
      );

    expect(await call()).toBe(1);
    expect(await call()).toBe(0);
  });

  it('never reaches another tenant, workspace or agency client', async () => {
    const foreign = await insertPublication({
      asset: foreignAsset,
      status: 'scheduled',
      tenant: otherTenantId,
      workspace: otherWorkspaceId,
      content: otherContentItemId,
      connection: otherConnectionId,
    });
    const ownScheduled = await insertPublication({
      asset: assetA,
      status: 'scheduled',
    });

    // The caller's scope with a foreign asset id: nothing matches.
    const crossTenant = await AgencyDataSource.transaction((manager) =>
      hook().cancelForAssets({
        manager,
        scope,
        assetIds: [foreignAsset],
        reason: 'connection_disconnected',
      }),
    );
    // The right asset, but scoped as a managed client: the own-agency row stays.
    const crossClient = await AgencyDataSource.transaction((manager) =>
      hook().cancelForAssets({
        manager,
        scope: { ...scope, agencyClientId: randomUUID() },
        assetIds: [assetA],
        reason: 'connection_disconnected',
      }),
    );

    expect(crossTenant).toBe(0);
    expect(crossClient).toBe(0);
    expect((await statusOf(foreign)).status).toBe('scheduled');
    expect((await statusOf(ownScheduled)).status).toBe('scheduled');
  });

  it('counts the pending posts per asset for the confirmation preview', async () => {
    await insertPublication({ asset: assetA, status: 'scheduled' });
    await insertPublication({ asset: assetA, status: 'queued' });
    await insertPublication({ asset: assetA, status: 'published' });
    await insertPublication({ asset: assetB, status: 'scheduled' });

    const counts = await hook().countPendingByAsset({
      scope,
      assetIds: [assetA, assetB],
    });

    expect(counts.get(assetA)).toBe(2);
    expect(counts.get(assetB)).toBe(1);
    expect(
      (await hook().countPendingByAsset({ scope, assetIds: [foreignAsset] }))
        .size,
    ).toBe(0);
  });

  it('a rolled-back disconnect leaves the posts scheduled', async () => {
    const id = await insertPublication({ asset: assetA, status: 'scheduled' });

    await expect(
      AgencyDataSource.transaction(async (manager) => {
        await hook().cancelForAssets({
          manager,
          scope,
          assetIds: [assetA],
          reason: 'connection_disconnected',
        });
        throw new Error('later step failed');
      }),
    ).rejects.toThrow('later step failed');

    expect((await statusOf(id)).status).toBe('scheduled');
  });

  describe('race with the scheduler', () => {
    const scheduler = () =>
      new SocialPublicationRunService(
        AgencyDataSource.getRepository(SocialPublicationEntity),
        AgencyDataSource,
      );

    it('a tick while the cancel transaction is open skips the locked rows; they end cancelled', async () => {
      const id = await insertPublication({
        asset: assetA,
        status: 'scheduled',
        scheduledAt: new Date(Date.now() - 60_000),
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let cancelDone!: () => void;
      const cancelled = new Promise<void>((resolve) => {
        cancelDone = resolve;
      });

      const disconnect = AgencyDataSource.transaction(async (manager) => {
        await hook().cancelForAssets({
          manager,
          scope,
          assetIds: [assetA],
          reason: 'connection_disconnected',
        });
        cancelDone();
        await gate;
      });
      await cancelled;

      // The row is locked by the open transaction: the tick cannot take it.
      expect(await scheduler().releaseScheduled()).toBe(0);
      release();
      await disconnect;

      expect((await statusOf(id)).status).toBe('cancelled');
      expect(await scheduler().releaseScheduled()).toBe(0);
    });

    it('a post already released by the tick (queued) is still cancelled; one already claimed is not', async () => {
      const queued = await insertPublication({
        asset: assetA,
        status: 'queued',
      });
      const claimed = await insertPublication({
        asset: assetA,
        status: 'processing',
      });

      await AgencyDataSource.transaction((manager) =>
        hook().cancelForAssets({
          manager,
          scope,
          assetIds: [assetA],
          reason: 'connection_disconnected',
        }),
      );

      expect((await statusOf(queued)).status).toBe('cancelled');
      expect((await statusOf(claimed)).status).toBe('processing');
    });

    it('preserved posts of a revoked asset are held by the scheduler, not released or cancelled', async () => {
      const id = await insertPublication({
        asset: assetB,
        status: 'scheduled',
        scheduledAt: new Date(Date.now() - 60_000),
      });
      await AgencyDataSource.query(
        `UPDATE social_organic_assets SET status = 'revoked', is_publish_enabled = false WHERE id = $1`,
        [assetB],
      );
      try {
        expect(await scheduler().releaseScheduled()).toBe(0);
        expect((await statusOf(id)).status).toBe('scheduled');
      } finally {
        await AgencyDataSource.query(
          `UPDATE social_organic_assets SET status = 'active', is_publish_enabled = true WHERE id = $1`,
          [assetB],
        );
      }
    });
  });
});

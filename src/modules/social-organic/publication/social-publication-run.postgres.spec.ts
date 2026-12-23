import { randomUUID } from 'node:crypto';
import type { Repository } from 'typeorm';
import { AgencyDataSource } from '../../../database/agency-typeorm.datasource';
import { describePostgresIntegration } from '../../../testing/postgres-integration';
import { SocialPublicationEntity } from './entities/social-publication.entity';
import { SocialPublicationRunService } from './social-publication-run.service';

const run = describePostgresIntegration();

run('SocialPublicationRunService against PostgreSQL', () => {
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const planId = randomUUID();
  const contentItemId = randomUUID();
  const connectionId = randomUUID();
  const assetId = randomUUID();

  let repository: Repository<SocialPublicationEntity>;
  let service: SocialPublicationRunService;
  let other: SocialPublicationRunService;

  const build = () =>
    new SocialPublicationRunService(repository, AgencyDataSource);

  async function insertPublication(overrides: Record<string, unknown> = {}) {
    const id = randomUUID();
    const publicationAssetId =
      (overrides.assetId as string | undefined) ?? assetId;

    await AgencyDataSource.query(
      `INSERT INTO social_publications
         ("id", "tenant_id", "workspace_id", "agency_client_id",
          "content_item_id", "destination_id", "provider", "connection_id",
          "asset_id", "external_asset_id", "status", "scheduled_at",
          "payload_snapshot", "payload_hash", "idempotency_key",
          "available_at", "attempts", "max_attempts", "locked_at", "locked_by")
       VALUES ($1, $2, $3, NULL, $4, NULL, 'meta', $5, $6, $7, $8, $9,
               '{}'::jsonb, $10, $11, $12, $13, $14, $15, $16)`,
      [
        id,
        tenantId,
        workspaceId,
        contentItemId,
        connectionId,
        publicationAssetId,
        `external-${publicationAssetId}`,
        overrides.status ?? 'queued',
        overrides.scheduledAt ?? new Date(),
        'a'.repeat(64),
        `key-${id}`,
        overrides.availableAt ?? new Date(),
        overrides.attempts ?? 0,
        overrides.maxAttempts ?? 5,
        overrides.lockedAt ?? null,
        overrides.lockedBy ?? null,
      ],
    );

    return id;
  }

  async function rowOf(id: string) {
    const rows: unknown[] = await AgencyDataSource.query(
      `SELECT status, attempts, locked_at, locked_by, last_error_code,
              failure_reason, external_publication_id
         FROM social_publications
        WHERE id = $1`,
      [id],
    );

    return rows[0] as {
      status: string;
      attempts: number;
      locked_at: Date | null;
      locked_by: string | null;
      last_error_code: string | null;
      failure_reason: string | null;
      external_publication_id: string | null;
    };
  }

  const clearPublications = () =>
    AgencyDataSource.query(
      `DELETE FROM social_publications WHERE content_item_id = $1`,
      [contentItemId],
    );

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();

    repository = AgencyDataSource.getRepository(SocialPublicationEntity);
    service = build();
    other = build();

    await AgencyDataSource.query(
      `INSERT INTO social_plans
         (id, tenant_id, workspace_id, title, period_start, period_end)
       VALUES ($1, $2, $3, 'P2 test plan', '2026-09-01', '2026-09-30')`,
      [planId, tenantId, workspaceId],
    );
    await AgencyDataSource.query(
      `INSERT INTO social_content_items
         (id, tenant_id, workspace_id, plan_id, title)
       VALUES ($1, $2, $3, $4, 'P2 test content')`,
      [contentItemId, tenantId, workspaceId, planId],
    );
    await AgencyDataSource.query(
      `INSERT INTO social_organic_connections
         (id, tenant_id, workspace_id, provider, authorization_method)
       VALUES ($1, $2, $3, 'meta', 'oauth_user')`,
      [connectionId, tenantId, workspaceId],
    );
    await AgencyDataSource.query(
      `INSERT INTO social_organic_assets
         (id, tenant_id, workspace_id, connection_id, provider, asset_type,
          external_asset_id, status, is_publish_enabled)
       VALUES ($1, $2, $3, $4, 'meta', 'facebook_page', $5, 'active', true)`,
      [assetId, tenantId, workspaceId, connectionId, `external-${assetId}`],
    );
  });

  afterAll(async () => {
    try {
      await clearPublications();
      await AgencyDataSource.query(
        `DELETE FROM social_organic_assets WHERE id = $1`,
        [assetId],
      );
      await AgencyDataSource.query(
        `DELETE FROM social_organic_connections WHERE id = $1`,
        [connectionId],
      );
      await AgencyDataSource.query(`DELETE FROM social_plans WHERE id = $1`, [
        planId,
      ]);
    } finally {
      if (AgencyDataSource.isInitialized) await AgencyDataSource.destroy();
    }
  });

  const setAssetHealth = (status: string | null) =>
    AgencyDataSource.query(
      `UPDATE social_organic_assets SET last_health_status = $2 WHERE id = $1`,
      [assetId, status],
    );

  beforeEach(async () => {
    await clearPublications();
    await setAssetHealth(null);
  });

  it('lets exactly one of two workers claim one row', async () => {
    const id = await insertPublication();

    const [mine, theirs] = await Promise.all([
      service.claim({ workerId: 'worker-a', limit: 1 }),
      other.claim({ workerId: 'worker-b', limit: 1 }),
    ]);
    const claimed = [...mine, ...theirs];

    expect(claimed.map((row) => row.id)).toEqual([id]);
    expect((await rowOf(id)).attempts).toBe(1);
  });

  it('23/24. MA4 — a queued publication for an unhealthy asset is not leased', async () => {
    await setAssetHealth('unhealthy');
    const id = await insertPublication({ status: 'queued' });

    const claimed = await service.claim({ workerId: 'worker-a', limit: 5 });

    expect(claimed).toEqual([]);
    expect((await rowOf(id)).status).toBe('queued');
  });

  it('25. a healthy asset publication is leased', async () => {
    await setAssetHealth('healthy');
    const id = await insertPublication({ status: 'queued' });

    const claimed = await service.claim({ workerId: 'worker-a', limit: 5 });

    expect(claimed.map((row) => row.id)).toEqual([id]);
  });

  it('26. a degraded asset publication is leased', async () => {
    await setAssetHealth('degraded');
    const id = await insertPublication({ status: 'queued' });

    const claimed = await service.claim({ workerId: 'worker-a', limit: 5 });

    expect(claimed.map((row) => row.id)).toEqual([id]);
  });

  it('27. NULL/unobserved health does not block leasing', async () => {
    await setAssetHealth(null);
    const id = await insertPublication({ status: 'queued' });

    const claimed = await service.claim({ workerId: 'worker-a', limit: 5 });

    expect(claimed.map((row) => row.id)).toEqual([id]);
  });

  it('29. recovery to healthy makes an existing queued publication claimable again', async () => {
    await setAssetHealth('unhealthy');
    const id = await insertPublication({ status: 'queued' });

    expect(await service.claim({ workerId: 'worker-a', limit: 5 })).toEqual([]);

    await setAssetHealth('healthy');

    const claimed = await service.claim({ workerId: 'worker-a', limit: 5 });
    expect(claimed.map((row) => row.id)).toEqual([id]);
  });

  it('28. an unhealthy asset A does not block a healthy asset B', async () => {
    const otherAssetId = randomUUID();
    await AgencyDataSource.query(
      `INSERT INTO social_organic_assets
         (id, tenant_id, workspace_id, connection_id, provider, asset_type,
          external_asset_id, status, is_publish_enabled, last_health_status)
       VALUES ($1, $2, $3, $4, 'meta', 'facebook_page', $5, 'active', true,
               'healthy')`,
      [
        otherAssetId,
        tenantId,
        workspaceId,
        connectionId,
        `external-${otherAssetId}`,
      ],
    );

    try {
      await setAssetHealth('unhealthy');
      await insertPublication({ status: 'queued' });
      const healthyId = await insertPublication({
        status: 'queued',
        assetId: otherAssetId,
      });

      const claimed = await service.claim({ workerId: 'worker-a', limit: 5 });

      expect(claimed.map((row) => row.id)).toEqual([healthyId]);
    } finally {
      await clearPublications();
      await AgencyDataSource.query(
        `DELETE FROM social_organic_assets WHERE id = $1`,
        [otherAssetId],
      );
    }
  });

  it('30. FOR UPDATE SKIP LOCKED / disjoint-claim semantics are preserved with the health join', async () => {
    await setAssetHealth('healthy');
    const id = await insertPublication({ status: 'queued' });

    const [mine, theirs] = await Promise.all([
      service.claim({ workerId: 'worker-a', limit: 1 }),
      other.claim({ workerId: 'worker-b', limit: 1 }),
    ]);
    const claimed = [...mine, ...theirs];

    expect(claimed.map((row) => row.id)).toEqual([id]);
  });

  it('rejects the original worker write after lease recovery and re-claim', async () => {
    const id = await insertPublication({
      status: 'processing',
      attempts: 1,
      lockedAt: new Date(Date.now() - 60 * 60_000),
      lockedBy: 'worker-expired',
    });
    const checker = {
      checkExisting: jest.fn(() =>
        Promise.resolve({ outcome: 'absent' as const }),
      ),
    };

    await service.recoverStale({ checker });
    await other.claim({ workerId: 'worker-current', limit: 1 });

    const applied = await service.markPublished({
      publicationId: id,
      lockedBy: 'worker-expired',
      identity: {
        publishedAt: new Date(),
        externalPublicationId: 'must-not-land',
        externalPermalink: null,
      },
    });

    expect(checker.checkExisting).toHaveBeenCalledTimes(1);
    expect(applied).toBe(false);
    expect(await rowOf(id)).toMatchObject({
      status: 'processing',
      locked_by: 'worker-current',
      external_publication_id: null,
    });
  });

  it('records provider-confirmed success instead of reclaiming a stale row', async () => {
    const id = await insertPublication({
      status: 'processing',
      attempts: 1,
      lockedAt: new Date(Date.now() - 60 * 60_000),
      lockedBy: 'worker-expired',
    });

    const result = await service.recoverStale({
      checker: {
        checkExisting: () =>
          Promise.resolve({
            outcome: 'published' as const,
            publishedAt: new Date(),
            externalPublicationId: 'external-publication-a',
            externalPermalink: 'https://example.test/post/a',
          }),
      },
    });

    expect(result).toMatchObject({ published: 1, requeued: 0 });
    expect(await rowOf(id)).toMatchObject({
      status: 'published',
      locked_by: null,
      external_publication_id: 'external-publication-a',
    });
    expect(await other.claim({ workerId: 'worker-b', limit: 1 })).toEqual([]);
  });

  it('releases only schedules whose Lyra time is due', async () => {
    const due = await insertPublication({
      status: 'scheduled',
      scheduledAt: new Date(Date.now() - 60_000),
      availableAt: new Date(Date.now() + 60 * 60_000),
    });
    const future = await insertPublication({
      status: 'scheduled',
      scheduledAt: new Date(Date.now() + 60 * 60_000),
    });

    await expect(service.releaseScheduled()).resolves.toBe(1);
    expect((await rowOf(due)).status).toBe('queued');
    expect((await rowOf(future)).status).toBe('scheduled');
  });

  describe('recovery protection when releasing schedules', () => {
    const extraAssetIds: string[] = [];
    const extraConnectionIds: string[] = [];

    async function insertAsset(
      overrides: {
        status?: string;
        isPublishEnabled?: boolean;
        health?: string | null;
      } = {},
    ) {
      const id = randomUUID();
      extraAssetIds.push(id);
      await AgencyDataSource.query(
        `INSERT INTO social_organic_assets
           (id, tenant_id, workspace_id, connection_id, provider, asset_type,
            external_asset_id, status, is_publish_enabled, last_health_status)
         VALUES ($1, $2, $3, $4, 'meta', 'facebook_page', $5, $6, $7, $8)`,
        [
          id,
          tenantId,
          workspaceId,
          connectionId,
          `external-${id}`,
          overrides.status ?? 'active',
          overrides.isPublishEnabled ?? true,
          overrides.health ?? null,
        ],
      );
      return id;
    }

    /** A schedule made 10 days ago for a time that has since passed by `lateMs`. */
    async function insertDue(assetOverride: string, lateMs: number) {
      const id = await insertPublication({
        status: 'scheduled',
        assetId: assetOverride,
        scheduledAt: new Date(Date.now() - lateMs),
      });
      await AgencyDataSource.query(
        `UPDATE social_publications SET created_at = now() - interval '10 days' WHERE id = $1`,
        [id],
      );
      return id;
    }

    afterEach(async () => {
      await clearPublications();
      if (extraAssetIds.length > 0) {
        await AgencyDataSource.query(
          `DELETE FROM social_organic_assets WHERE id = ANY($1::uuid[])`,
          [extraAssetIds.splice(0)],
        );
      }
      if (extraConnectionIds.length > 0) {
        await AgencyDataSource.query(
          `DELETE FROM social_organic_connections WHERE id = ANY($1::uuid[])`,
          [extraConnectionIds.splice(0)],
        );
      }
    });

    it('holds a schedule that missed its time by more than the limit, and lets an explicit publish-now release it exactly once', async () => {
      const healthy = await insertAsset();
      const onTime = await insertDue(healthy, 5 * 60_000);
      const late = await insertDue(healthy, 3 * 60 * 60_000);

      await expect(service.releaseScheduled()).resolves.toBe(1);
      expect((await rowOf(onTime)).status).toBe('queued');
      expect((await rowOf(late)).status).toBe('scheduled');
      await expect(service.releaseScheduled()).resolves.toBe(0);

      // What `publishNow` persists: the due time moves to now.
      await AgencyDataSource.query(
        `UPDATE social_publications SET scheduled_at = now() WHERE id = $1`,
        [late],
      );
      await expect(service.releaseScheduled()).resolves.toBe(1);
      await expect(service.releaseScheduled()).resolves.toBe(0);
      expect((await rowOf(late)).status).toBe('queued');
    });

    it('still releases a schedule created with a time already in the past', async () => {
      const healthy = await insertAsset();
      const id = await insertPublication({
        status: 'scheduled',
        assetId: healthy,
        scheduledAt: new Date(Date.now() - 3 * 60 * 60_000),
      });

      await expect(service.releaseScheduled()).resolves.toBe(1);
      expect((await rowOf(id)).status).toBe('queued');
    });

    it('keeps schedules of offline channels untouched, then releases them after the reconnect reuses the same asset', async () => {
      const unhealthy = await insertAsset({ health: 'unhealthy' });
      const revoked = await insertAsset({
        status: 'revoked',
        isPublishEnabled: false,
      });
      const disabled = await insertAsset({ isPublishEnabled: false });
      const ids = [
        await insertDue(unhealthy, 5 * 60_000),
        await insertDue(revoked, 5 * 60_000),
        await insertDue(disabled, 5 * 60_000),
      ];

      await expect(service.releaseScheduled()).resolves.toBe(0);
      for (const id of ids) {
        expect(await rowOf(id)).toMatchObject({
          status: 'scheduled',
          attempts: 0,
          last_error_code: null,
        });
      }

      // Reconnect re-points the SAME asset row to a new connection.
      const newConnectionId = randomUUID();
      extraConnectionIds.push(newConnectionId);
      await AgencyDataSource.query(
        `INSERT INTO social_organic_connections
           (id, tenant_id, workspace_id, provider, authorization_method)
         VALUES ($1, $2, $3, 'meta', 'oauth_user')`,
        [newConnectionId, tenantId, workspaceId],
      );
      await AgencyDataSource.query(
        `UPDATE social_organic_assets
            SET connection_id = $2, status = 'active', is_publish_enabled = true,
                last_health_status = NULL
          WHERE id = ANY($1::uuid[])`,
        [[unhealthy, revoked, disabled], newConnectionId],
      );

      await expect(service.releaseScheduled()).resolves.toBe(3);
      await expect(service.releaseScheduled()).resolves.toBe(0);
      const queued = await Promise.all(ids.map((id) => rowOf(id)));
      expect(queued.map((row) => row.status)).toEqual([
        'queued',
        'queued',
        'queued',
      ]);
    });

    it('does not let one tenant channel being offline hold another tenant channel', async () => {
      const offline = await insertAsset({ health: 'unhealthy' });
      const online = await insertAsset({ health: 'healthy' });
      const held = await insertDue(offline, 5 * 60_000);
      const released = await insertDue(online, 5 * 60_000);

      await expect(service.releaseScheduled()).resolves.toBe(1);
      expect((await rowOf(held)).status).toBe('scheduled');
      expect((await rowOf(released)).status).toBe('queued');
    });
  });

  describe('claim eligibility of the asset (SOC-FIX-02.1)', () => {
    const extraAssetIds: string[] = [];

    async function insertAsset(
      overrides: {
        status?: string;
        isPublishEnabled?: boolean;
        health?: string | null;
      } = {},
    ) {
      const id = randomUUID();
      extraAssetIds.push(id);
      await AgencyDataSource.query(
        `INSERT INTO social_organic_assets
           (id, tenant_id, workspace_id, connection_id, provider, asset_type,
            external_asset_id, status, is_publish_enabled, last_health_status)
         VALUES ($1, $2, $3, $4, 'meta', 'facebook_page', $5, $6, $7, $8)`,
        [
          id,
          tenantId,
          workspaceId,
          connectionId,
          `external-${id}`,
          overrides.status ?? 'active',
          overrides.isPublishEnabled ?? true,
          overrides.health ?? null,
        ],
      );
      return id;
    }

    afterEach(async () => {
      await clearPublications();
      if (extraAssetIds.length > 0) {
        await AgencyDataSource.query(
          `DELETE FROM social_organic_assets WHERE id = ANY($1::uuid[])`,
          [extraAssetIds.splice(0)],
        );
      }
    });

    it.each([
      ['revoked', { status: 'revoked', isPublishEnabled: false }],
      ['permission_lost', { status: 'permission_lost' }],
      ['archived', { status: 'archived' }],
      ['publishing disabled', { isPublishEnabled: false }],
      ['unhealthy', { health: 'unhealthy' }],
    ])(
      'does not lease a queued publication of a %s asset and leaves it untouched',
      async (_label, overrides) => {
        const asset = await insertAsset(overrides);
        const id = await insertPublication({ assetId: asset });

        await expect(
          service.claim({ workerId: 'worker-a', limit: 5 }),
        ).resolves.toEqual([]);
        expect(await rowOf(id)).toMatchObject({
          status: 'queued',
          attempts: 0,
          locked_by: null,
          last_error_code: null,
          failure_reason: null,
        });
      },
    );

    it('does not lease a retry-pending (processing, unlocked) row of an offline asset', async () => {
      const asset = await insertAsset({ status: 'revoked' });
      const id = await insertPublication({
        assetId: asset,
        status: 'processing',
        attempts: 1,
      });

      await expect(
        service.claim({ workerId: 'worker-a', limit: 5 }),
      ).resolves.toEqual([]);
      expect(await rowOf(id)).toMatchObject({
        status: 'processing',
        attempts: 1,
      });
    });

    it('holds a post whose asset goes offline between scheduling and claim, and leases it once the same asset is reconnected', async () => {
      const asset = await insertAsset({ health: 'healthy' });
      const id = await insertPublication({
        assetId: asset,
        status: 'scheduled',
        scheduledAt: new Date(Date.now() - 60_000),
      });

      // The scheduler released it while the channel was fine…
      await expect(service.releaseScheduled()).resolves.toBe(1);
      // …then the user disconnected preserving the schedules.
      await AgencyDataSource.query(
        `UPDATE social_organic_assets
            SET status = 'revoked', is_publish_enabled = false
          WHERE id = $1`,
        [asset],
      );

      await expect(
        service.claim({ workerId: 'worker-a', limit: 5 }),
      ).resolves.toEqual([]);
      expect(await rowOf(id)).toMatchObject({ status: 'queued', attempts: 0 });

      await AgencyDataSource.query(
        `UPDATE social_organic_assets
            SET status = 'active', is_publish_enabled = true,
                last_health_status = NULL
          WHERE id = $1`,
        [asset],
      );

      const claimed = await service.claim({ workerId: 'worker-a', limit: 5 });
      expect(claimed.map((row) => row.id)).toEqual([id]);
      expect((await rowOf(id)).attempts).toBe(1);
    });

    it('does not let offline assets starve eligible ones within the batch limit', async () => {
      const offline = await insertAsset({ status: 'revoked' });
      const online = await insertAsset({ health: 'healthy' });
      for (let i = 0; i < 3; i += 1) {
        await insertPublication({
          assetId: offline,
          availableAt: new Date(Date.now() - 60_000 - i),
        });
      }
      const eligible = await insertPublication({ assetId: online });

      const claimed = await service.claim({ workerId: 'worker-a', limit: 1 });

      expect(claimed.map((row) => row.id)).toEqual([eligible]);
    });

    it('skips (without waiting) a post whose asset is being disconnected in an open transaction', async () => {
      const asset = await insertAsset({ health: 'healthy' });
      const otherAsset = await insertAsset({ health: 'healthy' });
      const held = await insertPublication({ assetId: asset });
      const free = await insertPublication({ assetId: otherAsset });

      const disconnect = AgencyDataSource.createQueryRunner();
      await disconnect.connect();
      await disconnect.startTransaction();
      try {
        // Same lock the disconnect takes before it revokes the asset.
        await disconnect.query(
          `SELECT id FROM social_organic_assets WHERE id = $1 FOR UPDATE`,
          [asset],
        );
        await disconnect.query(
          `UPDATE social_organic_assets
              SET status = 'revoked', is_publish_enabled = false
            WHERE id = $1`,
          [asset],
        );

        const timeout = new Promise<'blocked'>((resolve) =>
          setTimeout(() => resolve('blocked'), 3000),
        );
        const outcome = await Promise.race([
          service.claim({ workerId: 'worker-a', limit: 5 }),
          timeout,
        ]);

        expect(outcome).not.toBe('blocked');
        expect((outcome as Array<{ id: string }>).map((row) => row.id)).toEqual(
          [free],
        );
        expect((await rowOf(held)).status).toBe('queued');
        await disconnect.commitTransaction();
      } catch (error) {
        await disconnect.rollbackTransaction();
        throw error;
      } finally {
        await disconnect.release();
      }

      await expect(
        service.claim({ workerId: 'worker-a', limit: 5 }),
      ).resolves.toEqual([]);
      expect(await rowOf(held)).toMatchObject({
        status: 'queued',
        attempts: 0,
      });
    });

    it('leases the post after a disconnect transaction that rolled back', async () => {
      const asset = await insertAsset({ health: 'healthy' });
      const id = await insertPublication({ assetId: asset });

      const disconnect = AgencyDataSource.createQueryRunner();
      await disconnect.connect();
      await disconnect.startTransaction();
      try {
        await disconnect.query(
          `SELECT id FROM social_organic_assets WHERE id = $1 FOR UPDATE`,
          [asset],
        );
        await expect(
          service.claim({ workerId: 'worker-a', limit: 5 }),
        ).resolves.toEqual([]);
      } finally {
        await disconnect.rollbackTransaction();
        await disconnect.release();
      }

      const claimed = await service.claim({ workerId: 'worker-a', limit: 5 });
      expect(claimed.map((row) => row.id)).toEqual([id]);
    });

    it('still lets two workers claim disjoint rows of the same eligible asset', async () => {
      const asset = await insertAsset({ health: 'healthy' });
      const a = await insertPublication({ assetId: asset });
      const b = await insertPublication({ assetId: asset });

      const [mine, theirs] = await Promise.all([
        service.claim({ workerId: 'worker-a', limit: 1 }),
        other.claim({ workerId: 'worker-b', limit: 1 }),
      ]);
      const ids = [...mine, ...theirs].map((row) => row.id).sort();

      expect(ids).toEqual([a, b].sort());
    });
  });
});

import type { DataSource, Repository } from 'typeorm';
import type { SocialPublicationEntity } from './entities/social-publication.entity';
import { SocialPublicationRunService } from './social-publication-run.service';

const NOW = new Date('2026-09-06T12:00:00.000Z');
const LOCKED_AT = new Date('2026-09-06T11:00:00.000Z');

function publication(
  overrides: Partial<SocialPublicationEntity> = {},
): SocialPublicationEntity {
  return {
    id: 'publication-a',
    status: 'processing',
    attempts: 1,
    maxAttempts: 5,
    lockedBy: 'worker-a',
    lockedAt: LOCKED_AT,
    ...overrides,
  } as SocialPublicationEntity;
}

function harness(
  input: {
    queryResults?: unknown[];
    found?: SocialPublicationEntity[];
    notificationPublisher?: { publishFailure: jest.Mock };
  } = {},
) {
  const results = [...(input.queryResults ?? [])];
  const repository = {
    find: jest.fn(() => Promise.resolve(input.found ?? [])),
  };
  const query = jest.fn<Promise<unknown>, [string, unknown[]?]>(() =>
    Promise.resolve(results.shift() ?? []),
  );
  const dataSource = {
    query,
    transaction: jest.fn(),
  };
  const service = new SocialPublicationRunService(
    repository as unknown as Repository<SocialPublicationEntity>,
    dataSource as unknown as DataSource,
    input.notificationPublisher as never,
  );

  return { service, repository, dataSource };
}

describe('SocialPublicationRunService', () => {
  it('reads [rows, rowCount] correctly when releasing schedules', async () => {
    const { service, dataSource } = harness({
      queryResults: [
        [[], 0],
        [[{}], 1],
      ],
    });

    await expect(service.releaseScheduled({ now: NOW })).resolves.toBe(1);
    // Due schedules of Planner items marked `cancelled` are cancelled first.
    expect(dataSource.query.mock.calls[0][0]).toContain(
      "item.planning_status = 'cancelled'",
    );
  });

  it('holds schedules of offline channels and of posts that missed their time', async () => {
    const { service, dataSource } = harness({
      queryResults: [
        [[], 0],
        [[], 0],
      ],
    });

    await service.releaseScheduled({ now: NOW, maxLatenessMs: 30 * 60_000 });

    const [sql, params] = dataSource.query.mock.calls[1];
    expect(sql).toContain("asset.status = 'active'");
    expect(sql).toContain('asset.is_publish_enabled = true');
    expect(sql).toContain("asset.last_health_status <> 'unhealthy'");
    expect(sql).toContain('publication.scheduled_at >= $3');
    expect(sql).toContain('publication.scheduled_at < publication.created_at');
    expect(params?.[2]).toEqual(new Date('2026-09-06T11:30:00.000Z'));
  });

  it('marks the Planner item posted in the same statement that publishes', async () => {
    const { service, dataSource } = harness({
      queryResults: [[{ id: 'publication-a' }]],
    });

    await expect(
      service.markPublished({
        publicationId: 'publication-a',
        lockedBy: 'worker-a',
        identity: {
          publishedAt: NOW,
          externalPublicationId: 'external-a',
          externalPermalink: null,
        },
      }),
    ).resolves.toBe(true);
    expect(dataSource.query.mock.calls[0][0]).toContain(
      "SET planning_status = 'posted'",
    );
  });

  it('treats an empty UPDATE RETURNING pair as a rejected old-worker write', async () => {
    const { service, dataSource } = harness({ queryResults: [[[], 0]] });

    await expect(
      service.markPublished({
        publicationId: 'publication-a',
        lockedBy: 'worker-expired',
        identity: {
          publishedAt: NOW,
          externalPublicationId: 'external-a',
          externalPermalink: null,
        },
      }),
    ).resolves.toBe(false);

    expect(dataSource.query.mock.calls[0][0]).toContain('locked_by = $2');
  });

  it('persists an asynchronous container identity under the current lease and releases it for polling', async () => {
    const { service, dataSource } = harness({
      queryResults: [[[{ id: 'publication-a' }], 1]],
    });

    await expect(
      service.markProcessing({
        publicationId: 'publication-a',
        lockedBy: 'worker-a',
        externalPublicationId: 'ig-container:container-1',
        providerMetadata: { phase: 'container_processing' },
        availableAt: NOW,
      }),
    ).resolves.toBe(true);

    const [sql, params] = dataSource.query.mock.calls[0];
    expect(sql).toContain("status = 'processing'");
    expect(sql).toContain('external_publication_id = $3');
    expect(sql).toContain('locked_by = NULL');
    expect(params).toContain('ig-container:container-1');
  });

  it('runs the existence check before requeueing a stale lease', async () => {
    const row = publication();
    const { service, dataSource } = harness({
      found: [row],
      queryResults: [[[{ id: row.id }], 1]],
    });
    const checker = {
      checkExisting: jest.fn(() =>
        Promise.resolve({ outcome: 'absent' as const }),
      ),
    };

    await expect(service.recoverStale({ checker, now: NOW })).resolves.toEqual({
      published: 0,
      requeued: 1,
      failed: 0,
      skipped: 0,
    });

    expect(checker.checkExisting).toHaveBeenCalledWith(row);
    expect(checker.checkExisting.mock.invocationCallOrder[0]).toBeLessThan(
      dataSource.query.mock.invocationCallOrder[0],
    );
    expect(dataSource.query.mock.calls[0][0]).toContain('locked_by = $2');
    expect(dataSource.query.mock.calls[0][0]).toContain('locked_at = $3');
  });

  it('fails closed when a stale publication cannot be checked safely', async () => {
    const row = publication();
    const { service, dataSource } = harness({
      found: [row],
      queryResults: [[[{ id: row.id }], 1]],
    });

    await expect(
      service.recoverStale({
        checker: {
          checkExisting: () =>
            Promise.resolve({ outcome: 'unsafe_to_retry' as const }),
        },
        now: NOW,
      }),
    ).resolves.toEqual({ published: 0, requeued: 0, failed: 1, skipped: 0 });

    expect(dataSource.query.mock.calls[0][0]).toContain("status = 'failed'");
    expect(dataSource.query.mock.calls[0][0]).toContain('locked_by = $2');
    expect(dataSource.query.mock.calls[0][0]).toContain('locked_at = $5');
  });

  it('does not touch a stale lease when the safety hook throws', async () => {
    const { service, dataSource } = harness({ found: [publication()] });

    await expect(
      service.recoverStale({
        checker: {
          checkExisting: () => Promise.reject(new Error('provider down')),
        },
        now: NOW,
      }),
    ).resolves.toEqual({ published: 0, requeued: 0, failed: 0, skipped: 1 });

    expect(dataSource.query).not.toHaveBeenCalled();
  });

  it.each(['markFailed', 'reschedule'] as const)(
    'guards %s with the current lease holder',
    async (method) => {
      const { service, dataSource } = harness({
        queryResults: [[[{ id: 'publication-a' }], 1]],
      });

      if (method === 'markFailed') {
        await service.markFailed({
          publicationId: 'publication-a',
          lockedBy: 'worker-a',
          reason: 'payload_invalid',
          errorCode: 'invalid_caption',
        });
      } else {
        await service.reschedule({
          publicationId: 'publication-a',
          lockedBy: 'worker-a',
          reason: 'provider_unavailable',
          errorCode: 'provider_unavailable',
          availableAt: NOW,
        });
      }

      expect(dataSource.query.mock.calls[0][0]).toContain('locked_by = $2');
    },
  );

  it('notifies with the returned tenant scope only after a terminal failure is persisted', async () => {
    const notificationPublisher = { publishFailure: jest.fn() };
    const { service, dataSource } = harness({
      notificationPublisher,
      queryResults: [
        [
          [
            {
              id: 'publication-a',
              tenantId: 'tenant-a',
              workspaceId: 'workspace-a',
              agencyClientId: 'client-a',
              contentItemId: 'content-a',
              failureReason: 'payload_invalid',
            },
          ],
          1,
        ],
      ],
    });

    await expect(
      service.markFailed({
        publicationId: 'publication-a',
        lockedBy: 'worker-a',
        reason: 'payload_invalid',
        errorCode: 'invalid_caption',
      }),
    ).resolves.toBe(true);

    expect(dataSource.query.mock.calls[0][0]).toContain(
      'tenant_id AS "tenantId"',
    );
    expect(notificationPublisher.publishFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: 'client-a',
      }),
    );
  });
});

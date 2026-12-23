import type { Repository } from 'typeorm';
import type { SocialOrganicAssetEntity } from '../entities/social-organic-asset.entity';
import type { SocialPublicationEntity } from './entities/social-publication.entity';
import {
  resolveChannelCondition,
  type ChannelConditionInput,
} from './social-publication-channel-condition';
import { SocialPublicationService } from './social-publication.service';
import { toSocialPublicationView } from './views/social-publication.view';
import { toSocialOrganicAssetView } from '../connections/views/social-organic-connection.view';

const healthyChannel: ChannelConditionInput = {
  assetStatus: 'active',
  isPublishEnabled: true,
  lastHealthStatus: 'healthy',
  connectionStatus: 'connected',
  credentialRemoved: false,
};

describe('resolveChannelCondition', () => {
  it('healthy channel is ok', () => {
    expect(resolveChannelCondition(healthyChannel)).toBe('ok');
  });

  it('never-checked health (NULL after a reconnect) is not a warning', () => {
    expect(
      resolveChannelCondition({ ...healthyChannel, lastHealthStatus: null }),
    ).toBe('ok');
  });

  it('degraded is not held by the scheduler, so it is not a warning either', () => {
    expect(
      resolveChannelCondition({
        ...healthyChannel,
        lastHealthStatus: 'degraded',
      }),
    ).toBe('ok');
  });

  it('unhealthy channel puts the post at risk', () => {
    expect(
      resolveChannelCondition({
        ...healthyChannel,
        lastHealthStatus: 'unhealthy',
      }),
    ).toBe('channel_unhealthy');
  });

  it.each([
    [{ credentialRemoved: true }],
    [{ connectionStatus: 'disconnected' }],
    [{ connectionStatus: 'error' }],
    [{ assetStatus: 'revoked' }],
    [{ assetStatus: 'permission_lost' }],
  ])('requires a connection for %j', (override) => {
    expect(resolveChannelCondition({ ...healthyChannel, ...override })).toBe(
      'connection_required',
    );
  });

  it('publishing disabled is its own condition', () => {
    expect(
      resolveChannelCondition({ ...healthyChannel, isPublishEnabled: false }),
    ).toBe('publishing_disabled');
  });

  it('a disconnected connection wins over an unhealthy or disabled asset', () => {
    expect(
      resolveChannelCondition({
        ...healthyChannel,
        credentialRemoved: true,
        isPublishEnabled: false,
        lastHealthStatus: 'unhealthy',
      }),
    ).toBe('connection_required');
  });
});

describe('SocialPublicationService.channelConditions', () => {
  function publication(
    id: string,
    assetId: string,
    status: string,
  ): SocialPublicationEntity {
    return {
      id,
      assetId,
      status,
      tenantId: 'tenant-a',
    } as unknown as SocialPublicationEntity;
  }

  function asset(
    id: string,
    overrides: Record<string, unknown> = {},
    connection: Record<string, unknown> = {},
  ) {
    return {
      id,
      status: 'active',
      isPublishEnabled: true,
      lastHealthStatus: 'healthy',
      connection: {
        connectionStatus: 'connected',
        credentialRemovedAt: null,
        ...connection,
      },
      ...overrides,
    } as unknown as SocialOrganicAssetEntity;
  }

  function build(assets: SocialOrganicAssetEntity[]) {
    const query: Record<string, jest.Mock> = {};
    for (const method of ['innerJoin', 'select', 'where', 'andWhere']) {
      query[method] = jest.fn(() => query);
    }
    query.getMany = jest.fn(async () => assets);
    const repository = { createQueryBuilder: jest.fn(() => query) };
    const service = new SocialPublicationService(
      {} as never,
      {} as never,
      {} as never,
      repository as unknown as Repository<SocialOrganicAssetEntity>,
      {} as never,
      {} as never,
    );
    return { service, query, repository };
  }

  it('evaluates the five channel states of pending posts and ignores finished ones', async () => {
    const { service, query } = build([
      asset('a-healthy'),
      asset('a-null', { lastHealthStatus: null }),
      asset('a-unhealthy', { lastHealthStatus: 'unhealthy' }),
      asset(
        'a-disconnected',
        { status: 'revoked' },
        { credentialRemovedAt: new Date() },
      ),
      asset('a-disabled', { isPublishEnabled: false }),
    ]);

    const result = await service.channelConditions([
      publication('p1', 'a-healthy', 'scheduled'),
      publication('p2', 'a-null', 'scheduled'),
      publication('p3', 'a-unhealthy', 'scheduled'),
      publication('p4', 'a-disconnected', 'scheduled'),
      publication('p5', 'a-disabled', 'queued'),
      publication('p6', 'a-unhealthy', 'published'),
      publication('p7', 'a-disconnected', 'cancelled'),
    ]);

    expect(Object.fromEntries(result)).toEqual({
      p1: 'ok',
      p2: 'ok',
      p3: 'channel_unhealthy',
      p4: 'connection_required',
      p5: 'publishing_disabled',
      p6: null,
      p7: null,
    });
    // One lookup for all pending assets, restricted to the caller's tenant.
    expect(query.where).toHaveBeenCalledWith('asset.id IN (:...assetIds)', {
      assetIds: [
        'a-healthy',
        'a-null',
        'a-unhealthy',
        'a-disconnected',
        'a-disabled',
      ],
    });
    expect(query.andWhere).toHaveBeenCalledWith('asset.tenantId = :tenantId', {
      tenantId: 'tenant-a',
    });
  });

  it('does not query when nothing is pending, and invents no diagnosis for an unknown asset', async () => {
    const { service, repository } = build([]);

    expect(
      Object.fromEntries(
        await service.channelConditions([publication('p1', 'a1', 'published')]),
      ),
    ).toEqual({ p1: null });
    expect(repository.createQueryBuilder).not.toHaveBeenCalled();

    expect(
      Object.fromEntries(
        await service.channelConditions([
          publication('p2', 'ghost', 'scheduled'),
        ]),
      ),
    ).toEqual({ p2: null });
  });

  it('selects state columns only: never a token or provider message', async () => {
    const { service, query } = build([asset('a1')]);

    await service.channelConditions([publication('p1', 'a1', 'scheduled')]);

    const selected = (query.select.mock.calls[0] as [string[]])[0].join(' ');
    expect(selected).not.toMatch(/token|encrypted|lastError|metadata/i);
  });
});

describe('toSocialPublicationView channelCondition', () => {
  const entity = { id: 'p1', status: 'scheduled' } as SocialPublicationEntity;

  it('is absent unless the caller evaluated it, and never leaks credentials', () => {
    expect(toSocialPublicationView(entity)).not.toHaveProperty(
      'channelCondition',
    );
    expect(toSocialPublicationView(entity, 'channel_unhealthy')).toMatchObject({
      channelCondition: 'channel_unhealthy',
    });
    expect(toSocialPublicationView(entity, null)).toMatchObject({
      channelCondition: null,
    });
  });
});

describe('toSocialOrganicAssetView healthStatus', () => {
  const asset = (lastHealthStatus: string | null) =>
    ({
      id: 'asset-1',
      assetType: 'facebook_page',
      externalAssetId: 'external-1234567',
      displayName: 'Page',
      username: null,
      avatarUrl: null,
      status: 'active',
      isPublishEnabled: true,
      assetTimezone: null,
      lastHealthStatus,
      assetTokenEncrypted: 'cipher',
    }) as unknown as SocialOrganicAssetEntity;

  it('exposes only the verdict: null stays null and nothing secret leaks', () => {
    expect(toSocialOrganicAssetView(asset(null)).healthStatus).toBeNull();
    const view = toSocialOrganicAssetView(asset('unhealthy'));
    expect(view.healthStatus).toBe('unhealthy');
    expect(JSON.stringify(view)).not.toMatch(/cipher|assetTokenEncrypted/);
  });
});

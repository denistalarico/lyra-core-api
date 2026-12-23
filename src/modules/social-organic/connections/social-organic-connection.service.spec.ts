/* eslint-disable @typescript-eslint/require-await -- repository doubles intentionally mirror async TypeORM methods. */
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { IsNull, type DataSource, type Repository } from 'typeorm';
import { SettingsCryptoService } from '../../../common/crypto/settings-crypto.service';
import { SocialOrganicCredentialResolver } from '../credentials';
import {
  SocialOrganicAssetEntity,
  SocialOrganicConnectionEntity,
} from '../entities';
import {
  SocialOrganicConnectionService,
  SocialOrganicPublicationCancellationHook,
} from './social-organic-connection.service';
import {
  SocialOrganicOAuthProviderHooks,
  SocialOrganicOAuthProviderRegistry,
} from './social-organic-oauth.provider';

function builder(one: unknown, many: unknown[] = []) {
  const query: Record<string, jest.Mock> = {};

  for (const method of [
    'addSelect',
    'leftJoinAndSelect',
    'where',
    'andWhere',
    'setLock',
    'orderBy',
    'addOrderBy',
  ]) {
    query[method] = jest.fn(() => query);
  }

  query.getOne = jest.fn(async () => one);
  query.getMany = jest.fn(async () => many);
  return query;
}

describe('SocialOrganicConnectionService', () => {
  const originalKey = process.env.SETTINGS_ENCRYPTION_KEY;

  beforeAll(() => {
    process.env.SETTINGS_ENCRYPTION_KEY = 'organic-disconnect-test-key';
  });

  afterAll(() => {
    if (originalKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = originalKey;
  });

  it('revokes best effort, clears every credential, preserves rows and invokes the P1 hook only on the explicit cancel choice', async () => {
    const crypto = new SettingsCryptoService();
    const connection = {
      id: 'connection-id',
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      agencyClientId: null,
      provider: 'network_alpha',
      connectionStatus: 'connected',
      authorizationMethod: 'oauth_business',
      credentialVersion: 1,
      accessTokenEncrypted: crypto.encrypt('connection-token'),
      refreshTokenEncrypted: crypto.encrypt('refresh-token'),
      tokenExpiresAt: new Date(Date.now() + 60_000),
      scopes: ['publish'],
      oauthStateHash: null,
      oauthExpiresAt: null,
      createdById: 'user-a',
      lastError: 'old_error',
      metadata: {},
      credentialRemovedAt: null,
      assets: [],
      createdAt: new Date('2026-09-01T00:00:00.000Z'),
      updatedAt: new Date('2026-09-01T00:00:00.000Z'),
    } as SocialOrganicConnectionEntity;
    const asset = {
      id: 'asset-id',
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      agencyClientId: null,
      connectionId: connection.id,
      connection,
      provider: connection.provider,
      assetType: 'profile',
      externalAssetId: 'external-asset',
      displayName: 'Profile',
      username: null,
      avatarUrl: null,
      assetTokenEncrypted: crypto.encrypt('asset-token'),
      assetTokenExpiresAt: new Date(Date.now() + 60_000),
      isPublishEnabled: true,
      capabilitiesSnapshot: {},
      status: 'active',
      lastHealthCheckAt: null,
      lastHealthStatus: null,
      metadata: {},
      createdAt: new Date('2026-09-01T00:00:00.000Z'),
      updatedAt: new Date('2026-09-01T00:00:00.000Z'),
    } as SocialOrganicAssetEntity;
    const connectionQuery = builder(connection);
    const assetQuery = builder(null, [asset]);
    const connectionRepository = {
      createQueryBuilder: jest.fn(() => connectionQuery),
      save: jest.fn(async (row: SocialOrganicConnectionEntity) => row),
    };
    const assetRepository = {
      createQueryBuilder: jest.fn(() => assetQuery),
      save: jest.fn(async (rows: SocialOrganicAssetEntity[]) => rows),
    };
    const manager = {
      getRepository: (entity: unknown) =>
        entity === SocialOrganicConnectionEntity
          ? connectionRepository
          : assetRepository,
    };
    const dataSource = {
      transaction: jest.fn(async (callback: (value: unknown) => unknown) =>
        callback(manager),
      ),
    };
    const providerHooks: SocialOrganicOAuthProviderHooks = {
      configuration: {
        provider: connection.provider,
        authorizationMethod: 'oauth_business',
        scopes: [],
        loginConfig: {},
        callbackUrl: new URL('https://api.example.test/callback'),
        frontendRedirectUrl: new URL('https://app.example.test/settings'),
      },
      buildAuthorizationUrl: jest.fn(() => ''),
      exchangeCode: jest.fn(),
      discoverAssets: jest.fn(),
      prepareAsset: jest.fn(),
      revokeAuthorization: jest.fn(async () => {
        throw new Error('provider detail');
      }),
    };
    const cancellation: SocialOrganicPublicationCancellationHook = {
      cancelForAssets: jest.fn(async () => 3),
      countPendingByAsset: jest.fn(async () => new Map()),
    };
    const service = new SocialOrganicConnectionService(
      {} as Repository<SocialOrganicConnectionEntity>,
      {} as Repository<SocialOrganicAssetEntity>,
      dataSource as unknown as DataSource,
      new SocialOrganicCredentialResolver(
        {} as Repository<SocialOrganicAssetEntity>,
        {} as Repository<SocialOrganicConnectionEntity>,
        crypto,
      ),
      new SocialOrganicOAuthProviderRegistry([providerHooks]),
      cancellation,
    );

    const view = await service.disconnect({
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      agencyClientId: null,
      connectionId: connection.id,
      scheduledPublications: 'cancel',
      actorUserId: 'user-a',
    });

    // eslint-disable-next-line @typescript-eslint/unbound-method
    const revokeAuthorization = providerHooks.revokeAuthorization as jest.Mock;
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const cancelForAssets = cancellation.cancelForAssets as jest.Mock;
    expect(revokeAuthorization).toHaveBeenCalledWith({
      connectionAccessToken: 'connection-token',
      refreshToken: 'refresh-token',
      assets: [
        { externalAssetId: 'external-asset', accessToken: 'asset-token' },
      ],
    });
    expect(connection.connectionStatus).toBe('disconnected');
    expect(connection.accessTokenEncrypted).toBeNull();
    expect(connection.refreshTokenEncrypted).toBeNull();
    expect(connection.credentialRemovedAt).toBeInstanceOf(Date);
    expect(asset.status).toBe('revoked');
    expect(asset.assetTokenEncrypted).toBeNull();
    expect(asset.isPublishEnabled).toBe(false);
    expect(connectionRepository.save).toHaveBeenCalledWith(connection);
    expect(assetRepository.save).toHaveBeenCalledWith([asset]);
    expect(cancelForAssets).toHaveBeenCalledWith({
      manager,
      scope: {
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        companyContextId: null,
      },
      assetIds: ['asset-id'],
      reason: 'connection_disconnected',
      actorUserId: 'user-a',
    });
    expect(view.state).toBe('disconnected');
    expect(view.cancelledPublications).toBe(3);
  });

  it('returns not found when the scoped lookup cannot see the connection', async () => {
    const connectionQuery = builder(null);
    const connectionRepository = {
      createQueryBuilder: jest.fn(() => connectionQuery),
    };
    const dataSource = {
      transaction: jest.fn(async (callback: (manager: unknown) => unknown) =>
        callback({ getRepository: () => connectionRepository }),
      ),
    };
    const service = new SocialOrganicConnectionService(
      {} as Repository<SocialOrganicConnectionEntity>,
      {} as Repository<SocialOrganicAssetEntity>,
      dataSource as unknown as DataSource,
      new SocialOrganicCredentialResolver(
        {} as Repository<SocialOrganicAssetEntity>,
        {} as Repository<SocialOrganicConnectionEntity>,
        new SettingsCryptoService(),
      ),
      new SocialOrganicOAuthProviderRegistry([]),
    );

    await expect(
      service.disconnect({
        tenantId: 'tenant-b',
        workspaceId: 'workspace-b',
        agencyClientId: 'client-b',
        connectionId: 'connection-id',
      }),
    ).rejects.toThrow('Connection not found.');

    expect(connectionQuery.andWhere).toHaveBeenCalledWith(
      'connection.agencyClientId = :agencyClientId',
      { agencyClientId: 'client-b' },
    );
  });

  describe('disconnect revocation scope', () => {
    function setup(
      hooks: Partial<SocialOrganicOAuthProviderHooks>,
      assetCount = 1,
    ) {
      const crypto = new SettingsCryptoService();
      const connection = {
        id: 'connection-id',
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        provider: 'network_alpha',
        connectionStatus: 'connected',
        authorizationMethod: 'oauth_user',
        credentialVersion: 1,
        accessTokenEncrypted: crypto.encrypt('user-token'),
        refreshTokenEncrypted: null,
        tokenExpiresAt: new Date(Date.now() + 60_000),
        scopes: ['publish'],
        oauthStateHash: null,
        oauthExpiresAt: null,
        lastError: null,
        metadata: {},
        credentialRemovedAt: null,
        assets: [],
        createdAt: new Date('2026-09-01T00:00:00.000Z'),
        updatedAt: new Date('2026-09-01T00:00:00.000Z'),
      } as unknown as SocialOrganicConnectionEntity;
      const assetRows = Array.from(
        { length: assetCount },
        (_, index) =>
          ({
            id: `asset-${index}`,
            tenantId: 'tenant-a',
            workspaceId: 'workspace-a',
            agencyClientId: null,
            connectionId: connection.id,
            connection,
            provider: connection.provider,
            externalAssetId: `external-${index}`,
            assetTokenEncrypted: crypto.encrypt(`asset-token-${index}`),
            assetTokenExpiresAt: null,
            isPublishEnabled: true,
            status: 'active',
            lastHealthStatus: 'healthy',
            metadata: {},
          }) as unknown as SocialOrganicAssetEntity,
      );
      const connectionQuery = builder(connection);
      const assetQuery = builder(null, assetRows);
      const connectionRepository = {
        createQueryBuilder: jest.fn(() => connectionQuery),
        save: jest.fn(async (row: SocialOrganicConnectionEntity) => row),
      };
      const assetRepository = {
        createQueryBuilder: jest.fn(() => assetQuery),
        save: jest.fn(async (rows: SocialOrganicAssetEntity[]) => rows),
      };
      const manager = {
        getRepository: (entity: unknown) =>
          entity === SocialOrganicConnectionEntity
            ? connectionRepository
            : assetRepository,
      };
      const providerHooks = {
        configuration: {
          provider: connection.provider,
          authorizationMethod: 'oauth_user',
          scopes: [],
          loginConfig: {},
          callbackUrl: new URL('https://api.example.test/callback'),
          frontendRedirectUrl: new URL('https://app.example.test/settings'),
        },
        buildAuthorizationUrl: jest.fn(() => ''),
        exchangeCode: jest.fn(),
        discoverAssets: jest.fn(),
        prepareAsset: jest.fn(),
        ...hooks,
      } as SocialOrganicOAuthProviderHooks;
      const cancelForAssets = jest.fn(async () => 2);
      const countPendingByAsset = jest.fn(
        async () => new Map([['asset-0', 2]]),
      );
      const service = new SocialOrganicConnectionService(
        {} as Repository<SocialOrganicConnectionEntity>,
        {} as Repository<SocialOrganicAssetEntity>,
        {
          transaction: jest.fn(async (cb: (m: unknown) => unknown) =>
            cb(manager),
          ),
        } as unknown as DataSource,
        new SocialOrganicCredentialResolver(
          {} as Repository<SocialOrganicAssetEntity>,
          {} as Repository<SocialOrganicConnectionEntity>,
          crypto,
        ),
        new SocialOrganicOAuthProviderRegistry([providerHooks]),
        {
          cancelForAssets,
          countPendingByAsset,
        } as SocialOrganicPublicationCancellationHook,
      );
      const scope = {
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        connectionId: connection.id,
      };

      return {
        service,
        scope,
        connection,
        assetRows,
        connectionQuery,
        assetQuery,
        cancelForAssets,
      };
    }

    it('never revokes the account-wide grant on a regular disconnect, yet still stops using every bound asset', async () => {
      const revokeGlobalAuthorization = jest.fn(async () => undefined);
      const { service, scope, connection, assetRows, cancelForAssets } = setup(
        { revokeGlobalAuthorization },
        3,
      );

      await service.disconnect({ ...scope, scheduledPublications: 'cancel' });

      expect(revokeGlobalAuthorization).not.toHaveBeenCalled();
      expect(connection.connectionStatus).toBe('disconnected');
      expect(connection.accessTokenEncrypted).toBeNull();
      for (const asset of assetRows) {
        expect(asset.status).toBe('revoked');
        expect(asset.isPublishEnabled).toBe(false);
        expect(asset.assetTokenEncrypted).toBeNull();
      }
      // On the explicit cancel choice the hook receives the full asset list.
      expect(cancelForAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          assetIds: ['asset-0', 'asset-1', 'asset-2'],
        }),
      );
    });

    it('revokes the account-wide grant only on the explicit opt-in, with the same payload', async () => {
      const revokeGlobalAuthorization = jest.fn(async () => undefined);
      const revokeAuthorization = jest.fn(async () => undefined);
      const { service, scope } = setup(
        { revokeGlobalAuthorization, revokeAuthorization },
        2,
      );

      await service.disconnect({ ...scope, revokeGlobalAuthorization: true });

      const expected = {
        connectionAccessToken: 'user-token',
        refreshToken: null,
        assets: [
          { externalAssetId: 'external-0', accessToken: 'asset-token-0' },
          { externalAssetId: 'external-1', accessToken: 'asset-token-1' },
        ],
      };
      expect(revokeAuthorization).toHaveBeenCalledWith(expected);
      expect(revokeGlobalAuthorization).toHaveBeenCalledWith(expected);
    });

    it('still disconnects locally when the explicit global revocation fails', async () => {
      const { service, scope, connection } = setup({
        revokeGlobalAuthorization: jest.fn(async () => {
          throw new Error('graph down');
        }),
      });

      await service.disconnect({ ...scope, revokeGlobalAuthorization: true });

      expect(connection.connectionStatus).toBe('disconnected');
    });

    it('keeps the lookup scoped to the caller tenant, workspace and client', async () => {
      const { service, scope, connectionQuery, assetQuery } = setup({});

      await service.disconnect({ ...scope, agencyClientId: 'client-a' });

      expect(connectionQuery.andWhere).toHaveBeenCalledWith(
        'connection.agencyClientId = :agencyClientId',
        { agencyClientId: 'client-a' },
      );
      expect(connectionQuery.andWhere).toHaveBeenCalledWith(
        'connection.tenantId = :tenantId',
        { tenantId: 'tenant-a' },
      );
      expect(assetQuery.andWhere).toHaveBeenCalledWith(
        'asset.tenantId = :tenantId',
        { tenantId: 'tenant-a' },
      );
    });
  });

  describe('disconnect: future publications', () => {
    // Reuses the transaction harness of the revocation-scope suite.
    function harness() {
      const crypto = new SettingsCryptoService();
      const connection = {
        id: 'connection-id',
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        provider: 'network_alpha',
        connectionStatus: 'connected',
        authorizationMethod: 'oauth_user',
        credentialVersion: 1,
        accessTokenEncrypted: crypto.encrypt('user-token'),
        refreshTokenEncrypted: null,
        tokenExpiresAt: null,
        scopes: [],
        oauthStateHash: null,
        oauthExpiresAt: null,
        lastError: null,
        metadata: {},
        credentialRemovedAt: null,
        assets: [],
        createdAt: new Date('2026-09-01T00:00:00.000Z'),
        updatedAt: new Date('2026-09-01T00:00:00.000Z'),
      } as unknown as SocialOrganicConnectionEntity;
      const asset = {
        id: 'asset-0',
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        companyContextId: null,
        connectionId: connection.id,
        connection,
        provider: connection.provider,
        assetType: 'profile',
        displayName: 'Profile',
        username: 'profile',
        externalAssetId: 'external-0',
        assetTokenEncrypted: crypto.encrypt('asset-token'),
        assetTokenExpiresAt: null,
        isPublishEnabled: true,
        status: 'active',
        lastHealthStatus: null,
        metadata: {},
      } as unknown as SocialOrganicAssetEntity;
      const connectionRepository = {
        createQueryBuilder: jest.fn(() => builder(connection)),
        save: jest.fn(async (row: unknown) => row),
        findOne: jest.fn(async () => connection),
      };
      const assetRepository = {
        createQueryBuilder: jest.fn(() => builder(null, [asset])),
        save: jest.fn(async (rows: unknown) => rows),
        find: jest.fn(async () => [asset]),
      };
      const manager = {
        getRepository: (entity: unknown) =>
          entity === SocialOrganicConnectionEntity
            ? connectionRepository
            : assetRepository,
      };
      const revokeAuthorization = jest.fn(async () => undefined);
      const providerHooks = {
        configuration: { provider: connection.provider },
        revokeAuthorization,
      } as unknown as SocialOrganicOAuthProviderHooks;
      const hook = {
        cancelForAssets: jest.fn(async () => 4),
        countPendingByAsset: jest.fn(async () => new Map([['asset-0', 4]])),
      };
      const build = (withHook = true) =>
        new SocialOrganicConnectionService(
          connectionRepository as unknown as Repository<SocialOrganicConnectionEntity>,
          assetRepository as unknown as Repository<SocialOrganicAssetEntity>,
          {
            transaction: jest.fn(async (cb: (m: unknown) => unknown) =>
              cb(manager),
            ),
          } as unknown as DataSource,
          new SocialOrganicCredentialResolver(
            {} as Repository<SocialOrganicAssetEntity>,
            {} as Repository<SocialOrganicConnectionEntity>,
            crypto,
          ),
          new SocialOrganicOAuthProviderRegistry([providerHooks]),
          withHook
            ? (hook as SocialOrganicPublicationCancellationHook)
            : undefined,
        );
      const scope = {
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        connectionId: connection.id,
      };
      return { build, hook, scope, connection, asset, revokeAuthorization };
    }

    it('preserves the publications by default: the hook is never called', async () => {
      const { build, hook, scope, asset } = harness();

      const result = await build().disconnect(scope);

      expect(hook.cancelForAssets).not.toHaveBeenCalled();
      expect(result.cancelledPublications).toBe(0);
      expect(result.state).toBe('disconnected');
      expect(asset.status).toBe('revoked');
    });

    it('preserves the publications when preserve is explicit', async () => {
      const { build, hook, scope } = harness();

      await build().disconnect({ ...scope, scheduledPublications: 'preserve' });

      expect(hook.cancelForAssets).not.toHaveBeenCalled();
    });

    it('cancels only on the explicit choice, inside the transaction, scoped to the bound assets', async () => {
      const { build, hook, scope } = harness();

      const result = await build().disconnect({
        ...scope,
        scheduledPublications: 'cancel',
        actorUserId: 'user-a',
      });

      expect(hook.cancelForAssets).toHaveBeenCalledTimes(1);
      expect(hook.cancelForAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          assetIds: ['asset-0'],
          actorUserId: 'user-a',
          scope: expect.objectContaining({
            tenantId: 'tenant-a',
            workspaceId: 'workspace-a',
            agencyClientId: null,
          }) as unknown,
        }),
      );
      expect(result.cancelledPublications).toBe(4);
    });

    it('is idempotent: repeating the cancel keeps returning a coherent result', async () => {
      const { build, hook, scope } = harness();
      hook.cancelForAssets.mockResolvedValueOnce(4).mockResolvedValueOnce(0);
      const service = build();

      const first = await service.disconnect({
        ...scope,
        scheduledPublications: 'cancel',
      });
      const second = await service.disconnect({
        ...scope,
        scheduledPublications: 'cancel',
      });

      expect(first.cancelledPublications).toBe(4);
      expect(second.cancelledPublications).toBe(0);
      expect(second.state).toBe('disconnected');
    });

    it('refuses a cancel without a registered hook before revoking anything at the provider', async () => {
      const { build, scope, revokeAuthorization, asset } = harness();

      await expect(
        build(false).disconnect({ ...scope, scheduledPublications: 'cancel' }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);

      expect(revokeAuthorization).not.toHaveBeenCalled();
      expect(asset.status).toBe('active');
    });

    it('still disconnects without a hook when the publications are preserved', async () => {
      const { build, scope } = harness();

      await expect(build(false).disconnect(scope)).resolves.toMatchObject({
        state: 'disconnected',
        cancelledPublications: 0,
      });
    });

    it('propagates a cancellation failure so the whole transaction rolls back', async () => {
      const { build, hook, scope } = harness();
      hook.cancelForAssets.mockRejectedValueOnce(new Error('db down'));

      await expect(
        build().disconnect({ ...scope, scheduledPublications: 'cancel' }),
      ).rejects.toThrow('db down');
    });

    it('previews the affected assets and pending publications without changing anything', async () => {
      const { build, hook, scope, asset, connection } = harness();

      const impact = await build().disconnectImpact(scope);

      expect(impact).toEqual({
        connectionId: 'connection-id',
        assets: [
          {
            id: 'asset-0',
            assetType: 'profile',
            displayName: 'Profile',
            username: 'profile',
            pendingPublications: 4,
          },
        ],
        pendingPublications: 4,
      });
      expect(hook.cancelForAssets).not.toHaveBeenCalled();
      expect(asset.status).toBe('active');
      expect(connection.credentialRemovedAt).toBeNull();
    });

    it('answers not found when the connection is outside the caller scope', async () => {
      const { build, scope } = harness();
      const service = build();
      (
        service as unknown as {
          connectionsRepository: { findOne: jest.Mock };
        }
      ).connectionsRepository.findOne.mockResolvedValueOnce(null);

      await expect(service.disconnectImpact(scope)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('answers not found when the assets belong to another company context', async () => {
      const { build, scope } = harness();

      await expect(
        build().disconnectImpact({ ...scope, companyContextId: 'company-b' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('updateAssetTimezone', () => {
    function assetFixture(
      overrides: Partial<SocialOrganicAssetEntity> = {},
    ): SocialOrganicAssetEntity {
      return {
        id: 'asset-id',
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        connectionId: 'connection-id',
        provider: 'network_alpha',
        assetType: 'profile',
        externalAssetId: 'external-asset',
        displayName: 'Profile',
        username: null,
        avatarUrl: null,
        assetTokenEncrypted: 'encrypted-token',
        assetTokenExpiresAt: null,
        assetTimezone: null,
        isPublishEnabled: true,
        capabilitiesSnapshot: {},
        status: 'active',
        lastHealthCheckAt: null,
        lastHealthStatus: null,
        metadata: {},
        createdAt: new Date('2026-09-01T00:00:00.000Z'),
        updatedAt: new Date('2026-09-01T00:00:00.000Z'),
        ...overrides,
      } as SocialOrganicAssetEntity;
    }

    type FindOneOptions = {
      where: {
        id: string;
        tenantId: string;
        workspaceId: string;
        agencyClientId: unknown;
      };
    };

    function harness(asset: SocialOrganicAssetEntity | null) {
      const findOne = jest.fn<
        Promise<SocialOrganicAssetEntity | null>,
        [FindOneOptions]
      >(async () => asset);
      const save = jest.fn(async (row: SocialOrganicAssetEntity) => row);
      const assetRepository = { findOne, save };
      const service = new SocialOrganicConnectionService(
        {} as Repository<SocialOrganicConnectionEntity>,
        assetRepository as unknown as Repository<SocialOrganicAssetEntity>,
        {} as DataSource,
        new SocialOrganicCredentialResolver(
          {} as Repository<SocialOrganicAssetEntity>,
          {} as Repository<SocialOrganicConnectionEntity>,
          new SettingsCryptoService(),
        ),
        new SocialOrganicOAuthProviderRegistry([]),
      );
      return { service, findOne, save };
    }

    it('1. persists a valid IANA timezone', async () => {
      const asset = assetFixture();
      const { service, save } = harness(asset);

      const view = await service.updateAssetTimezone({
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        assetId: 'asset-id',
        timezone: 'America/Sao_Paulo',
      });

      expect(asset.assetTimezone).toBe('America/Sao_Paulo');
      expect(save).toHaveBeenCalledWith(asset);
      expect(view.assetTimezone).toBe('America/Sao_Paulo');
    });

    it('2. rejects an invalid timezone string', async () => {
      const { service } = harness(assetFixture());

      await expect(
        service.updateAssetTimezone({
          tenantId: 'tenant-a',
          workspaceId: 'workspace-a',
          agencyClientId: null,
          assetId: 'asset-id',
          timezone: 'not/a-zone',
        }),
      ).rejects.toThrow('invalid_asset_timezone');
    });

    it('3. rejects a fixed UTC offset', async () => {
      const { service } = harness(assetFixture());

      await expect(
        service.updateAssetTimezone({
          tenantId: 'tenant-a',
          workspaceId: 'workspace-a',
          agencyClientId: null,
          assetId: 'asset-id',
          timezone: '-03:00',
        }),
      ).rejects.toThrow('invalid_asset_timezone');
    });

    it('4. clears the timezone on explicit null', async () => {
      const asset = assetFixture({ assetTimezone: 'America/Sao_Paulo' });
      const { service, save } = harness(asset);

      const view = await service.updateAssetTimezone({
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        assetId: 'asset-id',
        timezone: null,
      });

      expect(asset.assetTimezone).toBeNull();
      expect(save).toHaveBeenCalledWith(asset);
      expect(view.assetTimezone).toBeNull();
    });

    it('5. cross-tenant lookup is not found', async () => {
      const { service, findOne } = harness(null);

      await expect(
        service.updateAssetTimezone({
          tenantId: 'tenant-hostile',
          workspaceId: 'workspace-a',
          agencyClientId: null,
          assetId: 'asset-id',
          timezone: 'America/Sao_Paulo',
        }),
      ).rejects.toThrow('Social organic asset not found.');
      expect(findOne).toHaveBeenCalledWith({
        where: {
          id: 'asset-id',
          tenantId: 'tenant-hostile',
          workspaceId: 'workspace-a',
          agencyClientId: IsNull(),
          companyContextId: IsNull(),
        },
      });
    });

    it('6. cross-workspace lookup is not found', async () => {
      const { service } = harness(null);

      await expect(
        service.updateAssetTimezone({
          tenantId: 'tenant-a',
          workspaceId: 'workspace-hostile',
          agencyClientId: null,
          assetId: 'asset-id',
          timezone: 'America/Sao_Paulo',
        }),
      ).rejects.toThrow('Social organic asset not found.');
    });

    it('7. cross-agencyClient lookup is not found', async () => {
      const { service } = harness(null);

      await expect(
        service.updateAssetTimezone({
          tenantId: 'tenant-a',
          workspaceId: 'workspace-a',
          agencyClientId: 'client-hostile',
          assetId: 'asset-id',
          timezone: 'America/Sao_Paulo',
        }),
      ).rejects.toThrow('Social organic asset not found.');
    });

    it('8. agency-own context uses NULL agencyClientId semantics', async () => {
      const asset = assetFixture();
      const { service, findOne } = harness(asset);

      await service.updateAssetTimezone({
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        assetId: 'asset-id',
        timezone: 'America/Sao_Paulo',
      });

      const call = findOne.mock.calls[0][0];
      expect(call.where.agencyClientId).not.toBeNull();
      expect(call.where.agencyClientId).toEqual(expect.objectContaining({}));
    });

    it('9. unknown asset id is not found', async () => {
      const { service } = harness(null);

      await expect(
        service.updateAssetTimezone({
          tenantId: 'tenant-a',
          workspaceId: 'workspace-a',
          agencyClientId: null,
          assetId: 'missing-asset',
          timezone: 'America/Sao_Paulo',
        }),
      ).rejects.toThrow('Social organic asset not found.');
    });

    it('10. only assetTimezone and updated_at-managed fields change on the saved row', async () => {
      const asset = assetFixture({ status: 'active', isPublishEnabled: true });
      const snapshot = { ...asset };
      const { service } = harness(asset);

      await service.updateAssetTimezone({
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        assetId: 'asset-id',
        timezone: 'America/Sao_Paulo',
      });

      expect(asset.status).toBe(snapshot.status);
      expect(asset.isPublishEnabled).toBe(snapshot.isPublishEnabled);
      expect(asset.externalAssetId).toBe(snapshot.externalAssetId);
      expect(asset.connectionId).toBe(snapshot.connectionId);
      expect(asset.capabilitiesSnapshot).toEqual(snapshot.capabilitiesSnapshot);
    });

    it('11. credential/token field is untouched', async () => {
      const asset = assetFixture({ assetTokenEncrypted: 'still-encrypted' });
      const { service } = harness(asset);

      await service.updateAssetTimezone({
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        assetId: 'asset-id',
        timezone: 'America/Sao_Paulo',
      });

      expect(asset.assetTokenEncrypted).toBe('still-encrypted');
    });

    it('12. metadata never receives a timezone key', async () => {
      const asset = assetFixture({ metadata: { some: 'value' } });
      const { service } = harness(asset);

      await service.updateAssetTimezone({
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        assetId: 'asset-id',
        timezone: 'America/Sao_Paulo',
      });

      expect(asset.metadata).toEqual({ some: 'value' });
    });

    it('13. safe view exposes assetTimezone', async () => {
      const asset = assetFixture();
      const { service } = harness(asset);

      const view = await service.updateAssetTimezone({
        tenantId: 'tenant-a',
        workspaceId: 'workspace-a',
        agencyClientId: null,
        assetId: 'asset-id',
        timezone: 'America/Sao_Paulo',
      });

      expect(view).toEqual(
        expect.objectContaining({ assetTimezone: 'America/Sao_Paulo' }),
      );
      expect(JSON.stringify(view)).not.toMatch(/token|credential/i);
    });
  });
});

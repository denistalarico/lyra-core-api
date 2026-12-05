import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { CLIENT_AREA_EXPOSED_METADATA } from '../../common/client-area-bridge/client-area-bridge.registry';
import { ClientAreaSettingsRegistry } from '../../common/client-area-bridge/client-area-settings.registry';
import { CLIENT_AREA_INTEGRATION_PROVIDERS } from '../client-area/controllers/client-area-product-settings.controller';
import { sha256Hex } from './google-oauth.client';
import { SocialGoogleController } from './social-google.controller';
import { SocialGoogleOAuthService } from './social-google-oauth.service';

/**
 * Google and the Client Area (2026-12-05).
 *
 * The Agency routes stay closed to a `typ: client_area` token: the company's
 * Owner connects Google only through the Client Area integrations facade, and
 * every attempt it starts is bound to that Client Area session
 * (`client_area_binding`), exactly like Meta: the callback re-checks the live
 * session and Owner before Google's code is exchanged, and only that same
 * session can confirm the parked tokens.
 */
describe('Google OAuth and the Client Area', () => {
  it('exposes no Agency Google route to the Client Area bridge', () => {
    const proto = SocialGoogleController.prototype as unknown as Record<
      string,
      unknown
    >;
    const handlers = Object.getOwnPropertyNames(proto).filter(
      (name) => name !== 'constructor' && typeof proto[name] === 'function',
    );
    expect(handlers.length).toBeGreaterThanOrEqual(6);
    for (const name of handlers) {
      expect(
        Reflect.getMetadata(
          CLIENT_AREA_EXPOSED_METADATA,
          proto[name] as object,
        ),
      ).toBeUndefined();
    }
  });

  it('offers Google Ads, GA4 and YouTube through the facade', () => {
    expect(CLIENT_AREA_INTEGRATION_PROVIDERS).toEqual(
      expect.arrayContaining(['google_ads', 'google_analytics', 'youtube']),
    );
  });

  const scope = {
    tenantId: randomUUID(),
    workspaceId: randomUUID(),
    agencyClientId: randomUUID(),
    companyContextId: randomUUID(),
  };
  const userId = randomUUID();
  const clientAreaSessionId = randomUUID();
  const binding = {
    ...scope,
    userId,
    sessionId: clientAreaSessionId,
    module: 'social_campaigns' as const,
  };
  const savedFrontend = process.env.SOCIAL_FRONTEND_URL;
  beforeAll(() => {
    process.env.SOCIAL_FRONTEND_URL = 'https://agency.example.test';
  });
  afterAll(() => {
    if (savedFrontend === undefined) delete process.env.SOCIAL_FRONTEND_URL;
    else process.env.SOCIAL_FRONTEND_URL = savedFrontend;
  });

  function harness(status: 'pending' | 'awaiting_confirmation') {
    const session = {
      ...scope,
      id: randomUUID(),
      initiatedById: userId,
      product: 'ads',
      status,
      stateHash: sha256Hex('opaque-state-0123456789'),
      codeVerifierEncrypted: 'encrypted-verifier',
      nonceHash: 'nonce',
      expiresAt: new Date(Date.now() + 60_000),
      grantedScopes: [],
      accessTokenEncrypted: 'encrypted-access',
      refreshTokenEncrypted: 'encrypted-refresh',
      googleSub: 'sub',
      clientAreaBinding: binding,
    };
    const qb = {
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      setLock: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(session),
    };
    const repo = {
      createQueryBuilder: () => qb,
      save: jest.fn().mockResolvedValue(session),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((value: unknown) => value),
    };
    const dataSource = {
      transaction: (
        work: (manager: {
          getRepository: () => typeof repo;
          query: jest.Mock;
        }) => Promise<unknown>,
      ) => work({ getRepository: () => repo, query: jest.fn() }),
    };
    const google = {
      exchangeCode: jest.fn(),
      getConfig: () => ({ clientId: 'client' }),
    };
    const crypto = { decrypt: jest.fn(() => 'secret'), encrypt: jest.fn() };
    const registry = new ClientAreaSettingsRegistry();
    const liveOwner = jest.fn().mockResolvedValue(undefined);
    registry.registerOAuthValidator(liveOwner);
    const service = new SocialGoogleOAuthService(
      dataSource as never,
      google as never,
      crypto as never,
      {} as never,
      registry,
    );
    return { service, session, google, liveOwner };
  }

  it('the callback re-checks the live Owner before exchanging the code, and returns to the Client Area', async () => {
    const { service, google, liveOwner } = harness('pending');
    liveOwner.mockRejectedValueOnce(
      new UnauthorizedException('revoked or no longer Owner'),
    );
    const redirect = await service.handleCallback({
      state: 'opaque-state-0123456789',
      code: 'provider-code',
    });
    expect(google.exchangeCode).not.toHaveBeenCalled();
    expect(new URL(redirect).pathname).toBe(
      `/client-area/c/${scope.companyContextId}/settings/social-integrations`,
    );
    expect(redirect).toContain('reason=client_area_unauthorized');
    expect(redirect).not.toContain('provider-code');
  });

  it('only the Client Area session that started it can confirm', async () => {
    const agency = harness('awaiting_confirmation');
    await expect(
      agency.service.confirm({ scope, userId, sessionId: agency.session.id }),
    ).rejects.toThrow('invalid_session');

    const other = harness('awaiting_confirmation');
    await expect(
      other.service.confirm({
        scope,
        userId,
        sessionId: other.session.id,
        clientAreaSessionId: randomUUID(),
      }),
    ).rejects.toThrow('invalid_session');
    expect(other.liveOwner).not.toHaveBeenCalled();

    const revoked = harness('awaiting_confirmation');
    revoked.liveOwner.mockRejectedValueOnce(
      new UnauthorizedException('revoked or no longer Owner'),
    );
    await expect(
      revoked.service.confirm({
        scope,
        userId,
        sessionId: revoked.session.id,
        clientAreaSessionId,
      }),
    ).rejects.toThrow(UnauthorizedException);
  });
});

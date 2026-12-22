import { SocialOrganicOAuthRefreshError } from '../../connections/social-organic-oauth.provider';
import { XApiClient, XApiError } from './x-api.client';
import { XOAuthProvider } from './x-oauth.provider';
import { xCodeVerifier } from './x-oauth.support';

const app = { clientId: 'x-client', clientSecret: 'x-secret' };
const callbackUrl = new URL(
  'https://api.lyrasuite.com/api/social/organic/oauth/x/callback',
);

function build(overrides: Record<string, jest.Mock> = {}) {
  const api = {
    exchangeCode: jest.fn().mockResolvedValue({
      accessToken: 'at',
      refreshToken: 'rt',
      expiresIn: 7200,
      scope: ['tweet.read', 'tweet.write'],
    }),
    refresh: jest.fn().mockResolvedValue({
      accessToken: 'at2',
      refreshToken: 'rt2',
      expiresIn: 7200,
      scope: [],
    }),
    me: jest.fn().mockResolvedValue({
      id: '2244',
      username: 'lyra',
      name: 'Lyra Suite',
      profileImageUrl: 'https://pbs.example/p.jpg',
    }),
    ...overrides,
  };
  return {
    api,
    provider: new XOAuthProvider(api as unknown as XApiClient),
  };
}

describe('XOAuthProvider', () => {
  afterEach(() => {
    delete process.env.SOCIAL_X_SCOPES;
    delete process.env.SOCIAL_X_CLIENT_ID;
  });

  it('builds the authorization URL with PKCE S256 derived from the state', () => {
    const { provider } = build();
    const url = provider.buildAuthorizationUrl({
      loginConfig: app,
      callbackUrl,
      state: 'st-1',
    });
    expect(url.origin + url.pathname).toBe('https://x.com/i/oauth2/authorize');
    const params = Object.fromEntries(url.searchParams);
    expect(params).toMatchObject({
      response_type: 'code',
      client_id: 'x-client',
      redirect_uri: callbackUrl.toString(),
      scope: 'tweet.read tweet.write users.read media.write offline.access',
      state: 'st-1',
      code_challenge_method: 'S256',
    });
    expect(params.code_challenge).toHaveLength(43);
    // The verifier is never in the URL, and it is stable for the same state.
    expect(url.toString()).not.toContain(xCodeVerifier(app, 'st-1'));
    expect(xCodeVerifier(app, 'st-1')).toBe(xCodeVerifier(app, 'st-1'));
    expect(xCodeVerifier(app, 'st-1')).not.toBe(xCodeVerifier(app, 'st-2'));
  });

  it('accepts the scopes from SOCIAL_X_SCOPES', () => {
    process.env.SOCIAL_X_SCOPES =
      'tweet.read tweet.write users.read offline.access';
    const { provider } = build();
    const url = provider.buildAuthorizationUrl({
      loginConfig: app,
      callbackUrl,
      state: 's',
    });
    expect(url.searchParams.get('scope')).toBe(
      'tweet.read tweet.write users.read offline.access',
    );
  });

  it('exchanges the code with the verifier of the callback state', async () => {
    const { provider, api } = build();
    const grant = await provider.exchangeCode({
      loginConfig: app,
      callbackUrl,
      code: 'c-1',
      state: 'st-1',
    });
    expect(api.exchangeCode).toHaveBeenCalledWith({
      app,
      code: 'c-1',
      redirectUri: callbackUrl.toString(),
      codeVerifier: xCodeVerifier(app, 'st-1'),
    });
    expect(grant.accessToken).toBe('at');
    expect(grant.refreshToken).toBe('rt');
    expect(grant.tokenExpiresAt!.getTime()).toBeLessThan(Date.now() + 7200_000);
    expect(grant.tokenExpiresAt!.getTime()).toBeGreaterThan(
      Date.now() + 6000_000,
    );
  });

  it('refuses the exchange without a state', async () => {
    const { provider } = build();
    await expect(
      provider.exchangeCode({ loginConfig: app, callbackUrl, code: 'c' }),
    ).rejects.toThrow('x_state_required');
  });

  it('discovers the authorizing profile as the single asset', async () => {
    const { provider } = build();
    const assets = await provider.discoverAssets({ accessToken: 'at' });
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({
      externalAssetId: '2244',
      assetType: 'x_account',
      username: 'lyra',
      displayName: 'Lyra Suite',
    });
  });

  it('stores the rotated refresh token and classifies refresh failures', async () => {
    const { provider } = build();
    const grant = await provider.refreshAccessToken({
      loginConfig: app,
      refreshToken: 'rt',
    });
    expect(grant.refreshToken).toBe('rt2');

    const dead = build({
      refresh: jest.fn().mockRejectedValue(new XApiError(400, 'invalid_grant')),
    });
    await expect(
      dead.provider.refreshAccessToken({
        loginConfig: app,
        refreshToken: 'rt',
      }),
    ).rejects.toEqual(new SocialOrganicOAuthRefreshError('permanent'));

    const flaky = build({
      refresh: jest.fn().mockRejectedValue(new XApiError(503, null)),
    });
    await expect(
      flaky.provider.refreshAccessToken({
        loginConfig: app,
        refreshToken: 'rt',
      }),
    ).rejects.toEqual(new SocialOrganicOAuthRefreshError('transient'));
  });

  it('stays dormant without the app credentials', () => {
    const { provider } = build();
    expect(() => provider.configuration.loginConfig).toThrow(
      'SOCIAL_X_CLIENT_ID is not configured.',
    );
  });
});

import { Injectable } from '@nestjs/common';
import {
  SocialOrganicOAuthRefreshError,
  type SocialOrganicDiscoveredAsset,
  type SocialOrganicOAuthProviderConfiguration,
  type SocialOrganicOAuthProviderHooks,
  type SocialOrganicOAuthTokenGrant,
  type SocialOrganicRevocationInput,
} from '../../connections/social-organic-oauth.provider';
import { buildSocialOrganicFrontendRedirectUrl } from '../meta/meta-organic-oauth.support';
import { XApiClient, XApiError, type XTokenGrant } from './x-api.client';
import {
  X_ACCOUNT_ASSET_TYPE,
  X_ACCOUNT_CAPABILITIES,
  X_PROVIDER,
} from './x-capabilities';
import {
  buildXAuthorizationUrl,
  requireXAppConfig,
  requireXCallbackUrl,
  xCodeVerifier,
  xScopes,
  type XAppConfig,
} from './x-oauth.support';

/** Refresh the access token this long before it expires (it lives about two hours). */
const EARLY_RENEWAL_MS = 5 * 60_000;
const DEFAULT_LIFETIME_S = 2 * 60 * 60;

function toGrant(grant: XTokenGrant): SocialOrganicOAuthTokenGrant {
  const seconds =
    grant.expiresIn && grant.expiresIn > 0
      ? grant.expiresIn
      : DEFAULT_LIFETIME_S;
  return {
    accessToken: grant.accessToken,
    // Absent = keep the stored refresh token. X may rotate it: store the new one.
    refreshToken: grant.refreshToken,
    tokenExpiresAt: new Date(Date.now() + seconds * 1000 - EARLY_RENEWAL_MS),
    scopes: grant.scope.length ? grant.scope : xScopes(),
  };
}

/**
 * X profile authorization (OAuth 2.0 Authorization Code with PKCE). The
 * authorizing profile is the asset (one `x_account`, keyed by the X user id),
 * so selection is a single confirmation. Dormant until `SOCIAL_X_CLIENT_ID`,
 * `SOCIAL_X_CLIENT_SECRET` and `SOCIAL_X_OAUTH_CALLBACK_URL` are set.
 */
@Injectable()
export class XOAuthProvider implements SocialOrganicOAuthProviderHooks {
  readonly configuration: SocialOrganicOAuthProviderConfiguration;

  constructor(private readonly api: XApiClient) {
    // Accessors: the API boots while this optional integration is unconfigured.
    this.configuration = {
      provider: X_PROVIDER,
      authorizationMethod: 'oauth_user',
      get scopes() {
        return xScopes();
      },
      get loginConfig() {
        return requireXAppConfig();
      },
      get callbackUrl() {
        return requireXCallbackUrl();
      },
      get frontendRedirectUrl() {
        return buildSocialOrganicFrontendRedirectUrl();
      },
    };
  }

  buildAuthorizationUrl(input: {
    loginConfig: unknown;
    callbackUrl: URL;
    state: string;
  }): URL {
    return buildXAuthorizationUrl({
      app: input.loginConfig as XAppConfig,
      callbackUrl: input.callbackUrl,
      state: input.state,
    });
  }

  async exchangeCode(input: {
    loginConfig: unknown;
    callbackUrl: URL;
    code: string;
    state?: string;
  }): Promise<SocialOrganicOAuthTokenGrant> {
    const app = input.loginConfig as XAppConfig;
    if (!input.state) throw new Error('x_state_required');
    return toGrant(
      await this.api.exchangeCode({
        app,
        code: input.code,
        redirectUri: input.callbackUrl.toString(),
        codeVerifier: xCodeVerifier(app, input.state),
      }),
    );
  }

  async discoverAssets(input: {
    accessToken: string;
  }): Promise<readonly SocialOrganicDiscoveredAsset[]> {
    const profile = await this.api.me(input.accessToken);
    return [
      {
        externalAssetId: profile.id,
        assetType: X_ACCOUNT_ASSET_TYPE,
        displayName: profile.name ?? profile.username,
        username: profile.username,
        avatarUrl: profile.profileImageUrl,
        capabilities: { ...X_ACCOUNT_CAPABILITIES },
      },
    ];
  }

  prepareAsset(): Promise<{ metadata: Record<string, unknown> }> {
    // No asset token: the profile token is the only credential.
    return Promise.resolve({ metadata: {} });
  }

  async refreshAccessToken(input: {
    loginConfig: unknown;
    refreshToken: string;
  }): Promise<SocialOrganicOAuthTokenGrant> {
    try {
      return toGrant(
        await this.api.refresh({
          app: input.loginConfig as XAppConfig,
          refreshToken: input.refreshToken,
        }),
      );
    } catch (error) {
      // OAuth 2.0 `invalid_grant`: the refresh token was used, revoked or expired.
      if (error instanceof XApiError && error.problem === 'invalid_grant') {
        throw new SocialOrganicOAuthRefreshError('permanent');
      }
      throw new SocialOrganicOAuthRefreshError('transient');
    }
  }

  async revokeAuthorization(
    input: SocialOrganicRevocationInput,
  ): Promise<void> {
    const token = input.refreshToken ?? input.connectionAccessToken;
    if (!token) return;
    await this.api.revoke({ app: requireXAppConfig(), token });
  }
}

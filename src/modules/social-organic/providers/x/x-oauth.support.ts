import { createHash, createHmac } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { requireConfiguredUrl } from '../../../../common/meta/meta-oauth.support';
import { SOCIAL_X_DEFAULT_SCOPES } from './x-capabilities';

/** The X app (Developer Console → Keys and tokens → OAuth 2.0 Client ID and Secret). */
export const SOCIAL_X_CLIENT_ID_ENV = 'SOCIAL_X_CLIENT_ID';
export const SOCIAL_X_CLIENT_SECRET_ENV = 'SOCIAL_X_CLIENT_SECRET';
/** `https://api.lyrasuite.com/api/social/organic/oauth/x/callback`. */
export const SOCIAL_X_CALLBACK_URL_ENV = 'SOCIAL_X_OAUTH_CALLBACK_URL';
export const SOCIAL_X_SCOPES_ENV = 'SOCIAL_X_SCOPES';

export const X_AUTHORIZATION_ENDPOINT = 'https://x.com/i/oauth2/authorize';

export type XAppConfig = { clientId: string; clientSecret: string };

function configured(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new BadRequestException(`${name} is not configured.`);
  return value;
}

export function requireXAppConfig(): XAppConfig {
  return {
    clientId: configured(SOCIAL_X_CLIENT_ID_ENV),
    clientSecret: configured(SOCIAL_X_CLIENT_SECRET_ENV),
  };
}

export function requireXCallbackUrl(): URL {
  return requireConfiguredUrl(SOCIAL_X_CALLBACK_URL_ENV);
}

export function xScopes(): readonly string[] {
  const override = process.env[SOCIAL_X_SCOPES_ENV]?.trim();
  return override ? override.split(/\s+/u) : SOCIAL_X_DEFAULT_SCOPES;
}

/**
 * PKCE needs the verifier at the callback, where the lifecycle service has
 * only the `state`. The verifier is derived from it with the client secret:
 * nothing to store, and the state alone (visible in the URL) reveals nothing.
 */
export function xCodeVerifier(app: XAppConfig, state: string): string {
  return createHmac('sha256', app.clientSecret)
    .update(`x-pkce:${state}`)
    .digest('base64url');
}

function codeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** DOCUMENTED: `response_type`, `client_id`, `redirect_uri`, space-separated `scope`, `state`, PKCE. */
export function buildXAuthorizationUrl(input: {
  app: XAppConfig;
  callbackUrl: URL;
  state: string;
}): URL {
  const url = new URL(X_AUTHORIZATION_ENDPOINT);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.app.clientId);
  url.searchParams.set('redirect_uri', input.callbackUrl.toString());
  url.searchParams.set('scope', xScopes().join(' '));
  url.searchParams.set('state', input.state);
  url.searchParams.set(
    'code_challenge',
    codeChallenge(xCodeVerifier(input.app, input.state)),
  );
  url.searchParams.set('code_challenge_method', 'S256');
  return url;
}

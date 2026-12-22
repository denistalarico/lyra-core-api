import { Injectable } from '@nestjs/common';
import type { SocialPublicationFailureReason } from '../../publication/entities/social-publication.entity';
import type { XAppConfig } from './x-oauth.support';

/** DOCUMENTED 2026-12-22 (docs.x.com): REST host, v2. */
export const X_API_HOST = 'https://api.x.com';
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * Failure of the X API. Only the HTTP status and the problem type survive;
 * never a body, a detail text or a token.
 */
export class XApiError extends Error {
  constructor(
    readonly status: number,
    /** Last segment of `type` (`credits-depleted`, `too-many-requests`...). */
    readonly problem: string | null,
  ) {
    super(`x_${status}_${problem ?? 'unknown'}`);
    this.name = 'XApiError';
  }
}

export type XTokenGrant = {
  accessToken: string;
  refreshToken: string | null;
  /** Seconds. */
  expiresIn: number | null;
  scope: string[];
};

export type XProfile = {
  id: string;
  username: string | null;
  name: string | null;
  profileImageUrl: string | null;
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value.trim() : null;
const count = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

function basicAuth(app: XAppConfig) {
  return `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')}`;
}

function toGrant(data: Record<string, unknown>): XTokenGrant {
  const accessToken = text(data.access_token);
  if (!accessToken) throw new XApiError(200, null);
  return {
    accessToken,
    refreshToken: text(data.refresh_token),
    expiresIn: count(data.expires_in),
    scope: (text(data.scope) ?? '').split(/\s+/u).filter(Boolean),
  };
}

/** Maps an X failure to the closed `failure_reason` vocabulary. */
export function xFailure(error: unknown): {
  reason: SocialPublicationFailureReason;
  code: string;
} {
  if (!(error instanceof XApiError)) {
    return { reason: 'provider_unavailable', code: 'x_network_error' };
  }
  const code = `x_${error.problem ?? error.status}`;
  switch (error.problem) {
    case 'too-many-requests':
    case 'usage-capped':
    case 'spend-cap-reached':
      return { reason: 'rate_limited', code };
    case 'credits-depleted':
    case 'client-forbidden':
    case 'missing-scopes':
      return { reason: 'permission_lost', code };
    case 'unsupported-authentication':
    case 'user-suspended':
    case 'user-deactivated':
      return { reason: 'credential_expired', code };
    case 'invalid-request':
      return { reason: 'payload_invalid', code };
    default:
      break;
  }
  if (error.status === 401) return { reason: 'credential_expired', code };
  if (error.status === 403) return { reason: 'permission_lost', code };
  if (error.status === 429) return { reason: 'rate_limited', code };
  if (error.status === 400) return { reason: 'payload_invalid', code };
  if (error.status === 0 || error.status >= 500) {
    return { reason: 'provider_unavailable', code };
  }
  return { reason: 'unknown', code };
}

/**
 * X API v2 (api.x.com), DOCUMENTED 2026-12-22: OAuth 2.0 token exchange,
 * refresh and revoke, the authenticated user, image upload and post creation.
 * Tokens travel only in the `Authorization` header.
 */
@Injectable()
export class XApiClient {
  /** `POST /2/oauth2/token` (authorization_code, PKCE, confidential client). */
  async exchangeCode(input: {
    app: XAppConfig;
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<XTokenGrant> {
    return toGrant(
      await this.form('/2/oauth2/token', input.app, {
        code: input.code,
        grant_type: 'authorization_code',
        redirect_uri: input.redirectUri,
        code_verifier: input.codeVerifier,
      }),
    );
  }

  /** `grant_type=refresh_token`. A rotated refresh token comes back in the grant. */
  async refresh(input: {
    app: XAppConfig;
    refreshToken: string;
  }): Promise<XTokenGrant> {
    return toGrant(
      await this.form('/2/oauth2/token', input.app, {
        grant_type: 'refresh_token',
        refresh_token: input.refreshToken,
      }),
    );
  }

  async revoke(input: { app: XAppConfig; token: string }): Promise<void> {
    await this.form('/2/oauth2/revoke', input.app, { token: input.token });
  }

  async me(accessToken: string): Promise<XProfile> {
    const url = new URL(`${X_API_HOST}/2/users/me`);
    url.searchParams.set('user.fields', 'id,name,username,profile_image_url');
    const data = record(
      record(await this.send(url, accessToken, { method: 'GET' })).data,
    );
    const id = text(data.id);
    if (!id) throw new XApiError(200, null);
    return {
      id,
      username: text(data.username),
      name: text(data.name),
      profileImageUrl: text(data.profile_image_url),
    };
  }

  /** `POST /2/media/upload`: simple multipart upload of one image (≤ 5 MB). */
  async uploadImage(input: {
    accessToken: string;
    bytes: Uint8Array;
    mimeType: string;
  }): Promise<string> {
    const body = new FormData();
    body.set('media_category', 'tweet_image');
    body.set(
      'media',
      new Blob([input.bytes as BlobPart], { type: input.mimeType }),
      'media',
    );
    const payload = await this.send(
      new URL(`${X_API_HOST}/2/media/upload`),
      input.accessToken,
      { method: 'POST', body },
    );
    const id = text(record(payload.data).id);
    if (!id) throw new XApiError(200, null);
    return id;
  }

  /** `POST /2/tweets`: answers 201 with `data.id`. */
  async createPost(input: {
    accessToken: string;
    text: string | null;
    mediaIds: readonly string[];
  }): Promise<string> {
    const body: Record<string, unknown> = {};
    if (input.text) body.text = input.text;
    if (input.mediaIds.length) body.media = { media_ids: [...input.mediaIds] };
    const payload = await this.send(
      new URL(`${X_API_HOST}/2/tweets`),
      input.accessToken,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    const id = text(record(payload.data).id);
    if (!id) throw new XApiError(200, null);
    return id;
  }

  private form(path: string, app: XAppConfig, params: Record<string, string>) {
    return this.request(new URL(`${X_API_HOST}${path}`), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: basicAuth(app),
      },
      body: new URLSearchParams(params),
    });
  }

  private send(url: URL, accessToken: string, init: RequestInit) {
    return this.request(url, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        Authorization: `Bearer ${accessToken}`,
      },
    });
  }

  private async request(url: URL, init: RequestInit) {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new XApiError(0, null);
    }
    const payload = record(await response.json().catch(() => null));
    if (!response.ok) {
      const type = text(payload.type) ?? text(payload.error);
      throw new XApiError(
        response.status,
        type ? (type.split('/').pop() ?? null) : null,
      );
    }
    return payload;
  }
}

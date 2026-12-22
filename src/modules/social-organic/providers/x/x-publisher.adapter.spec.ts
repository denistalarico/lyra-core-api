import { createResolvedOrganicCredential } from '../../credentials/resolved-organic-credential';
import { SocialPublisherOperationError } from '../social-publisher.adapter';
import type { PublicationPayload } from '../social-publisher.adapter';
import { XApiClient, XApiError, xFailure } from './x-api.client';
import { xTextLength } from './x-capabilities';
import { XPublisherAdapter } from './x-publisher.adapter';

const payload = (
  over: Partial<PublicationPayload> = {},
): PublicationPayload => ({
  assetType: 'x_account',
  placement: 'feed',
  caption: 'Olá, X',
  firstComment: null,
  hashtags: [],
  cta: null,
  mediaAssetId: null,
  mediaAssetIds: [],
  scheduledAt: new Date(),
  ...over,
});

const credential = createResolvedOrganicCredential({
  assetId: 'a',
  connectionId: 'c',
  tenantId: 't',
  workspaceId: 'w',
  agencyClientId: null,
  provider: 'x',
  assetType: 'x_account',
  externalAssetId: '2244',
  scopes: [],
  credentialVersion: 1,
  accessToken: 'at',
});

function build(api: Partial<Record<keyof XApiClient, jest.Mock>> = {}) {
  return new XPublisherAdapter({
    uploadImage: jest.fn().mockResolvedValue('m-1'),
    createPost: jest.fn().mockResolvedValue('9001'),
    ...api,
  } as unknown as XApiClient);
}

describe('xTextLength', () => {
  it('counts links as 23, emoji as 2 and the rest as 1', () => {
    expect(xTextLength('olá')).toBe(3);
    expect(xTextLength('oi 👋')).toBe(5);
    expect(
      xTextLength('veja https://exemplo.com/uma/url/bem/longa/demais'),
    ).toBe(5 + 23);
  });
});

describe('XPublisherAdapter', () => {
  it('validates text-only posts and the 280 limit', () => {
    const adapter = build();
    expect(adapter.validate(payload())).toEqual({ valid: true });
    expect(adapter.validate(payload({ caption: 'a'.repeat(281) }))).toEqual({
      valid: false,
      issues: [{ field: 'caption', reason: 'caption_too_long' }],
    });
    expect(adapter.validate(payload({ caption: '  ' }))).toEqual({
      valid: false,
      issues: [{ field: 'caption', reason: 'text_or_media_required' }],
    });
    expect(adapter.validate(payload({ placement: 'story' }))).toMatchObject({
      valid: false,
    });
  });

  it('publishes a text post and builds the permalink without the username', async () => {
    const createPost = jest.fn().mockResolvedValue('9001');
    const result = await build({ createPost }).publish({
      credential,
      payload: payload(),
      preparedMedia: [],
      idempotencyKey: 'k',
    });
    expect(createPost).toHaveBeenCalledWith({
      accessToken: 'at',
      text: 'Olá, X',
      mediaIds: [],
    });
    expect(result).toMatchObject({
      outcome: 'published',
      externalPublicationId: '9001',
      externalPermalink: 'https://x.com/i/web/status/9001',
    });
  });

  it('attaches uploaded media ids to the post', async () => {
    const createPost = jest.fn().mockResolvedValue('9002');
    await build({ createPost }).publish({
      credential,
      payload: payload({ mediaAssetIds: ['m'] }),
      preparedMedia: [{ providerMediaRef: 'x-media:m-1', expiresAt: null }],
      idempotencyKey: 'k',
    });
    expect(createPost).toHaveBeenCalledWith(
      expect.objectContaining({ mediaIds: ['m-1'] }),
    );
  });

  it('maps API failures to the closed vocabulary', async () => {
    const result = await build({
      createPost: jest
        .fn()
        .mockRejectedValue(new XApiError(402, 'credits-depleted')),
    }).publish({
      credential,
      payload: payload(),
      preparedMedia: [],
      idempotencyKey: 'k',
    });
    expect(result).toEqual({
      outcome: 'failed',
      reason: 'permission_lost',
      code: 'x_credits-depleted',
    });
    expect(xFailure(new XApiError(429, null)).reason).toBe('rate_limited');
    expect(xFailure(new XApiError(401, null)).reason).toBe(
      'credential_expired',
    );
    expect(xFailure(new XApiError(0, null)).reason).toBe(
      'provider_unavailable',
    );
  });

  it('uploads an image from its source URL and returns the media reference', async () => {
    const uploadImage = jest.fn().mockResolvedValue('m-7');
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      );
    const prepared = await build({ uploadImage }).prepareMedia({
      credential,
      payload: payload(),
      sourceUrl: 'https://media.example/a.png',
      mimeType: 'image/png',
      bytes: 3,
      mediaIndex: 0,
      mediaCount: 1,
    });
    fetchMock.mockRestore();
    expect(prepared.providerMediaRef).toBe('x-media:m-7');
    expect(uploadImage).toHaveBeenCalledWith(
      expect.objectContaining({ accessToken: 'at', mimeType: 'image/png' }),
    );
  });

  it('rejects video and oversized images before any call', async () => {
    const uploadImage = jest.fn();
    const adapter = build({ uploadImage });
    const base = {
      credential,
      payload: payload(),
      sourceUrl: 'https://media.example/a',
      mediaIndex: 0,
      mediaCount: 1,
    };
    await expect(
      adapter.prepareMedia({ ...base, mimeType: 'video/mp4', bytes: 10 }),
    ).rejects.toEqual(
      new SocialPublisherOperationError(
        'media_rejected',
        'x_media_type_unsupported',
      ),
    );
    await expect(
      adapter.prepareMedia({
        ...base,
        mimeType: 'image/png',
        bytes: 6 * 1024 * 1024,
      }),
    ).rejects.toEqual(
      new SocialPublisherOperationError('media_rejected', 'x_image_too_large'),
    );
    expect(uploadImage).not.toHaveBeenCalled();
  });
});

import { Injectable } from '@nestjs/common';
import type { PublisherCapabilities } from '../provider-capabilities';
import type {
  MediaPreparationInput,
  PreparedMedia,
  PublicationExecutionInput,
  PublicationPayload,
  PublicationResult,
  SocialPublisherAdapter,
  ValidationIssue,
  ValidationResult,
} from '../social-publisher.adapter';
import { SocialPublisherOperationError } from '../social-publisher.adapter';
import { XApiClient, xFailure } from './x-api.client';
import {
  X_ACCOUNT_ASSET_TYPE,
  X_ACCOUNT_CAPABILITIES,
  X_IMAGE_MAX_BYTES,
  X_MAX_IMAGES,
  X_PROVIDER,
  X_TEXT_MAX_LENGTH,
  xTextLength,
} from './x-capabilities';

const MEDIA_PREFIX = 'x-media:';
/** DOCUMENTED: an uploaded media waits 24 h (`expires_after_secs`) for the post. */
const MEDIA_TTL_MS = 23 * 60 * 60_000;

function readMediaId(reference: string): string | null {
  return reference.startsWith(MEDIA_PREFIX)
    ? reference.slice(MEDIA_PREFIX.length) || null
    : null;
}

/**
 * X post creation (`POST /2/tweets`). Each image is uploaded in
 * `prepareMedia` (the Lyra storage URL is read and sent to X); the post is
 * created in `publish`. The answer is synchronous, so there is no
 * reconciliation: a lost response could repeat the post, hence
 * `non_retryable_after_send`.
 */
@Injectable()
export class XPublisherAdapter implements SocialPublisherAdapter {
  readonly provider = X_PROVIDER;
  readonly assetTypes = [X_ACCOUNT_ASSET_TYPE] as const;
  readonly retrySafety = 'non_retryable_after_send' as const;

  constructor(private readonly api: XApiClient) {}

  capabilities(assetType: string): PublisherCapabilities {
    if (assetType !== X_ACCOUNT_ASSET_TYPE) {
      throw new Error(`Unsupported X asset type: ${assetType}`);
    }
    return X_ACCOUNT_CAPABILITIES;
  }

  validate(input: PublicationPayload): ValidationResult {
    const issues: ValidationIssue[] = [];
    if (input.assetType !== X_ACCOUNT_ASSET_TYPE) {
      issues.push({ field: 'assetType', reason: 'unsupported_asset_type' });
    }
    if (!X_ACCOUNT_CAPABILITIES.placements.includes(input.placement)) {
      issues.push({ field: 'placement', reason: 'unsupported_placement' });
    }
    if (input.firstComment) {
      issues.push({
        field: 'firstComment',
        reason: 'unsupported_first_comment',
      });
    }
    if (input.cta) issues.push({ field: 'cta', reason: 'unsupported_cta' });
    if (input.hashtags.length > 0) {
      issues.push({ field: 'hashtags', reason: 'unsupported_hashtags' });
    }
    if (input.providerOptions !== undefined) {
      issues.push({ field: 'providerOptions', reason: 'unsupported' });
    }
    if (input.mediaAssetIds.length > X_MAX_IMAGES) {
      issues.push({ field: 'mediaAssetIds', reason: 'too_many_media_assets' });
    }
    const caption = input.caption ?? '';
    if (input.mediaAssetIds.length === 0 && !caption.trim()) {
      issues.push({ field: 'caption', reason: 'text_or_media_required' });
    }
    if (xTextLength(caption) > X_TEXT_MAX_LENGTH) {
      issues.push({ field: 'caption', reason: 'caption_too_long' });
    }
    return issues.length === 0 ? { valid: true } : { valid: false, issues };
  }

  async prepareMedia(input: MediaPreparationInput): Promise<PreparedMedia> {
    if (
      input.credential.assetType !== X_ACCOUNT_ASSET_TYPE ||
      input.payload.assetType !== X_ACCOUNT_ASSET_TYPE
    ) {
      throw new SocialPublisherOperationError(
        'payload_invalid',
        'x_asset_type_mismatch',
      );
    }
    if (!input.mimeType.startsWith('image/')) {
      throw new SocialPublisherOperationError(
        'media_rejected',
        'x_media_type_unsupported',
      );
    }
    if (input.bytes > X_IMAGE_MAX_BYTES) {
      throw new SocialPublisherOperationError(
        'media_rejected',
        'x_image_too_large',
      );
    }
    let bytes: Uint8Array;
    try {
      const response = await fetch(input.sourceUrl, {
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new Error('source_unavailable');
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch {
      throw new SocialPublisherOperationError(
        'provider_unavailable',
        'x_media_source_unavailable',
      );
    }
    try {
      const id = await this.api.uploadImage({
        accessToken: input.credential.accessToken,
        bytes,
        mimeType: input.mimeType,
      });
      return {
        providerMediaRef: `${MEDIA_PREFIX}${id}`,
        expiresAt: new Date(Date.now() + MEDIA_TTL_MS),
      };
    } catch (error) {
      const failure = xFailure(error);
      throw new SocialPublisherOperationError(failure.reason, failure.code);
    }
  }

  async publish(input: PublicationExecutionInput): Promise<PublicationResult> {
    const { credential } = input;
    if (
      credential.assetType !== X_ACCOUNT_ASSET_TYPE ||
      input.payload.assetType !== X_ACCOUNT_ASSET_TYPE
    ) {
      return {
        outcome: 'failed',
        reason: 'payload_invalid',
        code: 'x_asset_type_mismatch',
      };
    }
    const ids = input.preparedMedia.map((entry) =>
      readMediaId(entry.providerMediaRef),
    );
    if (ids.some((id) => id === null)) {
      return {
        outcome: 'failed',
        reason: 'media_rejected',
        code: 'x_prepared_media_invalid',
      };
    }
    try {
      const postId = await this.api.createPost({
        accessToken: credential.accessToken,
        text: input.payload.caption?.trim() || null,
        mediaIds: ids as string[],
      });
      return {
        outcome: 'published',
        externalPublicationId: postId,
        // `/i/web/status/{id}` resolves without knowing the username.
        externalPermalink: `https://x.com/i/web/status/${postId}`,
        publishedAt: new Date(),
        providerMetadata: { assetType: X_ACCOUNT_ASSET_TYPE },
      };
    } catch (error) {
      return { outcome: 'failed', ...xFailure(error) };
    }
  }
}

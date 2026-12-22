import type { PublisherCapabilities } from '../provider-capabilities';

/**
 * X (ex-Twitter) profiles authorized through OAuth 2.0 (Authorization Code
 * with PKCE). Phase 1: text and images. Video needs the chunked upload and
 * stays out until the integration is tested against a real app.
 */
export const X_PROVIDER = 'x';
export const X_ACCOUNT_ASSET_TYPE = 'x_account';

/**
 * `offline.access` issues the refresh token. `media.write` is the scope of
 * the v2 media upload. Overridable by `SOCIAL_X_SCOPES` (space separated) in
 * case the app's settings differ from the documentation.
 */
export const SOCIAL_X_DEFAULT_SCOPES = [
  'tweet.read',
  'tweet.write',
  'users.read',
  'media.write',
  'offline.access',
] as const;

/** DOCUMENTED: `text` is at most 280 characters unless the account has X Premium. */
export const X_TEXT_MAX_LENGTH = 280;
/** DOCUMENTED: a URL always counts as 23 characters on X. */
export const X_URL_LENGTH = 23;
/** DOCUMENTED: `tweet_image` is JPG, PNG, GIF or WEBP up to 5 MB. */
export const X_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** Phase 1 sends up to four images, the classic post layout. */
export const X_MAX_IMAGES = 4;

const EMOJI_CODE_POINT =
  /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u200D|\uFE0F|\u20E3/u;
const URL_PATTERN = /https?:\/\/\S+/gu;
/** Chinese, Japanese and Korean characters count double on X. */
const WIDE_CODE_POINT =
  /[\u1100-\u11FF\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/u;

/**
 * How X counts a post: links are 23 each, emoji and CJK characters 2, the
 * rest 1. An approximation of the documented weighted counting: the API has
 * the final word and answers 400 when the text is over.
 */
export function xTextLength(text: string): number {
  let length = 0;
  const withoutLinks = text.replace(URL_PATTERN, () => {
    length += X_URL_LENGTH;
    return '';
  });
  for (const char of withoutLinks) {
    length += EMOJI_CODE_POINT.test(char) || WIDE_CODE_POINT.test(char) ? 2 : 1;
  }
  return length;
}

export const X_ACCOUNT_CAPABILITIES: PublisherCapabilities = {
  provider: X_PROVIDER,
  assetType: X_ACCOUNT_ASSET_TYPE,
  placements: ['feed'],
  media: {
    feed: {
      acceptedMimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
      maxBytes: X_IMAGE_MAX_BYTES,
      maxItemsPerPost: X_MAX_IMAGES,
    },
  },
  supportsScheduling: true,
  supportsCaption: true,
  supportsFirstComment: false,
  supportsHashtags: false,
  requiresReconciliation: false,
  supportsRemoval: false,
};

import type { SocialPublicationStatus } from './social-publication.state';

/**
 * Operational condition of the channel behind a pending publication. It is
 * deliberately separate from the publication status: a post stays `scheduled`
 * while the channel cannot publish, and this says why it would be held.
 *
 * - `ok`: nothing known prevents publishing. Includes `last_health_status`
 *   NULL (never checked, e.g. right after a reconnect) and `degraded`:
 *   the scheduler does not hold either, so neither is a warning.
 * - `channel_unhealthy`: the last health check said `unhealthy`; the scheduler
 *   and the worker hold the post until a later check clears it.
 * - `connection_required`: the connection was disconnected/revoked/errored or
 *   the asset lost its permission; the channel must be reconnected.
 * - `publishing_disabled`: the asset is not enabled for publishing.
 */
export const SOCIAL_PUBLICATION_CHANNEL_CONDITIONS = [
  'ok',
  'channel_unhealthy',
  'connection_required',
  'publishing_disabled',
] as const;

export type SocialPublicationChannelCondition =
  (typeof SOCIAL_PUBLICATION_CHANNEL_CONDITIONS)[number];

/** Statuses for which the channel condition is meaningful. */
const PENDING_STATUSES: readonly SocialPublicationStatus[] = [
  'scheduled',
  'queued',
];

export type ChannelConditionInput = {
  assetStatus: string;
  isPublishEnabled: boolean;
  lastHealthStatus: string | null;
  connectionStatus: string;
  credentialRemoved: boolean;
};

/**
 * Mirrors what the scheduler/worker/credential resolver already require
 * (asset active + publish enabled + not `unhealthy`, connection connected with
 * a credential). Never reads tokens or provider messages.
 */
export function resolveChannelCondition(
  input: ChannelConditionInput,
): SocialPublicationChannelCondition {
  if (input.credentialRemoved || input.connectionStatus !== 'connected') {
    return 'connection_required';
  }
  if (
    input.assetStatus === 'revoked' ||
    input.assetStatus === 'permission_lost'
  ) {
    return 'connection_required';
  }
  if (input.assetStatus !== 'active' || !input.isPublishEnabled) {
    return 'publishing_disabled';
  }
  if (input.lastHealthStatus === 'unhealthy') return 'channel_unhealthy';
  return 'ok';
}

export function isChannelConditionRelevant(
  status: SocialPublicationStatus,
): boolean {
  return PENDING_STATUSES.includes(status);
}

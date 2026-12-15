import type { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import type {
  InboundSolicitationKind,
  InboundSolicitationSignal,
} from './inbound-solicitation.catalog';

/**
 * Where the filter's verdict lives (§8B.3). Flagged: `flaggedAt` while the
 * conversation is `non_lead`. A person saying "not spam" replaces the flag with
 * `trustedAt`, and the sender is never screened again in that company.
 *
 * `screeningAt` is a first contact the model still has to classify (layer 2):
 * only the ingestion opens it, so an ongoing conversation is never screened.
 * `unclearAt` is a live "unclear" verdict: no follow-up until it is settled.
 */
export const INBOUND_FILTER_METADATA_KEY = 'inboundFilter' as const;

export interface InboundFilterState {
  flaggedAt?: string;
  kind?: InboundSolicitationKind;
  signal?: InboundSolicitationSignal;
  catalogVersion?: number;
  sourceMessageId?: string;
  trustedAt?: string;
  trustedByUserId?: string | null;
  screeningAt?: string;
  /** Whose filter screened the thread at ingestion; another agent does not judge. */
  screeningAgentId?: string;
  unclearAt?: string;
}

type SuppressionView = Pick<
  InboxConversationEntity,
  'qualificationStatus' | 'metadata'
>;

export function readInboundFilter(
  conversation: Pick<InboxConversationEntity, 'metadata'> | null | undefined,
): InboundFilterState | null {
  const value: unknown = conversation?.metadata?.[INBOUND_FILTER_METADATA_KEY];
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as InboundFilterState)
    : null;
}

/** Flagged and still standing: a later manual qualification lifts it. */
export function isInboundFiltered(
  conversation: SuppressionView | null | undefined,
): boolean {
  return (
    conversation?.qualificationStatus === 'non_lead' &&
    Boolean(readInboundFilter(conversation)?.flaggedAt)
  );
}

/**
 * SQL twin of {@link isInboundFiltered}, over the `conversation` alias. Never
 * NULL, so it can be negated.
 */
export const CONVERSATION_FILTERED_SQL = `(COALESCE(conversation.qualification_status, '') = 'non_lead'
  AND COALESCE(conversation.metadata #>> '{${INBOUND_FILTER_METADATA_KEY},flaggedAt}', '') <> '')`;

/** Still a first contact: not yet classified, flagged or trusted. */
export function isInboundScreeningOpen(
  conversation: Pick<InboxConversationEntity, 'metadata'> | null | undefined,
): boolean {
  const state = readInboundFilter(conversation);
  return Boolean(state?.screeningAt && !state.flaggedAt && !state.trustedAt);
}

export function openInboundScreening(
  metadata: Record<string, unknown> | null | undefined,
  occurredAt: Date,
  agentId?: string | null,
): Record<string, unknown> {
  return recordInboundFlag(metadata, {
    screeningAt: occurredAt.toISOString(),
    ...(agentId ? { screeningAgentId: agentId } : {}),
  });
}

/** The contact proved to be one: it is never screened again. */
export function closeInboundScreening(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const next = { ...(metadata ?? {}) };
  delete next[INBOUND_FILTER_METADATA_KEY];
  return next;
}

export function recordInboundUnclear(
  metadata: Record<string, unknown> | null | undefined,
  occurredAt: Date,
): Record<string, unknown> {
  return recordInboundFlag(metadata, {
    ...readInboundFilter({ metadata: metadata ?? {} }),
    unclearAt: occurredAt.toISOString(),
  });
}

/**
 * The agent asked what an unclear sender wants and nothing relevant came yet:
 * no follow-up. A person taking the conversation over lifts it.
 */
export function isAwaitingRelevantContent(
  conversation: Pick<InboxConversationEntity, 'metadata' | 'ownershipState'>,
): boolean {
  return (
    conversation.ownershipState === 'ai_active' &&
    isInboundScreeningOpen(conversation) &&
    Boolean(readInboundFilter(conversation)?.unclearAt)
  );
}

export function recordInboundFlag(
  metadata: Record<string, unknown> | null | undefined,
  state: InboundFilterState,
): Record<string, unknown> {
  return { ...(metadata ?? {}), [INBOUND_FILTER_METADATA_KEY]: state };
}

export function trustInboundSender(
  metadata: Record<string, unknown> | null | undefined,
  userId: string | null,
): Record<string, unknown> {
  const state: InboundFilterState = {
    trustedAt: new Date().toISOString(),
    trustedByUserId: userId,
  };
  return { ...(metadata ?? {}), [INBOUND_FILTER_METADATA_KEY]: state };
}

/**
 * Nothing automated goes to this contact: not a lead, one of our own people, or
 * blocked from the conversation menu.
 */
export function isAutomatedContactSuppressed(
  conversation: SuppressionView,
): boolean {
  return (
    conversation.qualificationStatus === 'non_lead' ||
    conversation.qualificationStatus === 'internal' ||
    conversation.metadata?.blocked === true
  );
}

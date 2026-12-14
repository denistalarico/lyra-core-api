import type { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import { AGENT_CLOSE_REASONS } from '../runtime/inbox-runtime.contracts';
import type { LeadFlowRefusalKind } from './leadflow-refusal.catalog';

/**
 * Marks a conversation as "stop contacting this lead" (§8A.4).
 *
 * Stopping contact never harms the lead, so the server sets it without human
 * approval whenever the agent hands off, proposes a close, or the lead seems to
 * refuse. The follow-up gates read it when arming and when delivering. It is
 * lifted when the agent finds the refusal was only about an offer, when a
 * terminal conversation reopens as a fresh cycle, or when a person turns the
 * follow-up of the card back on.
 */
export const LEADFLOW_OUTREACH_STOPPED_METADATA_KEY =
  'leadflowOutreachStopped' as const;

export type LeadFlowOutreachStopSource =
  | 'handoff'
  | 'close_proposed'
  | 'refusal_recognized';

export interface LeadFlowOutreachStoppedState {
  at: string;
  source: LeadFlowOutreachStopSource;
  decisionId: string | null;
  sourceMessageId?: string;
  refusalKind?: LeadFlowRefusalKind;
  excerpt?: string | null;
  closeReason?: string | null;
  /** A recognized refusal the agent has not judged yet. */
  awaitingAgent?: boolean;
}

export function readLeadFlowOutreachStopped(
  conversation:
    | Pick<InboxConversationEntity, 'metadata'>
    | Record<string, unknown>
    | null
    | undefined,
): LeadFlowOutreachStoppedState | null {
  const metadata =
    conversation && 'metadata' in conversation
      ? conversation.metadata
      : conversation;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }
  const value: unknown = (metadata as Record<string, unknown>)[
    LEADFLOW_OUTREACH_STOPPED_METADATA_KEY
  ];
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as LeadFlowOutreachStoppedState)
    : null;
}

export function hasLeadFlowOutreachStopped(
  conversation: Parameters<typeof readLeadFlowOutreachStopped>[0],
): boolean {
  return readLeadFlowOutreachStopped(conversation) !== null;
}

export function recordLeadFlowOutreachStopped(
  metadata: Record<string, unknown> | null | undefined,
  state: LeadFlowOutreachStoppedState,
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    [LEADFLOW_OUTREACH_STOPPED_METADATA_KEY]: state,
  };
}

export function clearLeadFlowOutreachStopped(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const next = { ...(metadata ?? {}) };
  delete next[LEADFLOW_OUTREACH_STOPPED_METADATA_KEY];
  return next;
}

/** Why the agent's decision alone makes the server stop; null keeps going. */
export function resolveLeadFlowOutreachStop(input: {
  handoff: boolean;
  closeReason: string | null | undefined;
}): LeadFlowOutreachStopSource | null {
  if (input.handoff) return 'handoff';
  if (input.closeReason) return 'close_proposed';
  return null;
}

/**
 * What the agent's decision says about a refusal that is waiting for it. Every
 * role gives this verdict, including the ones that cannot propose a close.
 *  - confirmed: it gave a close reason, so the refusal ends the relationship;
 *  - released: it gave none, so only an offer was refused;
 *  - suspended: no verdict (handoff or unknown reason). Contact stays stopped
 *    and nothing is closed nor marked lost.
 */
export type LeadFlowRefusalReview = 'confirmed' | 'released' | 'suspended';

export function resolveLeadFlowRefusalReview(input: {
  handoff: boolean;
  closeReason: string | null | undefined;
}): LeadFlowRefusalReview {
  if (input.handoff) return 'suspended';
  if (!input.closeReason) return 'released';
  return AGENT_CLOSE_REASONS.has(input.closeReason) ? 'confirmed' : 'suspended';
}

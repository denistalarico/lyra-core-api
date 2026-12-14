import type { InboxConversationEntity } from '../entities/inbox-conversation.entity';

/**
 * Marks a conversation as "stop contacting this lead" (§8A.4).
 *
 * Stopping contact never harms the lead, so the server sets it without human
 * approval whenever the agent hands off, proposes a close, or the lead refuses.
 * The follow-up gates read it when arming and when delivering. It is lifted only
 * when a terminal conversation reopens as a fresh cycle.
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
  decisionId: string;
}

export function hasLeadFlowOutreachStopped(
  conversation:
    | Pick<InboxConversationEntity, 'metadata'>
    | Record<string, unknown>
    | null
    | undefined,
): boolean {
  const metadata =
    conversation && 'metadata' in conversation
      ? conversation.metadata
      : conversation;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return false;
  }
  const value: unknown = (metadata as Record<string, unknown>)[
    LEADFLOW_OUTREACH_STOPPED_METADATA_KEY
  ];
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

/**
 * Why the server must stop contacting, from the decision and the lead's last
 * message. Order is the strongest evidence first; null means keep going.
 */
export function resolveLeadFlowOutreachStop(input: {
  handoff: boolean;
  closeReason: string | null | undefined;
  refusalRecognized: boolean;
}): LeadFlowOutreachStopSource | null {
  if (input.refusalRecognized) return 'refusal_recognized';
  if (input.handoff) return 'handoff';
  if (input.closeReason) return 'close_proposed';
  return null;
}

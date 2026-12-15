import {
  isInboundKind,
  type InboundFilterSensitivity,
  type InboundKind,
} from '../../leadflow-agents/catalog/agent-inbound-filter.catalog';
import type { InboundSolicitationKind } from '../services/inbound-solicitation.catalog';
import type { AgentDecisionV1 } from './inbox-runtime.contracts';

/**
 * The model's side of the marketing/spam filter (§8B.3, layer 2): the model
 * classifies who is writing (`decision.inbound_kind`); everything after that is
 * the server's. These are pure functions so the runtime, the simulation and the
 * golden cases read the same rules.
 *
 * Only a first contact is screened (the ingestion opens the screening, see
 * `inbound-solicitation.state.ts`), and a company-wide mode
 * (`LEADFLOW_INBOUND_CLASSIFY_MODE`) keeps the whole layer in `shadow` —
 * recorded as "would have flagged", without effect — until the owner has
 * measured the error and flips it to `live`.
 */

export type InboundClassifyMode = 'off' | 'shadow' | 'live';

/** `shadow` unless the owner says otherwise: the model silences nobody yet. */
export function resolveInboundClassifyMode(
  value: unknown,
): InboundClassifyMode {
  const normalized =
    typeof value === 'string' ? value.trim().toLowerCase() : '';
  return normalized === 'off' || normalized === 'live' ? normalized : 'shadow';
}

/** Below this the message is answered: when in doubt, the contact is attended. */
export const INBOUND_FLAG_MIN_CONFIDENCE: Record<
  InboundFilterSensitivity,
  number
> = { balanced: 0.8, strict: 0.65 };

export type InboundClassifyIgnoredReason =
  | 'off'
  | 'disabled'
  /** Not a first contact: a conversation is never reclassified. */
  | 'not_screening'
  | 'unclassified'
  /** A refusal under review means there is a relationship (D25). */
  | 'refusal_review'
  | 'low_confidence'
  | 'no_evidence'
  /** A newer message arrived while the agent decided. */
  | 'stale_context';

export type InboundClassification =
  | {
      kind: 'none';
      inboundKind: InboundKind | null;
      reason: InboundClassifyIgnoredReason;
    }
  | { kind: 'customer' }
  /** A neutral question goes out; nothing commercial and no follow-up. */
  | { kind: 'unclear'; live: boolean }
  | {
      kind: 'flag';
      inboundKind: InboundSolicitationKind;
      /** `message:<id>` of the contact's message that justified it. */
      evidenceRef: string;
      /** False in shadow: recorded, not applied. */
      live: boolean;
    };

export type InboundClassificationContext = {
  mode: InboundClassifyMode;
  enabled: boolean;
  sensitivity: InboundFilterSensitivity;
  screening: boolean;
  /** `message:<id>` of every message the contact sent. */
  inboundRefs: string[];
  refusalReviewPending: boolean;
};

const none = (
  inboundKind: InboundKind | null,
  reason: InboundClassifyIgnoredReason,
): InboundClassification => ({ kind: 'none', inboundKind, reason });

export function resolveInboundClassification(
  decision: Pick<
    AgentDecisionV1,
    'inbound_kind' | 'confidence' | 'evidence_refs'
  >,
  context: InboundClassificationContext,
): InboundClassification {
  const inboundKind = isInboundKind(decision.inbound_kind)
    ? decision.inbound_kind
    : null;
  if (context.mode === 'off') return none(inboundKind, 'off');
  if (!context.enabled) return none(inboundKind, 'disabled');
  if (!context.screening) return none(inboundKind, 'not_screening');
  if (!inboundKind) return none(null, 'unclassified');
  if (context.refusalReviewPending) return none(inboundKind, 'refusal_review');
  if (inboundKind === 'customer') return { kind: 'customer' };
  const live = context.mode === 'live';
  if (inboundKind === 'unclear') return { kind: 'unclear', live };
  if (decision.confidence < INBOUND_FLAG_MIN_CONFIDENCE[context.sensitivity])
    return none(inboundKind, 'low_confidence');
  const evidenceRef = decision.evidence_refs.find((ref) =>
    context.inboundRefs.includes(ref),
  );
  if (!evidenceRef) return none(inboundKind, 'no_evidence');
  return { kind: 'flag', inboundKind, evidenceRef, live };
}

/** A live flag: the conversation goes silent and nothing of the decision stays. */
export function inboundSuppresses(
  outcome: InboundClassification,
): outcome is Extract<InboundClassification, { kind: 'flag' }> {
  return outcome.kind === 'flag' && outcome.live;
}

/** A live "unclear": the question goes out, nothing else moves. */
export function inboundHoldsBack(outcome: InboundClassification): boolean {
  return outcome.kind === 'unclear' && outcome.live;
}

const COMMERCIAL_ACTIONS = ['set_stage', 'set_service', 'close'];

/** Applies the outcome to a validated decision. Shadow changes nothing. */
export function applyInboundClassification(
  decision: AgentDecisionV1,
  outcome: InboundClassification,
): AgentDecisionV1 {
  if (!inboundSuppresses(outcome) && !inboundHoldsBack(outcome))
    return decision;
  const held: AgentDecisionV1 = {
    ...decision,
    follow_text: null,
    follow_text_next_day: null,
    stage_key: null,
    stage_name: null,
    stage_transition: null,
    service: null,
    recommended_cta: null,
    close_reason: null,
    // Neither an end of the conversation nor, below, a subject to redirect.
    disposition: null,
    proposed_actions: decision.proposed_actions.filter(
      (action) => !COMMERCIAL_ACTIONS.includes(action.type),
    ),
  };
  if (!inboundSuppresses(outcome)) return held;
  return {
    ...held,
    reply: null,
    tags: [],
    handoff: false,
    handoff_reason: null,
    extracted_facts: [],
    proposed_phase: null,
    flow: null,
    intent: null,
    proposed_actions: [],
  };
}

/** What goes into the decision's audit trail; only screened turns are kept. */
export function inboundClassificationAudit(
  decision: Pick<AgentDecisionV1, 'confidence'>,
  outcome: InboundClassification,
): Record<string, unknown> | null {
  if (
    outcome.kind === 'none' &&
    ['off', 'disabled', 'not_screening', 'unclassified'].includes(
      outcome.reason,
    )
  )
    return null;
  return {
    outcome: outcome.kind,
    confidence: decision.confidence,
    ...(outcome.kind === 'none'
      ? { inboundKind: outcome.inboundKind, ignored: outcome.reason }
      : {}),
    ...(outcome.kind === 'customer' ? { inboundKind: 'customer' } : {}),
    ...(outcome.kind === 'unclear'
      ? { inboundKind: 'unclear', shadow: !outcome.live }
      : {}),
    ...(outcome.kind === 'flag'
      ? {
          inboundKind: outcome.inboundKind,
          evidenceRef: outcome.evidenceRef,
          shadow: !outcome.live,
        }
      : {}),
  };
}

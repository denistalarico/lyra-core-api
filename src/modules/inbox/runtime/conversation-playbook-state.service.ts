import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import type {
  AttendanceFlow,
  AttendanceFlowState,
} from '../../leadflow-agents/catalog/attendance-flow.catalog';
import { ATTENDANCE_FLOW_LIMITS } from '../../leadflow-agents/catalog/attendance-flow.catalog';
import {
  flowOfferViolation,
  nextFlowState,
  resolveFlowState,
  validateFlowDecision,
  type KnownFlowFields,
} from '../../leadflow-agents/catalog/attendance-flow.graph';
import { FlowKnownFields } from '../../leadflow-agents/catalog/attendance-flow.rule';
import type { ConversationPlaybook } from '../../leadflow-settings/types/conversation-playbook.types';
import { scopeViolation, type ScopeOutcome } from './agent-scope';
import type { AgentDecisionV1 } from './inbox-runtime.contracts';

export const PLAYBOOK_PROGRESS_METADATA_KEY = 'leadflowPlaybookProgress';

export type CanonicalConversationFact = {
  value: string | number | boolean;
  evidenceRefs: string[];
  confidence: number;
};

export type ConversationPlaybookProgress = {
  schemaVersion: 1;
  businessModeKey: string;
  playbookVersion: number;
  phase: string;
  facts: Record<
    string,
    {
      value: string | number | boolean;
      evidenceRefs: string[];
      confidence: number;
      requiresConfirmation: boolean;
      decisionId: string;
    }
  >;
  collectedEssentialFields: string[];
  missingEssentialFields: string[];
  cta: {
    key: string;
    status: 'pending' | 'presented' | 'accepted' | 'refused';
    evidenceRefs: string[];
  } | null;
  handoffNeeded: boolean;
  /** Where the conversation stands in the agent's flow; absent in text mode. */
  flow?: AttendanceFlowState;
  conversionKey: string;
  contactId: string | null;
  opportunityId: string | null;
  decisionId: string;
  decisionHash: string;
  updatedAt: string;
};

export type ConversationPlaybookDecisionErrorCode =
  | 'decision_playbook_too_many_questions'
  | 'decision_playbook_phase_invalid'
  | 'decision_playbook_cta_invalid'
  | 'decision_playbook_cta_context_missing'
  | 'decision_playbook_cta_required'
  | 'decision_flow_invalid_node'
  | 'decision_flow_invalid_transition'
  | 'decision_flow_invalid_branch'
  | 'decision_flow_stuck'
  | 'decision_flow_offer_invalid'
  | 'decision_scope_violation';

/**
 * Safe diagnostic context for repairing a rejected decision. It intentionally
 * contains only playbook keys and counts, never the reply or lead-provided
 * values, so callers can use it in logs/prompts without leaking conversation
 * content.
 */
export type ConversationPlaybookDecisionErrorDetails = {
  maxQuestions?: number;
  actualQuestions?: number;
  allowedPhases?: string[];
  allowedCtas?: string[];
  requiredContextFields?: string[];
  missingContextFields?: string[];
  minimumContextFields?: number;
  availableContextFieldCount?: number;
  priorAgentReplies?: number;
  maxAgentRepliesWithoutCta?: number | null;
  currentNodeId?: string | null;
  allowedNodeIds?: string[];
  allowedTransitions?: string[];
  allowedBranchIds?: string[];
  turnsInNode?: number;
  maxTurnsInNode?: number;
  /** Field that takes an item of the company's registered offers. */
  offerField?: string;
  allowedOffers?: string[];
  scopeIntent?: string;
  scopeHandoffReason?: string;
};

export class ConversationPlaybookDecisionError extends Error {
  constructor(
    readonly code: ConversationPlaybookDecisionErrorCode,
    readonly details: ConversationPlaybookDecisionErrorDetails,
  ) {
    super(code);
    this.name = 'ConversationPlaybookDecisionError';
  }
}

function rejectDecision(
  code: ConversationPlaybookDecisionErrorCode,
  details: ConversationPlaybookDecisionErrorDetails,
): never {
  throw new ConversationPlaybookDecisionError(code, details);
}

/**
 * Fields the stored state and the canonical facts already hold, with their
 * values so a structured flow condition ("campo é valor") can be judged.
 */
export function knownFlowFieldsFrom(
  previous: ConversationPlaybookProgress | null,
  canonicalFacts?: Record<string, CanonicalConversationFact>,
): FlowKnownFields {
  const known = new FlowKnownFields();
  for (const [key, fact] of Object.entries(previous?.facts ?? {}))
    if (!fact.requiresConfirmation) known.setValue(key, fact.value);
  for (const [key, fact] of Object.entries(canonicalFacts ?? {}))
    known.setValue(key, fact.value);
  return known;
}

@Injectable()
export class ConversationPlaybookStateService {
  read(metadata: Record<string, unknown>): ConversationPlaybookProgress | null {
    const value = metadata[PLAYBOOK_PROGRESS_METADATA_KEY];
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return null;
    const progress = value as ConversationPlaybookProgress;
    return progress.schemaVersion === 1 ? progress : null;
  }

  /**
   * Fields the conversation already has: stored facts, canonical ones and what
   * this decision extracts with evidence. Steps those fields fill may be
   * skipped, and `apply` uses the same set so the stored state matches.
   */
  private knownFlowFields(input: {
    previous: ConversationPlaybookProgress | null;
    decision: AgentDecisionV1;
    allowedFields?: Set<string>;
    canonicalFacts?: Record<string, CanonicalConversationFact>;
  }): KnownFlowFields {
    const known = knownFlowFieldsFrom(input.previous, input.canonicalFacts);
    for (const fact of input.decision.extracted_facts) {
      if (
        (!input.allowedFields || input.allowedFields.has(fact.field_key)) &&
        fact.value !== null &&
        fact.evidence_refs.length > 0 &&
        fact.confidence >= 0.65 &&
        !fact.requires_confirmation
      )
        known.setValue(fact.field_key, fact.value);
    }
    return known;
  }

  /**
   * The flow rules for one decision: the step and transition must be a legal
   * move from the stored state, `handoff` must agree with the transition, and a
   * step that already took its turns cannot be kept (the agent hands off).
   */
  assertFlowDecision(input: {
    flow: AttendanceFlow;
    previous: ConversationPlaybookProgress | null;
    decision: AgentDecisionV1;
    playbook?: ConversationPlaybook | null;
    canonicalFacts?: Record<string, CanonicalConversationFact>;
    /**
     * The registered products and services this agent serves. With it, a field
     * the flow takes "do cadastro" accepts only these (none registered accepts
     * nothing). Absent: the check is not run.
     */
    offers?: string[];
  }) {
    if (input.offers) {
      const offer = flowOfferViolation(
        input.flow,
        input.decision.extracted_facts,
        input.offers,
      );
      if (offer)
        rejectDecision('decision_flow_offer_invalid', {
          offerField: offer.fieldKey,
          allowedOffers: offer.allowedOffers,
        });
    }
    const state = resolveFlowState(input.flow, input.previous?.flow);
    const known = this.knownFlowFields({
      previous: input.previous,
      decision: input.decision,
      allowedFields: input.playbook
        ? new Set(input.playbook.qualificationFields.map((rule) => rule.key))
        : undefined,
      canonicalFacts: input.canonicalFacts,
    });
    const violation = validateFlowDecision(
      input.flow,
      state,
      input.decision.flow,
      input.decision.handoff,
      known,
    );
    if (!violation) return;
    const base = { currentNodeId: state?.nodeId ?? null };
    switch (violation.code) {
      case 'decision_flow_invalid_node':
        return rejectDecision(violation.code, {
          ...base,
          allowedNodeIds: violation.allowedNodeIds,
        });
      case 'decision_flow_invalid_transition':
        return rejectDecision(violation.code, {
          ...base,
          allowedTransitions: violation.allowedTransitions,
        });
      case 'decision_flow_invalid_branch':
        return rejectDecision(violation.code, {
          ...base,
          allowedBranchIds: violation.allowedBranchIds,
        });
      case 'decision_flow_stuck':
        return rejectDecision(violation.code, {
          ...base,
          turnsInNode: violation.turnsInNode,
          maxTurnsInNode: ATTENDANCE_FLOW_LIMITS.maxTurnsInNode,
        });
    }
  }

  /**
   * The scope rule (§4.11): a subject the role does not handle is redirected,
   * and a redirect that needs a person must come with the handoff. Runs for
   * every agent, with or without a playbook.
   */
  assertScopeDecision(input: {
    decision: AgentDecisionV1;
    outcome: ScopeOutcome;
  }) {
    const violation = scopeViolation(input.decision, input.outcome);
    if (!violation) return;
    rejectDecision(violation.code, {
      scopeIntent: violation.intent,
      scopeHandoffReason: violation.handoffReason,
    });
  }

  assertDecision(input: {
    previous: ConversationPlaybookProgress | null;
    playbook: ConversationPlaybook;
    decision: AgentDecisionV1;
    priorAgentReplies: number;
    canonicalFacts?: Record<string, CanonicalConversationFact>;
  }) {
    const questions = input.decision.reply?.match(/\?/g)?.length ?? 0;
    if (questions > 2) {
      rejectDecision('decision_playbook_too_many_questions', {
        maxQuestions: 2,
        actualQuestions: questions,
      });
    }
    if (
      input.decision.proposed_phase &&
      !input.playbook.phases.some(
        (phase) => phase.key === input.decision.proposed_phase,
      )
    ) {
      rejectDecision('decision_playbook_phase_invalid', {
        allowedPhases: input.playbook.phases.map((phase) => phase.key),
      });
    }
    if (
      input.decision.recommended_cta &&
      !input.playbook.ctaPolicy.allowed.includes(
        input.decision.recommended_cta.key,
      )
    ) {
      rejectDecision('decision_playbook_cta_invalid', {
        allowedCtas: input.playbook.ctaPolicy.allowed,
      });
    }
    const alreadyAddressed =
      input.previous?.cta && input.previous.cta.status !== 'pending';
    const addressesNow =
      input.decision.recommended_cta &&
      input.decision.recommended_cta.status !== 'pending';
    const availableFacts = new Set(
      Object.entries(input.previous?.facts ?? {})
        .filter(([, fact]) => !fact.requiresConfirmation)
        .map(([key]) => key),
    );
    for (const key of Object.keys(input.canonicalFacts ?? {})) {
      availableFacts.add(key);
    }
    const allowedFields = new Set(
      input.playbook.qualificationFields.map((rule) => rule.key),
    );
    for (const fact of input.decision.extracted_facts) {
      if (
        allowedFields.has(fact.field_key) &&
        fact.value !== null &&
        fact.evidence_refs.length > 0 &&
        fact.confidence >= 0.65 &&
        !fact.requires_confirmation
      ) {
        availableFacts.add(fact.field_key);
      }
    }
    // "Ou, se não der" (D12): the alternative stands for the field.
    for (const [key, other] of Object.entries(
      input.playbook.ctaPolicy.alternativeFields ?? {},
    ))
      if (availableFacts.has(other)) availableFacts.add(key);
    const requiredContextFields =
      input.playbook.ctaPolicy.requiredContextFields ?? [];
    const missingContextFields = requiredContextFields.filter(
      (key) => !availableFacts.has(key),
    );
    const hasRequiredContext = missingContextFields.length === 0;
    const hasMinimumContext =
      availableFacts.size >= input.playbook.ctaPolicy.minimumContextFields;
    const contextReady = hasRequiredContext && hasMinimumContext;
    if (addressesNow && !contextReady) {
      rejectDecision('decision_playbook_cta_context_missing', {
        allowedCtas: input.playbook.ctaPolicy.allowed,
        requiredContextFields,
        missingContextFields,
        minimumContextFields: input.playbook.ctaPolicy.minimumContextFields,
        availableContextFieldCount: availableFacts.size,
        priorAgentReplies: input.priorAgentReplies,
        maxAgentRepliesWithoutCta:
          input.playbook.ctaPolicy.maxAgentRepliesWithoutCta,
      });
    }
    const maxReplies = input.playbook.ctaPolicy.maxAgentRepliesWithoutCta;
    if (
      maxReplies !== null &&
      input.priorAgentReplies >= maxReplies &&
      contextReady &&
      !alreadyAddressed &&
      !addressesNow
    ) {
      rejectDecision('decision_playbook_cta_required', {
        allowedCtas: input.playbook.ctaPolicy.allowed,
        priorAgentReplies: input.priorAgentReplies,
        maxAgentRepliesWithoutCta:
          input.playbook.ctaPolicy.maxAgentRepliesWithoutCta,
      });
    }
  }

  apply(input: {
    previous: ConversationPlaybookProgress | null;
    playbook: ConversationPlaybook;
    decision: AgentDecisionV1;
    decisionId: string;
    conversionKey: string;
    contactId: string | null;
    opportunityId: string | null;
    canonicalFacts?: Record<string, CanonicalConversationFact>;
    /** The agent's flow when it works in flow mode. */
    flow?: AttendanceFlow | null;
  }): ConversationPlaybookProgress {
    const phases = input.playbook.phases;
    const previousPhase = phases.find(
      (phase) => phase.key === input.previous?.phase,
    );
    const proposedIndex = phases.findIndex(
      (phase) => phase.key === input.decision.proposed_phase,
    );
    const previousIndex = previousPhase ? phases.indexOf(previousPhase) : 0;
    const phaseIndex =
      proposedIndex >= previousIndex && proposedIndex <= previousIndex + 1
        ? proposedIndex
        : previousIndex;
    const phase = phases[Math.max(0, phaseIndex)] ?? phases[0];
    const allowedFields = new Set(
      input.playbook.qualificationFields.map((rule) => rule.key),
    );
    const facts = { ...(input.previous?.facts ?? {}) };
    for (const [key, fact] of Object.entries(input.canonicalFacts ?? {})) {
      facts[key] = {
        value: fact.value,
        evidenceRefs: [...new Set(fact.evidenceRefs)],
        confidence: fact.confidence,
        requiresConfirmation: false,
        decisionId: input.decisionId,
      };
    }
    for (const fact of input.decision.extracted_facts) {
      if (
        !allowedFields.has(fact.field_key) ||
        fact.value === null ||
        fact.evidence_refs.length === 0 ||
        fact.confidence < 0.65
      ) {
        continue;
      }
      facts[fact.field_key] = {
        value: fact.value,
        evidenceRefs: [...new Set(fact.evidence_refs)],
        confidence: fact.confidence,
        requiresConfirmation: fact.requires_confirmation,
        decisionId: input.decisionId,
      };
    }
    const essentialFields = phase?.essentialFields ?? [];
    const collected = (key: string | undefined) =>
      Boolean(key && facts[key] && !facts[key].requiresConfirmation);
    const collectedEssentialFields = essentialFields.filter(
      (key) =>
        collected(key) ||
        collected(input.playbook.ctaPolicy.alternativeFields?.[key]),
    );
    const missingEssentialFields = essentialFields.filter(
      (key) => !collectedEssentialFields.includes(key),
    );
    const proposedCta = input.decision.recommended_cta;
    const cta =
      proposedCta &&
      input.playbook.ctaPolicy.allowed.includes(proposedCta.key) &&
      (phase?.allowedCtas ?? []).includes(proposedCta.key)
        ? {
            key: proposedCta.key,
            status: proposedCta.status,
            evidenceRefs: [...new Set(proposedCta.evidence_refs)],
          }
        : (input.previous?.cta ?? null);
    const flowState =
      input.flow && input.decision.flow
        ? nextFlowState(
            input.flow,
            resolveFlowState(input.flow, input.previous?.flow),
            {
              node_id: input.decision.flow.node_id,
              transition: input.decision.flow.transition,
              branch_id: input.decision.flow.branch_id ?? null,
            },
            this.knownFlowFields({
              previous: input.previous,
              decision: input.decision,
              allowedFields,
              canonicalFacts: input.canonicalFacts,
            }),
          )
        : input.flow
          ? resolveFlowState(input.flow, input.previous?.flow)
          : null;
    const decisionHash = createHash('sha256')
      .update(JSON.stringify(input.decision))
      .digest('hex');
    return {
      schemaVersion: 1,
      businessModeKey: input.playbook.businessModeKey,
      playbookVersion: input.playbook.version,
      phase: phase?.key ?? 'understand',
      facts,
      collectedEssentialFields,
      missingEssentialFields,
      cta,
      handoffNeeded: input.decision.handoff,
      ...(flowState ? { flow: flowState } : {}),
      conversionKey: input.conversionKey,
      contactId: input.contactId,
      opportunityId: input.opportunityId,
      decisionId: input.decisionId,
      decisionHash,
      updatedAt: new Date().toISOString(),
    };
  }
}

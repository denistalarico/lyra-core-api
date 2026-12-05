import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import type { ConversationPlaybook } from '../../leadflow-settings/types/conversation-playbook.types';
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
  | 'decision_playbook_cta_required';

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

@Injectable()
export class ConversationPlaybookStateService {
  read(metadata: Record<string, unknown>): ConversationPlaybookProgress | null {
    const value = metadata[PLAYBOOK_PROGRESS_METADATA_KEY];
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return null;
    const progress = value as ConversationPlaybookProgress;
    return progress.schemaVersion === 1 ? progress : null;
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
    const collectedEssentialFields = essentialFields.filter(
      (key) => facts[key] && !facts[key].requiresConfirmation,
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
      conversionKey: input.conversionKey,
      contactId: input.contactId,
      opportunityId: input.opportunityId,
      decisionId: input.decisionId,
      decisionHash,
      updatedAt: new Date().toISOString(),
    };
  }
}

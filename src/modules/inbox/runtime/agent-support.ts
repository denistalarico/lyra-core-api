import {
  SUPPORT_HANDOFF_REASONS,
  SUPPORT_LIMITS,
  isSupportSensitiveTopic,
  isSupportTurn,
  type SupportSensitiveTopic,
  type SupportTurn,
} from '../../leadflow-agents/catalog/agent-support.catalog';
import type { AgentDecisionV1 } from './inbox-runtime.contracts';
import type { DispositionOutcome } from './agent-disposition';

/**
 * When a Support conversation goes to a person (AG9, R3): the model reports
 * what its reply is (`decision.support.turn`) and which sensitive subject the
 * contact raised; everything after that is the server's — the counters, the
 * limits, the closed list of transfers and the text the contact reads. These
 * are pure functions so the runtime, the simulation and the golden cases read
 * the same rules.
 *
 * The list is closed, in this order: (1) a sensitive subject the company turned
 * on, (2) the platform's reply ceiling, (3) the same question asked again,
 * (4) two solution attempts without the contact confirming, (5) an answer the
 * company context does not have, after one try to clarify. Asking for a person
 * and complaining already hand off through the role (`resolveHandoffWhen`).
 */

/** Where the conversation remembers the support counters. */
export const SUPPORT_METADATA_KEY = 'leadflowSupport';

export type SupportCounters = {
  /** Solution attempts since the last confirmation. */
  solutionAttempts: number;
  /** `no_basis` replies since the last solution. */
  noBasisStreak: number;
};

export type SupportState = SupportCounters & {
  lastTurn: SupportTurn | null;
  /** When the last reply gave a solution: the contact has not confirmed yet. */
  awaitingConfirmationSince: string | null;
  lastDecisionId: string | null;
  /** `message:<id>` of the contact message already counted. */
  countedRef: string | null;
  /** The counters as they were before `countedRef` was counted. */
  before: SupportCounters | null;
};

const COUNTER_CAP = 9;

function counter(value: unknown): number {
  const number = Number(value);
  return Number.isInteger(number) && number > 0
    ? Math.min(number, COUNTER_CAP)
    : 0;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function readSupportState(
  metadata: Record<string, unknown> | null | undefined,
): SupportState {
  const stored = record(metadata?.[SUPPORT_METADATA_KEY]);
  const before = record(stored.before);
  return {
    solutionAttempts: counter(stored.solutionAttempts),
    noBasisStreak: counter(stored.noBasisStreak),
    lastTurn: isSupportTurn(stored.lastTurn) ? stored.lastTurn : null,
    awaitingConfirmationSince:
      typeof stored.awaitingConfirmationSince === 'string'
        ? stored.awaitingConfirmationSince
        : null,
    lastDecisionId:
      typeof stored.lastDecisionId === 'string' ? stored.lastDecisionId : null,
    countedRef:
      typeof stored.countedRef === 'string' ? stored.countedRef : null,
    before: stored.before
      ? {
          solutionAttempts: counter(before.solutionAttempts),
          noBasisStreak: counter(before.noBasisStreak),
        }
      : null,
  };
}

/**
 * The counters before the contact's message `ref`: a message another batch
 * already counted (the same last message read twice) is not counted again.
 */
export function supportCountersBefore(
  state: SupportState,
  ref: string | null,
): SupportCounters {
  if (ref && state.countedRef === ref && state.before) return state.before;
  return {
    solutionAttempts: state.solutionAttempts,
    noBasisStreak: state.noBasisStreak,
  };
}

export type SupportCause =
  | 'sensitive'
  | 'reply_limit'
  | 'repeated_question'
  | 'unresolved'
  | 'no_basis';

export type SupportOutcome =
  | {
      kind: 'none';
      reason:
        | 'not_support'
        | 'unclassified'
        | 'handoff'
        | 'not_applicable'
        | 'within_limits';
    }
  /** The contact confirmed (`done_success`): the counters start over. */
  | { kind: 'resolved' }
  | {
      kind: 'handoff';
      cause: SupportCause;
      /** What the model reported, kept for the audit. */
      handoffReason: string;
      topic?: SupportSensitiveTopic;
    };

export type SupportContext = {
  /** The agent is a Support one: no other role is touched. */
  isSupport: boolean;
  /** The sensitive subjects the company turned on. */
  sensitiveTopics: readonly SupportSensitiveTopic[];
  /** The counters before this turn. */
  counters: SupportCounters;
  /** Replies the agent already sent in this attendance. */
  agentReplies: number;
  /** Replies the agent already sent this contact in 24 h; null = unknown. */
  agentRepliesToday: number | null;
  /** What the contact wrote, oldest first; the last one is the current one. */
  contactTexts: readonly string[];
  /** How the disposition rules read the same turn. */
  disposition: DispositionOutcome;
};

const none = (
  reason: Extract<SupportOutcome, { kind: 'none' }>['reason'],
): SupportOutcome => ({ kind: 'none', reason });

/**
 * What the support rules ask of this decision. The scope is resolved first by
 * the caller: a subject the role redirects never reaches here.
 */
export function resolveSupportOutcome(
  decision: Pick<AgentDecisionV1, 'handoff' | 'support'>,
  context: SupportContext,
): SupportOutcome {
  if (!context.isSupport) return none('not_support');
  // The contact confirmed: nothing to transfer, and the next problem starts clean.
  if (
    context.disposition.kind === 'stop' &&
    context.disposition.disposition === 'done_success'
  )
    return { kind: 'resolved' };
  // Thanks, goodbyes and endings are not support turns.
  if (context.disposition.kind !== 'none') return none('not_applicable');
  // A person already takes over.
  if (decision.handoff) return none('handoff');
  const support = decision.support;
  if (!support) return none('unclassified');

  const topic = support.sensitive_topic;
  if (topic && context.sensitiveTopics.includes(topic))
    return {
      kind: 'handoff',
      cause: 'sensitive',
      topic,
      handoffReason: SUPPORT_HANDOFF_REASONS.sensitive(topic),
    };
  if (
    context.agentReplies >= SUPPORT_LIMITS.repliesPerConversation ||
    (context.agentRepliesToday !== null &&
      context.agentRepliesToday >= SUPPORT_LIMITS.repliesPerContactPerDay)
  )
    return {
      kind: 'handoff',
      cause: 'reply_limit',
      handoffReason: SUPPORT_HANDOFF_REASONS.replyLimit,
    };
  if (
    repeatedQuestionCount(context.contactTexts) >=
    SUPPORT_LIMITS.repeatedQuestion
  )
    return {
      kind: 'handoff',
      cause: 'repeated_question',
      handoffReason: SUPPORT_HANDOFF_REASONS.repeatedQuestion,
    };
  if (
    support.turn === 'solution' &&
    context.counters.solutionAttempts >= SUPPORT_LIMITS.solutionAttempts
  )
    return {
      kind: 'handoff',
      cause: 'unresolved',
      handoffReason: SUPPORT_HANDOFF_REASONS.unresolved,
    };
  if (
    support.turn === 'no_basis' &&
    context.counters.noBasisStreak >= SUPPORT_LIMITS.noBasisBeforeHandoff
  )
    return {
      kind: 'handoff',
      cause: 'no_basis',
      handoffReason: SUPPORT_HANDOFF_REASONS.noBasis,
    };
  return none('within_limits');
}

/** Said to the contact when the server hands the conversation to a person. */
const SUPPORT_HANDOFF_TEXT: Record<'pt' | 'en' | 'es', string> = {
  pt: 'Vou chamar uma pessoa da nossa equipe para continuar com você por aqui.',
  en: 'I will ask someone from our team to continue with you here.',
  es: 'Voy a llamar a una persona de nuestro equipo para continuar contigo por aquí.',
};

export function supportHandoffText(language: string): string {
  const code = language.trim().toLowerCase();
  return SUPPORT_HANDOFF_TEXT[
    code.startsWith('en') ? 'en' : code.startsWith('es') ? 'es' : 'pt'
  ];
}

/**
 * Applies a transfer to the validated decision: the model's answer is replaced
 * by the server's text (nothing said about refunds, deadlines or causes), the
 * commercial moves and follow-ups are dropped, and the handoff is recorded with
 * the closed reason. The flow position stays where it was.
 */
export function applySupportOutcome(
  decision: AgentDecisionV1,
  outcome: SupportOutcome,
  language: string,
): AgentDecisionV1 {
  if (outcome.kind !== 'handoff') return decision;
  return {
    ...decision,
    reply: supportHandoffText(language),
    follow_text: null,
    follow_text_next_day: null,
    stage_key: null,
    stage_name: null,
    stage_transition: null,
    service: null,
    recommended_cta: null,
    close_reason: null,
    handoff: true,
    handoff_reason: outcome.handoffReason,
    flow: null,
    proposed_actions: [
      ...decision.proposed_actions.filter(
        (action) =>
          action.type !== 'handoff' &&
          action.type !== 'close' &&
          action.type !== 'set_stage' &&
          action.type !== 'set_service',
      ),
      { type: 'handoff', value: outcome.handoffReason },
    ],
  };
}

/**
 * The counters after this turn. A solution attempt counts (a clarification does
 * not), a solution clears the `no_basis` streak, and a confirmation starts
 * everything over. A transfer leaves the counters as they were: the reply that
 * was replaced was never given.
 */
export function nextSupportCounters(
  before: SupportCounters,
  decision: Pick<AgentDecisionV1, 'support'>,
  outcome: SupportOutcome,
): SupportCounters {
  const turn = decision.support?.turn ?? null;
  if (outcome.kind === 'resolved')
    return { solutionAttempts: 0, noBasisStreak: 0 };
  if (outcome.kind === 'handoff') return before;
  if (turn === 'solution')
    return {
      solutionAttempts: Math.min(before.solutionAttempts + 1, COUNTER_CAP),
      noBasisStreak: 0,
    };
  if (turn === 'no_basis')
    return {
      solutionAttempts: before.solutionAttempts,
      noBasisStreak: Math.min(before.noBasisStreak + 1, COUNTER_CAP),
    };
  return before;
}

/** What the conversation remembers after this turn. */
export function recordSupportState(
  metadata: Record<string, unknown>,
  decision: Pick<AgentDecisionV1, 'support'>,
  outcome: SupportOutcome,
  decisionId: string,
  inboundRef: string | null,
  now: Date = new Date(),
): Record<string, unknown> {
  if (outcome.kind === 'none' && outcome.reason === 'not_support')
    return metadata;
  const previous = readSupportState(metadata);
  const before = supportCountersBefore(previous, inboundRef);
  const turn = decision.support?.turn ?? null;
  const stored: SupportState = {
    ...nextSupportCounters(before, decision, outcome),
    lastTurn: outcome.kind === 'handoff' ? null : turn,
    awaitingConfirmationSince:
      outcome.kind === 'none' && turn === 'solution' ? now.toISOString() : null,
    lastDecisionId: decisionId,
    countedRef: inboundRef,
    before: inboundRef ? before : null,
  };
  return { ...metadata, [SUPPORT_METADATA_KEY]: stored };
}

/** What goes into the decision's audit trail. */
export function supportAudit(
  decision: Pick<AgentDecisionV1, 'support'>,
  outcome: SupportOutcome,
): Record<string, unknown> | null {
  if (outcome.kind === 'none' && outcome.reason === 'not_support') return null;
  return {
    turn: decision.support?.turn ?? null,
    sensitiveTopic: decision.support?.sensitive_topic ?? null,
    outcome: outcome.kind,
    ...(outcome.kind === 'none' ? { ignored: outcome.reason } : {}),
    ...(outcome.kind === 'handoff'
      ? { cause: outcome.cause, handoffReason: outcome.handoffReason }
      : {}),
  };
}

export function validSupportDecision(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    isSupportTurn(item.turn) &&
    (item.sensitive_topic === null ||
      isSupportSensitiveTopic(item.sensitive_topic))
  );
}

/** Words that carry no weight in telling two questions apart. */
const FILLER = new Set([
  'uma',
  'uns',
  'para',
  'pra',
  'com',
  'que',
  'por',
  'dos',
  'das',
  'nos',
  'nas',
  'voce',
  'vcs',
  'tem',
  'meu',
  'minha',
  'isso',
  'esse',
  'essa',
  'esta',
  'este',
  'como',
  'mas',
  'ainda',
  'agora',
  'favor',
  'ola',
  'bom',
  'boa',
  'dia',
  'tarde',
  'noite',
]);

function questionTokens(text: string): Set<string> {
  return new Set(
    text
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 3 && !FILLER.has(word)),
  );
}

/** The same ask in other words is still the same ask; a different one is not. */
const SAME_QUESTION_SIMILARITY = 0.7;

export function isSameQuestion(a: string, b: string): boolean {
  const left = questionTokens(a);
  const right = questionTokens(b);
  if (left.size < 2 || right.size < 2) return false;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared) >= SAME_QUESTION_SIMILARITY;
}

/**
 * How many times the contact asked what the last message asks, that message
 * included. Only what the contact wrote counts; a reply of the agent never does.
 */
export function repeatedQuestionCount(texts: readonly string[]): number {
  const last = texts[texts.length - 1];
  if (!last) return 0;
  return texts.filter((text, index) =>
    index === texts.length - 1 ? true : isSameQuestion(text, last),
  ).length;
}

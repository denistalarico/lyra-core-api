import {
  AGENT_DISPOSITION_LOSS_REASONS,
  isAgentDisposition,
  type AgentDisposition,
} from '../../leadflow-agents/catalog/agent-disposition.catalog';
import type { AgentDecisionV1 } from './inbox-runtime.contracts';

/**
 * How the conversation ends (§8A.3): the model classifies the last message
 * (`decision.disposition`); everything after that is the server's — whether the
 * evidence and the confidence are enough, what is stopped, what is closed, and
 * the loss reason recorded. These are pure functions so the runtime, the
 * simulation and the golden cases read the same rules.
 *
 * Stopping contact is always safe and happens as soon as the agent is sure.
 * Closing the conversation and marking the card lost is the part that can cost
 * a customer, so it is gated twice: the evidence has to cite the contact's last
 * message, and a company-wide mode (`LEADFLOW_DISPOSITION_CLOSE_MODE`) keeps it
 * in `shadow` — recorded as "would have closed", without effect — until the
 * owner has measured the error and flips it to `live`.
 */

/** Where the conversation remembers what the previous turns concluded. */
export const DISPOSITION_METADATA_KEY = 'leadflowDisposition';

/** Below this the agent is guessing: it asks instead of closing or stopping. */
export const DISPOSITION_MIN_CONFIDENCE = 0.85;

/** An acknowledgement is short; anything longer may carry a request. */
export const ACKNOWLEDGEMENT_MAX_CHARS = 60;

export type DispositionCloseMode = 'off' | 'shadow' | 'live';

/** `shadow` unless the owner says otherwise: nothing closes by itself yet. */
export function resolveDispositionCloseMode(
  value: unknown,
): DispositionCloseMode {
  const normalized =
    typeof value === 'string' ? value.trim().toLowerCase() : '';
  return normalized === 'off' || normalized === 'live' ? normalized : 'shadow';
}

export type DispositionLossReason =
  (typeof AGENT_DISPOSITION_LOSS_REASONS)[keyof typeof AGENT_DISPOSITION_LOSS_REASONS];

export type DispositionIgnoredReason =
  | 'off'
  | 'continue'
  | 'unclassified'
  | 'handoff'
  | 'scope'
  | 'refusal_review'
  | 'low_confidence'
  | 'no_evidence'
  | 'not_acknowledgement'
  /** The refusal may be about an offer, a channel or a moment, not the relationship. */
  | 'ambiguous_refusal'
  /** A newer message arrived while the agent decided: this decision is stale. */
  | 'stale_context'
  /** Another batch changed the conversation's disposition state meanwhile. */
  | 'state_changed';

export type DispositionOutcome =
  | {
      kind: 'none';
      disposition: AgentDisposition | null;
      reason: DispositionIgnoredReason;
    }
  /** The contact only thanked: nothing is sent. */
  | { kind: 'acknowledgement' }
  /** Contact stops; the conversation and the card stay as they are. */
  | {
      kind: 'stop';
      disposition: 'done_success' | 'out_of_scope_topic' | 'declined';
    }
  | {
      kind: 'close';
      disposition: 'declined' | 'out_of_scope_topic';
      /** `resolved` for a role that does not sell (D20): never a loss. */
      closure: 'lost' | 'resolved';
      lossReason: DispositionLossReason;
      /** `message:<id>` of the contact's message that justified it. */
      evidenceRef: string;
      /** False in shadow: recorded, not applied. */
      live: boolean;
    };

export type DispositionContext = {
  mode: DispositionCloseMode;
  /** The role proposes `close`, so it sells; the others only resolve. */
  sells: boolean;
  /** `message:<id>` of the contact's last message and its text. */
  latestInboundRef: string | null;
  latestInboundText: string;
  /** The agent's last message ended in a question the contact may be answering. */
  previousOutboundAsked: boolean;
  /** Turns in a row already classified `out_of_scope_topic`. */
  outOfScopeStreak: number;
  /**
   * A refusal the agent has to judge is pending (D25). That path owns the
   * verdict; a second one here would decide the same message twice.
   */
  refusalReviewPending: boolean;
};

/**
 * A refusal that keeps a door open: a channel ("dispenso a ligação"), an offer,
 * a moment ("agora não") or a request ("pode mandar o orçamento"). The model
 * reads the wording; the server still refuses to end the relationship on a
 * message that carries one of these, because a wrong loss costs a customer.
 * Conservative on purpose: the agent just carries on and asks.
 */
const AMBIGUOUS_REFUSAL_CUES = [
  'mas',
  'porém',
  'porem',
  'só',
  'apenas',
  'somente',
  'pode (?:me )?(?:mandar|enviar|passar)',
  'manda aí',
  'orçamento',
  'preço',
  'valor',
  'quanto',
  'depois',
  'por enquanto',
  'por agora',
  'agora não',
  'agora nao',
  'no momento',
  'amanhã',
  'semana que vem',
  'mês que vem',
  'ligação',
  'ligações',
  'ligar',
  'telefone',
  'visita',
  'reunião',
  'e-?mail',
  'por aqui',
];
const AMBIGUOUS_REFUSAL = new RegExp(
  `(?<![\\p{L}])(?:${AMBIGUOUS_REFUSAL_CUES.join('|')})(?![\\p{L}])`,
  'iu',
);
/** A real "no, thanks" is short; a long message holds more than a refusal. */
const REFUSAL_MAX_CHARS = 140;

export function isAmbiguousRefusal(text: string): boolean {
  const value = text.trim();
  return (
    !value ||
    value.length > REFUSAL_MAX_CHARS ||
    value.includes('?') ||
    AMBIGUOUS_REFUSAL.test(value)
  );
}

const none = (
  disposition: AgentDisposition | null,
  reason: DispositionIgnoredReason,
): DispositionOutcome => ({ kind: 'none', disposition, reason });

/**
 * What the disposition asks of this decision. Anything short of clear evidence
 * and confidence is `none`: the conversation carries on as if the agent had
 * said `continue`.
 */
export function resolveAgentDisposition(
  decision: Pick<
    AgentDecisionV1,
    'disposition' | 'handoff' | 'confidence' | 'evidence_refs' | 'close_reason'
  >,
  context: DispositionContext,
): DispositionOutcome {
  const disposition = decision.disposition;
  if (context.mode === 'off') return none(disposition ?? null, 'off');
  if (!disposition || !isAgentDisposition(disposition))
    return none(null, 'unclassified');
  if (disposition === 'continue') return none(disposition, 'continue');
  // A person already takes over; handing off stops contact on its own.
  if (decision.handoff) return none(disposition, 'handoff');
  if (context.refusalReviewPending) return none(disposition, 'refusal_review');
  if (decision.confidence < DISPOSITION_MIN_CONFIDENCE)
    return none(disposition, 'low_confidence');

  if (disposition === 'acknowledgement') {
    const text = context.latestInboundText.trim();
    return text &&
      text.length <= ACKNOWLEDGEMENT_MAX_CHARS &&
      !text.includes('?') &&
      !context.previousOutboundAsked
      ? { kind: 'acknowledgement' }
      : none(disposition, 'not_acknowledgement');
  }
  if (disposition === 'done_success')
    return { kind: 'stop', disposition: 'done_success' };

  // Closing needs the contact's own last message as evidence.
  const evidenceRef = context.latestInboundRef;
  if (!evidenceRef || !decision.evidence_refs.includes(evidenceRef))
    return none(disposition, 'no_evidence');
  if (
    disposition === 'declined' &&
    isAmbiguousRefusal(context.latestInboundText)
  )
    return none(disposition, 'ambiguous_refusal');

  const closure = context.sells ? 'lost' : 'resolved';
  if (disposition === 'declined')
    return {
      kind: 'close',
      disposition,
      closure,
      lossReason:
        decision.close_reason === 'mistake'
          ? AGENT_DISPOSITION_LOSS_REASONS.wrong_contact
          : AGENT_DISPOSITION_LOSS_REASONS.declined,
      evidenceRef,
      live: context.mode === 'live',
    };
  // out_of_scope_topic: the first time the agent answers and asks; the second
  // one in a row ends it (D18).
  if (context.outOfScopeStreak < 1)
    return { kind: 'stop', disposition: 'out_of_scope_topic' };
  return {
    kind: 'close',
    disposition,
    closure,
    lossReason: AGENT_DISPOSITION_LOSS_REASONS.out_of_scope_topic,
    evidenceRef,
    live: context.mode === 'live',
  };
}

/** Whether contact with the lead stops: always safe, so it also holds in shadow. */
export function dispositionStopsOutreach(outcome: DispositionOutcome): boolean {
  return outcome.kind === 'stop' || outcome.kind === 'close';
}

/** Follow-up drafts and the commercial writes that must not survive an end. */
function withoutFollowUps(decision: AgentDecisionV1): AgentDecisionV1 {
  return { ...decision, follow_text: null, follow_text_next_day: null };
}

function withoutCommercialMoves(decision: AgentDecisionV1): AgentDecisionV1 {
  return {
    ...withoutFollowUps(decision),
    stage_key: null,
    stage_name: null,
    stage_transition: null,
    service: null,
    recommended_cta: null,
    proposed_actions: decision.proposed_actions.filter(
      (action) =>
        action.type !== 'set_stage' &&
        action.type !== 'set_service' &&
        action.type !== 'close',
    ),
  };
}

/** The language the agent speaks by default, for the fixed goodbye. */
export function farewellLanguageOf(profile: {
  behavior: Record<string, unknown>;
}): string {
  const language = profile.behavior.language;
  return typeof language === 'string' ? language : 'pt-BR';
}

/** A goodbye is one short line: longer or with a question is not a goodbye. */
export const FAREWELL_MAX_CHARS = 240;

type FarewellLanguage = 'pt' | 'en' | 'es';

const FAREWELLS: Record<
  'declined' | 'out_of_scope_topic',
  Record<FarewellLanguage, string>
> = {
  declined: {
    pt: 'Tudo bem, obrigado pelo contato! Se precisar de algo mais adiante, é só chamar.',
    en: 'No problem, thanks for getting in touch! If you need anything later, just message us.',
    es: '¡Está bien, gracias por escribirnos! Si necesitas algo más adelante, solo avísanos.',
  },
  out_of_scope_topic: {
    pt: 'Obrigado pelo contato! Infelizmente esse assunto não faz parte do que oferecemos por aqui. Se precisar de algo da nossa área, é só chamar.',
    en: 'Thanks for getting in touch! Unfortunately that is not something we offer here. If you need anything in our area, just message us.',
    es: '¡Gracias por escribirnos! Lamentablemente eso no forma parte de lo que ofrecemos aquí. Si necesitas algo de nuestra área, solo avísanos.',
  },
};

function farewellLanguage(language: string): FarewellLanguage {
  const code = language.trim().toLowerCase();
  return code.startsWith('en') ? 'en' : code.startsWith('es') ? 'es' : 'pt';
}

/**
 * The goodbye sent when the agent ends the conversation. The model writes it
 * in the contact's language and the agent's tone; the server only accepts a
 * single short statement. Anything else (empty, a question, too long) is
 * replaced by the fixed text of the agent's language. The operator's
 * "Finalização preferida" never reaches the fixed text.
 */
export function resolveFarewell(
  reply: string | null | undefined,
  disposition: 'declined' | 'out_of_scope_topic',
  language: string,
): string {
  const text = (reply ?? '').trim();
  if (
    text &&
    text.length <= FAREWELL_MAX_CHARS &&
    !/[?？¿]/.test(text) &&
    !text.includes('\n\n')
  )
    return text;
  return FAREWELLS[disposition][farewellLanguage(language)];
}

/**
 * Applies the outcome to the validated decision. The reply is kept whenever the
 * conversation goes on: an answer already written is still an answer. Only a
 * live close (the server ends the conversation itself) and an acknowledgement
 * (nothing to say) drop it. A live close may keep a goodbye when the caller
 * asks for one (`farewell`); an acknowledgement never does.
 */
export function applyDispositionOutcome(
  decision: AgentDecisionV1,
  outcome: DispositionOutcome,
  farewell?: { language: string },
): AgentDecisionV1 {
  switch (outcome.kind) {
    case 'none':
      return decision;
    case 'acknowledgement':
      // `close_reason` goes too: the planner would rebuild a close proposal
      // from it, and a thank-you is never one.
      return {
        ...withoutCommercialMoves(decision),
        reply: null,
        close_reason: null,
      };
    case 'stop':
      return withoutFollowUps(decision);
    case 'close':
      return outcome.live
        ? {
            ...withoutCommercialMoves(decision),
            reply: farewell
              ? resolveFarewell(
                  decision.reply,
                  outcome.disposition,
                  farewell.language,
                )
              : null,
            handoff: false,
            handoff_reason: null,
            close_reason: null,
          }
        : withoutFollowUps(decision);
  }
}

export type DispositionState = {
  /** Turns in a row classified `out_of_scope_topic` with enough confidence. */
  outOfScopeStreak: number;
  lastDisposition: AgentDisposition | null;
  lastDecisionId: string | null;
  /** `message:<id>` of the contact message already counted in the streak. */
  countedRef: string | null;
};

/**
 * The streak before the contact's message `ref`: a message already counted by
 * another batch (the same last message read twice) is not counted again.
 */
export function outOfScopeStreakBefore(
  state: DispositionState,
  ref: string | null,
): number {
  return ref && state.countedRef === ref
    ? Math.max(state.outOfScopeStreak - 1, 0)
    : state.outOfScopeStreak;
}

export function readDispositionState(
  metadata: Record<string, unknown> | null | undefined,
): DispositionState {
  const stored = metadata?.[DISPOSITION_METADATA_KEY];
  const record =
    stored && typeof stored === 'object' && !Array.isArray(stored)
      ? (stored as Record<string, unknown>)
      : {};
  const streak = Number(record.outOfScopeStreak);
  return {
    outOfScopeStreak:
      Number.isInteger(streak) && streak > 0 ? Math.min(streak, 9) : 0,
    lastDisposition: isAgentDisposition(record.lastDisposition)
      ? record.lastDisposition
      : null,
    lastDecisionId:
      typeof record.lastDecisionId === 'string' ? record.lastDecisionId : null,
    countedRef:
      typeof record.countedRef === 'string' ? record.countedRef : null,
  };
}

/**
 * What the conversation remembers after this turn. The streak only grows with a
 * confident `out_of_scope_topic` and resets with anything else, so a lead that
 * goes back to the subject is never closed for an earlier detour.
 */
export function recordDispositionState(
  metadata: Record<string, unknown>,
  decision: Pick<AgentDecisionV1, 'disposition'>,
  outcome: DispositionOutcome,
  decisionId: string,
  inboundRef: string | null,
): Record<string, unknown> {
  if (outcome.kind === 'none' && outcome.reason === 'off') return metadata;
  const previous = readDispositionState(metadata);
  const counted =
    (outcome.kind === 'stop' && outcome.disposition === 'out_of_scope_topic') ||
    (outcome.kind === 'close' && outcome.disposition === 'out_of_scope_topic');
  const next: DispositionState = {
    outOfScopeStreak: counted
      ? outOfScopeStreakBefore(previous, inboundRef) + 1
      : 0,
    lastDisposition: decision.disposition ?? null,
    lastDecisionId: decisionId,
    countedRef: counted ? inboundRef : null,
  };
  return { ...metadata, [DISPOSITION_METADATA_KEY]: next };
}

const NOTE_LABEL: Record<DispositionLossReason, string> = {
  no_longer_interested: 'recusa do contato',
  wrong_contact: 'contato errado ou engano',
  out_of_scope: 'assunto fora do que a empresa oferece',
};

const EXCERPT_MAX = 160;

/** The note the card keeps: who ended it, why, and the message that proves it. */
export function dispositionLossNote(input: {
  lossReason: DispositionLossReason;
  excerpt: string;
  messageId: string;
}): string {
  const text = input.excerpt.replace(/\s+/g, ' ').trim();
  const excerpt =
    text.length > EXCERPT_MAX ? `${text.slice(0, EXCERPT_MAX - 1)}…` : text;
  return `Encerrado pelo agente (${NOTE_LABEL[input.lossReason]}): "${excerpt}" (mensagem ${input.messageId})`;
}

/** What goes into the decision's audit trail. */
export function dispositionAudit(
  decision: Pick<AgentDecisionV1, 'disposition' | 'confidence'>,
  outcome: DispositionOutcome,
  applied?: { closure: 'lost' | 'resolved'; opportunityMarked?: boolean },
): Record<string, unknown> | null {
  if (outcome.kind === 'none' && outcome.reason === 'off') return null;
  if (!decision.disposition) return null;
  return {
    disposition: decision.disposition,
    confidence: decision.confidence,
    outcome: outcome.kind,
    ...(outcome.kind === 'none' ? { ignored: outcome.reason } : {}),
    ...(outcome.kind === 'close'
      ? {
          shadow: !outcome.live,
          // In shadow this is what would have happened.
          closure: applied?.closure ?? outcome.closure,
          lossReason: outcome.lossReason,
          evidenceRef: outcome.evidenceRef,
          ...(applied?.opportunityMarked !== undefined
            ? { opportunityMarked: applied.opportunityMarked }
            : {}),
        }
      : {}),
  };
}

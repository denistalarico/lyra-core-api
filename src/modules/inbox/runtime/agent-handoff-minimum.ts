import type {
  AttendanceFlow,
  AttendanceFlowState,
} from '../../leadflow-agents/catalog/attendance-flow.catalog';
import { missingFlowFields } from '../../leadflow-agents/catalog/attendance-flow.graph';
import type { FlowKnownFields } from '../../leadflow-agents/catalog/attendance-flow.rule';
import type { DispositionOutcome } from './agent-disposition';
import type { AgentDecisionV1 } from './inbox-runtime.contracts';

/**
 * D11 — the minimum before the agent transfers a conversation to a person:
 * the contact's name and a phone or an e-mail. The server guarantees it: a
 * transfer asked for without them is held and the server asks. While the
 * contact keeps answering, it asks for what is still missing; a transfer asked
 * again with nothing new (a refusal, "I want a person") goes through, so nobody
 * is kept waiting. Risk or emergency (`urgency: urgent`) is transferred at once.
 *
 * A reception working from a flow also owes the flow's required fields: its
 * role is to collect them before the transfer.
 */
export const HANDOFF_MINIMUM_METADATA_KEY = 'leadflowHandoffMinimum';

export type HandoffMissing = 'name' | 'contact' | `field:${string}`;
/** A required flow field besides name, phone and e-mail. */
export type HandoffField = { key: string; label: string };
export type HandoffContactData = { name: boolean; contact: boolean };

type PendingHandoff = {
  reason: string | null;
  routeId: string | null;
  inboundRef: string | null;
  ownershipVersion: number;
  /** What was missing when the server asked. */
  missing?: HandoffMissing[];
};

export type HandoffMinimumState = {
  have: HandoffContactData;
  pending: PendingHandoff | null;
};

export type HandoffMinimumOutcome =
  | { kind: 'none' }
  | { kind: 'hold'; missing: HandoffMissing[]; field?: HandoffField }
  /** A transfer is pending and the agent is still collecting: nothing changes. */
  | { kind: 'waiting'; missing: HandoffMissing[] }
  | { kind: 'release'; reason: string | null; routeId: string | null };

/** The reason recorded when the pending transfer had none. */
const RELEASE_REASON = 'contact_data_requested';

const PLACEHOLDER_NAME =
  /^(contato( do (whatsapp|instagram|messenger))?|lead do .+|visitante.*|nova conversa|conversa sem t[ií]tulo|whatsapp|sem nome)$/i;

/** A title or profile name that names a person, not a channel placeholder. */
export function personName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value
    .replace(/^LeadFlow — /, '')
    .trim()
    .replace(/\s+/g, ' ');
  return name &&
    !name.includes('@') &&
    !/^instagram:/i.test(name) &&
    !/^\+?[\d\s().-]+$/.test(name) &&
    !PLACEHOLDER_NAME.test(name)
    ? name
    : null;
}

const EMAIL = /[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}/i;
/** Brazilian numbers with or without area code, or an international `+…`. */
const PHONE =
  /(?<!\d)(?:(?:\+?55[\s.-]?)?(?:\(?\d{2}\)?[\s.-]?)?9\d{4}[\s.-]?\d{4}|\(?\d{2}\)?[\s.-]?[2-5]\d{3}[\s.-]?\d{4})(?!\d)|\+\d[\d\s().-]{8,}\d/;

export function textHasContact(text: string): boolean {
  return EMAIL.test(text) || PHONE.test(text);
}

const PHONE_CHANNELS = new Set(['whatsapp', 'sms', 'phone', 'email']);

/** What the channel, or the contact's record, already gives to reach them. */
export function channelReach(
  channelType: string | null | undefined,
  metadata?: Record<string, unknown> | null,
): { phone: boolean; email: boolean } {
  const filled = (value: unknown) =>
    typeof value === 'string' && value.trim().length > 0;
  return {
    phone:
      ['whatsapp', 'sms', 'phone'].includes(channelType ?? '') ||
      filled(metadata?.contactPhone),
    email: channelType === 'email' || filled(metadata?.contactEmail),
  };
}

const IDENTITY_FIELDS = new Set(['lead_name', 'phone', 'email']);

/**
 * The flow fields a reception still owes before transferring, counting what
 * this decision registers. Name, phone and e-mail are the minimum itself.
 */
export function handoffFlowFields(input: {
  flow: AttendanceFlow;
  state: AttendanceFlowState | null;
  known: FlowKnownFields;
  facts: AgentDecisionV1['extracted_facts'];
}): HandoffField[] {
  for (const fact of input.facts)
    if (
      fact.value !== null &&
      fact.evidence_refs.length > 0 &&
      fact.confidence >= 0.65 &&
      !fact.requires_confirmation
    )
      input.known.setValue(fact.field_key, fact.value);
  return missingFlowFields(input.flow, input.state, input.known)
    .filter((collect) => !IDENTITY_FIELDS.has(collect.key))
    .map(({ key, label }) => ({ key, label }));
}

export function handoffContactData(input: {
  /** A WhatsApp, SMS, phone or e-mail thread already is a way to reach them. */
  channelType?: string | null;
  names: unknown[];
  /** Phones and e-mails already on record. */
  contacts: unknown[];
  /** What the contact wrote or said in this service. */
  inboundTexts: string[];
  facts: Array<{ key: string; value: unknown }>;
  stored?: HandoffContactData | null;
}): HandoffContactData {
  const filled = (value: unknown) =>
    typeof value === 'string' && value.trim().length > 0;
  return {
    name:
      Boolean(input.stored?.name) ||
      input.names.some((name) => personName(name) !== null) ||
      input.facts.some(
        (fact) => fact.key === 'lead_name' && personName(fact.value) !== null,
      ),
    contact:
      Boolean(input.stored?.contact) ||
      PHONE_CHANNELS.has(input.channelType ?? '') ||
      input.contacts.some(filled) ||
      input.facts.some(
        (fact) =>
          (fact.key === 'phone' || fact.key === 'email') && filled(fact.value),
      ) ||
      input.inboundTexts.some(textHasContact),
  };
}

export function readHandoffMinimum(
  metadata: Record<string, unknown> | null | undefined,
): HandoffMinimumState {
  const value = (metadata?.[HANDOFF_MINIMUM_METADATA_KEY] ??
    {}) as Partial<HandoffMinimumState>;
  return {
    have: {
      name: value.have?.name === true,
      contact: value.have?.contact === true,
    },
    pending: value.pending ?? null,
  };
}

export function resolveHandoffMinimum(
  decision: Pick<AgentDecisionV1, 'handoff' | 'urgency' | 'close_reason'>,
  context: {
    data: HandoffContactData;
    pending: PendingHandoff | null;
    inboundRef: string | null;
    ownershipVersion: number;
    disposition?: DispositionOutcome;
    /**
     * Only for a reception working from a flow: the flow fields still missing
     * (empty when there are none). Present = the transfer waits for the data.
     */
    required?: HandoffField[];
  },
): HandoffMinimumOutcome {
  // The contact gave the whole service up: nothing to transfer.
  const end = context.disposition;
  if (
    decision.close_reason ||
    end?.kind === 'close' ||
    (end?.kind === 'stop' && end.disposition === 'declined')
  )
    return { kind: 'none' };
  const { data, pending, required } = context;
  const missing: HandoffMissing[] = [
    ...(data.name ? [] : (['name'] as const)),
    ...(data.contact ? [] : (['contact'] as const)),
    ...(required ?? []).map((field) => `field:${field.key}` as const),
  ];
  const hold: HandoffMinimumOutcome = {
    kind: 'hold',
    missing,
    ...(required?.length ? { field: required[0] } : {}),
  };
  // Asked, and the contact has written again since.
  const asked =
    pending &&
    pending.ownershipVersion === context.ownershipVersion &&
    pending.inboundRef !== context.inboundRef
      ? pending
      : null;
  const release: HandoffMinimumOutcome | null = asked
    ? { kind: 'release', reason: asked.reason, routeId: asked.routeId }
    : null;
  if (decision.urgency === 'urgent') return release ?? { kind: 'none' };
  if (asked && release) {
    if (!missing.length) return release;
    const answered = (asked.missing ?? []).some(
      (item) => !missing.includes(item),
    );
    // A reception goes on with its flow until it asks for the transfer again.
    if (required && !decision.handoff) return { kind: 'waiting', missing };
    return answered ? hold : release;
  }
  if (!decision.handoff) return { kind: 'none' };
  return missing.length ? hold : { kind: 'none' };
}

type Language = 'pt' | 'en' | 'es';

const ASK_TEXT: Record<Language, Record<string, string>> = {
  pt: {
    name: 'Antes de eu chamar alguém da equipe: como você se chama?',
    contact:
      'Antes de eu chamar alguém da equipe: qual telefone ou e-mail podemos usar para falar com você?',
    'name,contact':
      'Antes de eu chamar alguém da equipe: como você se chama e qual telefone ou e-mail podemos usar para falar com você?',
  },
  en: {
    name: 'Before I call someone from the team: what is your name?',
    contact:
      'Before I call someone from the team: which phone number or e-mail can we use to reach you?',
    'name,contact':
      'Before I call someone from the team: what is your name, and which phone number or e-mail can we use to reach you?',
  },
  es: {
    name: 'Antes de llamar a alguien del equipo: ¿cómo te llamas?',
    contact:
      'Antes de llamar a alguien del equipo: ¿qué teléfono o correo podemos usar para hablar contigo?',
    'name,contact':
      'Antes de llamar a alguien del equipo: ¿cómo te llamas y qué teléfono o correo podemos usar para hablar contigo?',
  },
};

const ASK_FIELD_TEXT: Record<Language, [string, string]> = {
  pt: ['Antes de eu chamar alguém da equipe, pode me contar: ', '?'],
  en: ['Before I call someone from the team, could you tell me: ', '?'],
  es: ['Antes de llamar a alguien del equipo, ¿me puedes contar: ', '?'],
};

function askText(
  language: Language,
  outcome: { missing: HandoffMissing[]; field?: HandoffField },
): string {
  const identity = outcome.missing.filter(
    (item) => item === 'name' || item === 'contact',
  );
  if (identity.length || !outcome.field)
    return ASK_TEXT[language][identity.join(',')];
  const [before, after] = ASK_FIELD_TEXT[language];
  return `${before}${outcome.field.label}${after}`;
}

const RELEASE_TEXT: Record<Language, string> = {
  pt: 'Certo! Uma pessoa da equipe vai continuar com você por aqui.',
  en: 'All right! Someone from the team will continue with you here.',
  es: '¡Perfecto! Una persona del equipo seguirá contigo por aquí.',
};

function languageOf(language: string): Language {
  const code = language.trim().toLowerCase();
  return code.startsWith('en') ? 'en' : code.startsWith('es') ? 'es' : 'pt';
}

/**
 * What the server asked for, when a message is its question; null otherwise.
 * For the simulation, which keeps no state.
 */
export function askedByText(
  text: string,
  fields: HandoffField[] = [],
): HandoffMissing[] | null {
  const asked = text.trim();
  for (const texts of Object.values(ASK_TEXT))
    for (const [key, value] of Object.entries(texts))
      if (value === asked) return key.split(',') as HandoffMissing[];
  for (const [before, after] of Object.values(ASK_FIELD_TEXT))
    for (const field of fields)
      if (asked === `${before}${field.label}${after}`)
        return [`field:${field.key}`];
  return null;
}

/**
 * The decision the server keeps: the question instead of the transfer (the
 * flow stays where it was), or the transfer that was waiting for this message.
 */
export function applyHandoffMinimum(
  decision: AgentDecisionV1,
  outcome: HandoffMinimumOutcome,
  language: string,
): AgentDecisionV1 {
  if (outcome.kind === 'none' || outcome.kind === 'waiting') return decision;
  const others = decision.proposed_actions.filter(
    (action) => action.type !== 'handoff',
  );
  const quiet = { follow_text: null, follow_text_next_day: null };
  if (outcome.kind === 'hold')
    return {
      ...decision,
      ...quiet,
      reply: askText(languageOf(language), outcome),
      handoff: false,
      handoff_reason: null,
      handoff_route_id: null,
      flow: null,
      proposed_actions: others,
    };
  // The model transfers by itself: keep its words, fill what it left out.
  const reason =
    (decision.handoff ? decision.handoff_reason : null) ??
    outcome.reason ??
    RELEASE_REASON;
  return {
    ...decision,
    ...(decision.handoff
      ? {}
      : {
          ...quiet,
          reply: RELEASE_TEXT[languageOf(language)],
          recommended_cta: null,
          flow: null,
        }),
    handoff: true,
    handoff_reason: reason,
    handoff_route_id: decision.handoff_route_id ?? outcome.routeId,
    proposed_actions: [...others, { type: 'handoff', value: reason }],
  };
}

/** What the conversation remembers: the data it has and a transfer waiting. */
export function recordHandoffMinimum(
  metadata: Record<string, unknown>,
  input: {
    data: HandoffContactData;
    outcome: HandoffMinimumOutcome;
    /** The decision as the model wrote it, before the server held it. */
    original: Pick<AgentDecisionV1, 'handoff_reason' | 'handoff_route_id'>;
    inboundRef: string | null;
    ownershipVersion: number;
  },
): Record<string, unknown> {
  const before = readHandoffMinimum(metadata);
  const have = {
    name: before.have.name || input.data.name,
    contact: before.have.contact || input.data.contact,
  };
  const pending: PendingHandoff | null =
    input.outcome.kind === 'hold'
      ? {
          reason:
            input.original.handoff_reason ?? before.pending?.reason ?? null,
          routeId:
            input.original.handoff_route_id ?? before.pending?.routeId ?? null,
          inboundRef: input.inboundRef,
          ownershipVersion: input.ownershipVersion,
          missing: input.outcome.missing,
        }
      : input.outcome.kind === 'waiting' && before.pending
        ? { ...before.pending, missing: input.outcome.missing }
        : input.outcome.kind === 'release'
          ? null
          : before.pending &&
              before.pending.ownershipVersion === input.ownershipVersion &&
              before.pending.inboundRef === input.inboundRef
            ? before.pending
            : null;
  if (!have.name && !have.contact && !pending) return metadata;
  return { ...metadata, [HANDOFF_MINIMUM_METADATA_KEY]: { have, pending } };
}

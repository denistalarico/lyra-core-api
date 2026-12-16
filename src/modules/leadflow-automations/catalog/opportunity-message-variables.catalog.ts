import {
  fulfillmentStatusLabel,
  type Fulfillment,
} from '../../crm/catalog/fulfillment-status.catalog';

/**
 * F4B — the variables an order or reservation message may carry. Deterministic
 * (D5): every value comes from the card, the contact or the company settings,
 * never from a model.
 */
export const OPPORTUNITY_MESSAGE_VARIABLES = [
  'contact.firstName',
  'order.status',
  'order.eta',
  'order.summary',
  'order.items',
  'order.address',
  'reservation.date',
  'reservation.time',
  'reservation.partySize',
  'company.name',
  'company.phone',
] as const;

export type OpportunityMessageVariableKey =
  (typeof OPPORTUNITY_MESSAGE_VARIABLES)[number];

export type OpportunityMessageValues = Partial<
  Record<OpportunityMessageVariableKey, string>
>;

export interface OpportunityMessageFacts {
  fulfillment: Fulfillment;
  /** `opportunity.businessContext`: the card fields of the Business Mode. */
  card: Record<string, unknown>;
  contactName: string | null;
  companyName: string | null;
  companyPhone: string | null;
  timeZone: string | null;
}

const PATTERN = /\{\{\s*([a-zA-Z][\w]*\.[a-zA-Z][\w]*)\s*\}\}/g;
const KEYS = new Set<string>(OPPORTUNITY_MESSAGE_VARIABLES);
/** Braces left over after the known placeholders: a typo, never sent. */
const BRACES = /\{\{|\}\}/;
/** The greeting still reads without the name. */
const OPTIONAL = new Set<string>(['contact.firstName']);

export function opportunityMessageValues(
  facts: OpportunityMessageFacts,
): OpportunityMessageValues {
  const { fulfillment } = facts;
  const card = currentCard(facts.card, fulfillment.staleCard);
  const summary = fulfillment.summary ?? {};
  const values: OpportunityMessageValues = {};
  const set = (key: OpportunityMessageVariableKey, value: string | null) => {
    if (value) values[key] = value;
  };

  set('contact.firstName', text(facts.contactName)?.split(/\s+/)[0] ?? null);
  set('company.name', text(facts.companyName));
  set('company.phone', text(facts.companyPhone));
  if (fulfillment.kind === 'order') {
    const items = orderItems(summary.items) ?? text(card.orderItems);
    const total = money(summary.total ?? card.orderTotal);
    set(
      'order.status',
      fulfillmentStatusLabel('order', fulfillment.status).toLowerCase(),
    );
    set('order.eta', duration(fulfillment.etaMinutes));
    set('order.items', items);
    set('order.summary', items && total ? `${items} (total ${total})` : items);
    set('order.address', text(summary.address) ?? text(card.deliveryAddress));
  } else {
    // `scheduledAt` is the confirmed date; the wished one is free text and is
    // never quoted back as confirmed (D12).
    const confirmed = dateTime(card.scheduledAt, facts.timeZone);
    set('reservation.date', date(summary.date) ?? confirmed?.date ?? null);
    set('reservation.time', text(summary.time) ?? confirmed?.time ?? null);
    set('reservation.partySize', text(summary.partySize ?? card.partySize));
  }
  return values;
}

/**
 * Renders the known variables. A required one without a value, a placeholder
 * nobody knows or a stray brace in the template is listed in `missing`: nothing
 * with a hole in it is ever sent. Values are data and are never re-read.
 */
export function renderOpportunityMessage(
  template: string,
  values: OpportunityMessageValues,
): { text: string; missing: string[] } {
  const missing: string[] = [];
  const rendered = template.replace(PATTERN, (whole, key: string) => {
    const value = values[key as OpportunityMessageVariableKey];
    if (KEYS.has(key) && (value || OPTIONAL.has(key))) return value ?? '';
    if (!missing.includes(key)) missing.push(key);
    return whole;
  });
  if (BRACES.test(template.replace(PATTERN, ''))) missing.push('marcador');
  return {
    text: rendered
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/[ \t]+([,.;:!?])/g, '$1')
      .trim(),
    missing,
  };
}

/**
 * A text the person edited is final: nothing in it is expanded again, and any
 * remaining `{{` holds it.
 */
export function literalOpportunityMessage(text: string): {
  text: string;
  missing: string[];
} {
  return { text, missing: BRACES.test(text) ? ['marcador'] : [] };
}

/** What still says the same as before the reopening belongs to the old cycle. */
function currentCard(
  card: Record<string, unknown>,
  stale: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!stale) return card;
  return Object.fromEntries(
    Object.entries(card).filter(
      ([key, value]) =>
        !(key in stale) || JSON.stringify(value) !== JSON.stringify(stale[key]),
    ),
  );
}

/** Positional template parameters, in order of first appearance in the text. */
export function opportunityTemplateParameters(
  template: string,
  values: OpportunityMessageValues,
): string[] {
  const keys = [...template.matchAll(PATTERN)].map((match) => match[1]);
  return [...new Set(keys)]
    .filter((key) => KEYS.has(key))
    .map((key) => values[key as OpportunityMessageVariableKey] ?? '—');
}

function text(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  // One line: a template parameter refuses line breaks and tabs.
  return typeof value === 'string' && value.trim()
    ? value.trim().replace(/\s+/g, ' ')
    : null;
}

function duration(minutes: number | null): string | null {
  if (typeof minutes !== 'number' || minutes <= 0) return null;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${rest} minutos`;
  return rest ? `${hours}h${String(rest).padStart(2, '0')}` : `${hours}h`;
}

function money(value: unknown): string | null {
  const amount = typeof value === 'string' ? Number(value) : value;
  return typeof amount === 'number' && Number.isFinite(amount) && amount > 0
    ? new Intl.NumberFormat('pt-BR', {
        style: 'currency',
        currency: 'BRL',
      }).format(amount)
    : null;
}

function orderItems(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const items = value.flatMap((item: unknown) => {
    const { name, qty } = (item ?? {}) as { name?: unknown; qty?: unknown };
    const label = text(name);
    return label ? [`${text(qty) ?? '1'}x ${label}`] : [];
  });
  return items.length ? items.join(', ') : null;
}

function date(value: unknown): string | null {
  const raw = text(value);
  const iso = raw?.match(/^\d{4}-(\d{2})-(\d{2})$/);
  return iso ? `${iso[2]}/${iso[1]}` : raw;
}

/** A value without offset is the wall clock the team typed. */
function dateTime(
  value: unknown,
  timeZone: string | null,
): { date: string; time: string } | null {
  const raw = text(value);
  const wall = raw?.match(/^\d{4}-(\d{2})-(\d{2})T(\d{2}:\d{2})(.*)$/);
  if (!raw || !wall) return null;
  const [, month, day, time, rest] = wall;
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(rest)) {
    return { date: `${day}/${month}`, time };
  }
  const instant = new Date(raw);
  if (Number.isNaN(instant.getTime())) return null;
  const format = (options: Intl.DateTimeFormatOptions) => {
    try {
      return new Intl.DateTimeFormat('pt-BR', {
        ...options,
        timeZone: timeZone || 'America/Sao_Paulo',
      }).format(instant);
    } catch {
      return new Intl.DateTimeFormat('pt-BR', {
        ...options,
        timeZone: 'America/Sao_Paulo',
      }).format(instant);
    }
  };
  return {
    date: format({ day: '2-digit', month: '2-digit' }),
    time: format({ hour: '2-digit', minute: '2-digit', hour12: false }),
  };
}

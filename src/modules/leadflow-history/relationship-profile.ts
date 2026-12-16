import {
  fulfillmentStatusLabel,
  readFulfillment,
} from '../crm/catalog/fulfillment-status.catalog';
import { ContactRelationship } from '../leadflow-agents/catalog/contact-relationship.catalog';
import { readBusinessContextValue } from '../leadflow-settings/catalog/business-mode-fields.catalog';
import {
  customerHistoryPolicy,
  historyFieldLabels,
} from './catalog/customer-history-policy.catalog';

const MAX_ITEMS = 3;
const MAX_VALUE_LENGTH = 160;

/** Lens and frame fields are free text: a prescription typed there stays out. */
const PRESCRIPTION_TEXT =
  /grau|esf[ée]ric|cil[íi]ndr|\beixo\b|diop|miopia|astigmat|hipermetrop|presbiop|receita|\b(od|oe)\b|(?<![\dA-Za-z$])[+-]\d{1,2}(?:[.,]\d{1,2})?(?!\d)/i;

export type HistoryOpportunity = {
  status: string;
  wonAt: Date | null;
  createdAt: Date;
  businessContext: Record<string, unknown> | null;
};

export type HistoryFact = { key: string; label: string; value: string };

export type RelationshipProfile = {
  relationship: 'lead' | 'customer' | 'unknown';
  firstContactAt: string | null;
  lastContactAt: string | null;
  conversations: number;
  opportunities: {
    total: number;
    won: number;
    lost: number;
    lastWonAt: string | null;
  };
  nextAppointmentAt: string | null;
  lastAttendedAt: string | null;
  /** Layer B. Absent when the mode allows the relationship only. */
  purchases?: { at: string; status: string | null; facts: HistoryFact[] }[];
  reservations?: { at: string; status: string; facts: HistoryFact[] }[];
  favorites?: { name: string; times: number }[];
  usual?: HistoryFact[];
};

export type RelationshipProfileInput = {
  businessMode: string;
  /** A linked agency client; only meaningful in the agency's own scope. */
  linkedClient: boolean;
  conversations: {
    count: number;
    firstAt: Date | null;
    lastAt: Date | null;
  };
  opportunities: HistoryOpportunity[];
  appointments: { nextAt: Date | null; lastAttendedAt: Date | null };
};

const iso = (value: Date | null | undefined) => value?.toISOString() ?? null;

function factValue(raw: unknown, prescriptionGuard: boolean): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const value = String(raw).trim().slice(0, MAX_VALUE_LENGTH);
  if (!value) return null;
  return prescriptionGuard && PRESCRIPTION_TEXT.test(value) ? null : value;
}

/**
 * The whole filter of §8.4 lives here: the output is built key by key from the
 * mode's allowlist, never copied from a card.
 */
export function buildRelationshipProfile(
  input: RelationshipProfileInput,
): RelationshipProfile {
  const { businessMode, opportunities, conversations } = input;
  const policy = customerHistoryPolicy(businessMode);
  const labels = historyFieldLabels(businessMode);
  const prescriptionGuard = businessMode === 'optical_store';
  const won = opportunities.filter((card) => card.status === 'won');
  const lastWonAt = won
    .map((card) => card.wonAt)
    .filter((date): date is Date => date !== null)
    .sort((a, b) => b.getTime() - a.getTime())[0];

  const profile: RelationshipProfile = {
    relationship:
      input.linkedClient || won.length > 0
        ? ContactRelationship.Customer
        : opportunities.length > 0 || conversations.count > 0
          ? ContactRelationship.Lead
          : ContactRelationship.Unknown,
    firstContactAt: iso(conversations.firstAt),
    lastContactAt: iso(conversations.lastAt),
    conversations: conversations.count,
    opportunities: {
      total: opportunities.length,
      won: won.length,
      lost: opportunities.filter((card) => card.status === 'lost').length,
      lastWonAt: iso(lastWonAt),
    },
    nextAppointmentAt: iso(input.appointments.nextAt),
    lastAttendedAt: iso(input.appointments.lastAttendedAt),
  };
  if (policy.allowed.length === 0) return profile;

  const purchases: NonNullable<RelationshipProfile['purchases']> = [];
  const reservations: NonNullable<RelationshipProfile['reservations']> = [];
  for (const card of opportunities) {
    const fulfillment = readFulfillment(card.businessContext);
    const isReservation = fulfillment?.kind === 'reservation';
    const isOrder =
      fulfillment?.kind === 'order' && fulfillment.status !== 'canceled';
    if (!isReservation && !isOrder && (fulfillment || card.status !== 'won'))
      continue;

    // A value left over from the cycle before the card was reopened is absent.
    const read = (key: string) => {
      const raw = readBusinessContextValue(card.businessContext, key);
      const stale = fulfillment?.staleCard;
      return stale && key in stale && stale[key] === raw ? undefined : raw;
    };
    const facts: HistoryFact[] = [];
    for (const key of policy.allowed) {
      const value = factValue(read(key), prescriptionGuard);
      if (value) facts.push({ key, label: labels.get(key) ?? key, value });
    }

    // A reservation is dated by when it is for, when the team confirmed that.
    const scheduled = isReservation
      ? Date.parse(String(read('scheduledAt')))
      : NaN;
    const at = Number.isNaN(scheduled)
      ? (fulfillment?.statusUpdatedAt ?? iso(card.wonAt ?? card.createdAt)!)
      : new Date(scheduled).toISOString();
    const status = fulfillment
      ? fulfillmentStatusLabel(fulfillment.kind, fulfillment.status)
      : null;
    if (isReservation) {
      reservations.push({ at, status: status!, facts });
    } else {
      purchases.push({ at, status, facts });
    }
  }

  const newestFirst = (a: { at: string }, b: { at: string }) =>
    b.at.localeCompare(a.at);
  purchases.sort(newestFirst);
  reservations.sort(newestFirst);

  if (purchases.length) profile.purchases = purchases.slice(0, MAX_ITEMS);
  if (reservations.length)
    profile.reservations = reservations.slice(0, MAX_ITEMS);

  const favorites = repeated(purchases, ['orderItems', 'desiredProduct']);
  if (favorites.length) {
    profile.favorites = favorites
      .slice(0, MAX_ITEMS)
      .map(({ value, times }) => ({ name: value, times }));
  }
  const usual = ['fulfillmentType', 'paymentMethod'].flatMap((key) => {
    const [top] = repeated(purchases, [key]);
    return top ? [{ key, label: top.label, value: top.value }] : [];
  });
  if (usual.length) profile.usual = usual;
  return profile;
}

/** Values seen at least twice across purchases, most frequent first. */
function repeated(
  purchases: { facts: HistoryFact[] }[],
  keys: string[],
): { value: string; label: string; times: number }[] {
  const counts = new Map<
    string,
    { value: string; label: string; times: number }
  >();
  for (const fact of purchases.flatMap((item) => item.facts)) {
    if (!keys.includes(fact.key)) continue;
    const id = fact.value.toLocaleLowerCase('pt-BR');
    const entry = counts.get(id);
    if (entry) entry.times += 1;
    else counts.set(id, { value: fact.value, label: fact.label, times: 1 });
  }
  return [...counts.values()]
    .filter((entry) => entry.times > 1)
    .sort((a, b) => b.times - a.times);
}

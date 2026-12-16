import type { CompanyAwareScope } from '../../../common/context/company-aware-scope';
import type { ContactRelationshipProfileService } from '../../leadflow-history/contact-relationship-profile.service';
import type {
  HistoryFact,
  RelationshipProfile,
} from '../../leadflow-history/relationship-profile';

/**
 * F5B (§8.3) — what the customer history looks like to the model. The privacy
 * allowlist of §8.4 was already applied by the profile; here it only gets
 * smaller.
 */
export type CustomerHistoryContext = Record<string, unknown>;

const MAX_CHARACTERS = 1_500;
const DEFAULT_TIME_ZONE = 'America/Sao_Paulo';
/** What was paid before is not today's price, so the model never gets it. */
const NOT_FOR_THE_MODEL = new Set(['orderTotal']);

function dayIn(timeZone: unknown) {
  const format = (zone: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = format(
      typeof timeZone === 'string' && timeZone ? timeZone : DEFAULT_TIME_ZONE,
    );
  } catch {
    formatter = format(DEFAULT_TIME_ZONE);
  }
  return (value: string | null) =>
    value ? formatter.format(new Date(value)) : undefined;
}

const details = (facts: HistoryFact[]) => {
  const entries = facts
    .filter((fact) => !NOT_FOR_THE_MODEL.has(fact.key))
    .map((fact) => [fact.label, fact.value] as const);
  return entries.length ? Object.fromEntries(entries) : undefined;
};

/** Null when there is nothing before this conversation worth telling. */
export function customerHistoryPromptContext(
  profile: RelationshipProfile | null,
  timeZone?: unknown,
): CustomerHistoryContext | null {
  if (!profile) return null;
  const hasHistory =
    profile.relationship === 'customer' ||
    profile.opportunities.total > 0 ||
    // The current conversation is one of them.
    profile.conversations > 1 ||
    Boolean(profile.lastAttendedAt || profile.nextAppointmentAt) ||
    Boolean(profile.purchases?.length || profile.reservations?.length);
  if (!hasHistory) return null;

  const day = dayIn(timeZone);
  const purchases = (profile.purchases ?? []).map((item) => ({
    date: day(item.at),
    status: item.status ?? undefined,
    details: details(item.facts),
  }));
  const reservations = (profile.reservations ?? []).map((item) => ({
    date: day(item.at),
    status: item.status,
    details: details(item.facts),
  }));
  const usual = details(profile.usual ?? []);
  const context: CustomerHistoryContext = JSON.parse(
    JSON.stringify({
      relationship: profile.relationship,
      firstContactAt: day(profile.firstContactAt),
      conversations:
        profile.conversations > 1 ? profile.conversations : undefined,
      wonOpportunities: profile.opportunities.won || undefined,
      lastWonAt: day(profile.opportunities.lastWonAt),
      lastAttendedAt: day(profile.lastAttendedAt),
      nextAppointmentAt: day(profile.nextAppointmentAt),
      purchases: purchases.length ? purchases : undefined,
      reservations: reservations.length ? reservations : undefined,
      favorites: profile.favorites,
      usual,
    }),
  ) as CustomerHistoryContext;

  // Oldest records go first, then the derived preferences.
  const tooLong = () => JSON.stringify(context).length > MAX_CHARACTERS;
  const lists = () =>
    ['purchases', 'reservations']
      .map((key) => context[key] as unknown[] | undefined)
      .filter((list): list is unknown[] => Boolean(list?.length))
      .sort((a, b) => b.length - a.length);
  while (tooLong() && lists().length) lists()[0].pop();
  if (tooLong()) delete context.favorites;
  if (tooLong()) delete context.usual;
  return context;
}

/**
 * The history of the conversation's contact with the conversation's own
 * company, or null. It fails closed: no contact, a legacy client row without a
 * company, or an agent whose settings belong to another company read nothing.
 */
export async function loadCustomerHistory(
  history: Pick<ContactRelationshipProfileService, 'build'> | undefined,
  input: {
    conversation: CompanyAwareScope & { contactId: string | null };
    settings: {
      agencyClientId?: string | null;
      companyContextId?: string | null;
      companyContextPublished?: Record<string, unknown> | null;
    } | null;
    /** The card of the request being handled now. */
    currentOpportunityId?: string | null;
    onError: () => void;
  },
): Promise<CustomerHistoryContext | null> {
  const { conversation, settings } = input;
  const agencyClientId = conversation.agencyClientId ?? null;
  const companyContextId = conversation.companyContextId ?? null;
  if (
    !history ||
    !settings ||
    !conversation.contactId ||
    Boolean(agencyClientId) !== Boolean(companyContextId) ||
    (settings.agencyClientId ?? null) !== agencyClientId ||
    (settings.companyContextId ?? null) !== companyContextId
  )
    return null;
  try {
    const { profile } = await history.build(
      {
        tenantId: conversation.tenantId,
        workspaceId: conversation.workspaceId,
        agencyClientId,
        companyContextId,
      },
      conversation.contactId,
      input.currentOpportunityId,
    );
    const identity = settings.companyContextPublished?.identity as
      | { timezone?: unknown }
      | undefined;
    return customerHistoryPromptContext(profile, identity?.timezone);
  } catch {
    // The history only personalizes; the contact still gets an answer.
    input.onError();
    return null;
  }
}

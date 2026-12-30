import { randomUUID } from 'node:crypto';
import { In, IsNull, type EntityManager } from 'typeorm';
import { AgencyWorkspaceUserEntity } from '../agency/entities/agency-settings.entities';
import { InboxDomainOutboxEntity } from '../inbox/entities/inbox-domain-outbox.entity';
import type { InboxConversationEntity } from '../inbox/entities/inbox-conversation.entity';
import {
  agendaRulesFromSettings,
  assigneeFor,
  offerableSlots,
  resolveSlot,
  slotLabel,
  type AgendaAvailability,
  type AgendaSlot,
  type BusyInterval,
  type ClosedDays,
  type SlotRefusal,
} from './agent-appointment-availability';
import { sourceChannelOf } from './agent-appointment-request';
import { readAppointmentsAddonEnabled } from './appointments-addon.state';
import { ScheduledItemEntity } from './entities/scheduled-item.entity';

/**
 * The agent books a real appointment (AG7), not a request.
 *
 * One rule runs through this file: the item exists only after the conflict
 * check, inside the same transaction, under a lock that serializes every
 * booking of the same agenda. Whoever tells the contact "confirmed" does so
 * after this returns `booked`.
 */

const APPOINTMENT_TYPES = ['event', 'meeting', 'call'];
/** A commitment with no end still takes this long from whoever holds it. */
const OPEN_ENDED_MINUTES = 60;

export type AgendaScope = {
  tenantId: string;
  workspaceId: string;
  agencyClientId: string | null;
  companyContextId: string | null;
  scopeKind: string | null;
};

export const scopeOfConversation = (
  conversation: InboxConversationEntity,
): AgendaScope => ({
  tenantId: conversation.tenantId,
  workspaceId: conversation.workspaceId,
  agencyClientId: conversation.agencyClientId ?? null,
  companyContextId: conversation.companyContextId ?? null,
  scopeKind: conversation.scopeKind ?? null,
});

/**
 * Who the agenda has to offer: the configured people who are still active
 * members of the workspace, or an empty list for a single-calendar company.
 * `usable` is false when people were configured and none of them can serve.
 */
export async function resolveAssignees(
  manager: EntityManager,
  scope: AgendaScope,
  availability: AgendaAvailability,
): Promise<{ assignees: string[]; usable: boolean }> {
  if (availability.assigneeUserIds.length === 0)
    return { assignees: [], usable: true };
  const members = await manager.getRepository(AgencyWorkspaceUserEntity).find({
    where: {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      userId: In(availability.assigneeUserIds),
      status: 'active',
    },
  });
  const active = new Set(members.map((member) => member.userId));
  const assignees = availability.assigneeUserIds.filter((id) => active.has(id));
  return { assignees, usable: assignees.length > 0 };
}

/**
 * What is already on the agenda between two instants, for this company only.
 * Pending requests (no date), canceled, postponed, missed and completed items
 * take no time.
 */
export async function loadBusyIntervals(
  manager: EntityManager,
  scope: AgendaScope,
  from: Date,
  to: Date,
): Promise<BusyInterval[]> {
  const query = manager
    .getRepository(ScheduledItemEntity)
    .createQueryBuilder('item')
    .select(['item.startAt', 'item.endAt', 'item.assignedUserId'])
    .where('item.tenantId = :tenantId', { tenantId: scope.tenantId })
    .andWhere('item.workspaceId = :workspaceId', {
      workspaceId: scope.workspaceId,
    })
    .andWhere('item.status = :status', { status: 'scheduled' })
    .andWhere('item.type IN (:...types)', { types: APPOINTMENT_TYPES })
    .andWhere('item.startAt IS NOT NULL')
    .andWhere('item.startAt < :to', { to })
    .andWhere(
      `COALESCE(item.end_at, item.start_at + interval '${OPEN_ENDED_MINUTES} minutes') > :from`,
      { from },
    );
  query.andWhere(
    scope.agencyClientId
      ? 'item.agencyClientId = :agencyClientId'
      : 'item.agencyClientId IS NULL',
    { agencyClientId: scope.agencyClientId },
  );
  query.andWhere(
    scope.companyContextId
      ? 'item.companyContextId = :companyContextId'
      : 'item.companyContextId IS NULL',
    { companyContextId: scope.companyContextId },
  );
  const rows = await query.getMany();
  return rows.map((row) => ({
    start: row.startAt as Date,
    end:
      row.endAt ??
      new Date((row.startAt as Date).getTime() + OPEN_ENDED_MINUTES * 60_000),
    assignedUserId: row.assignedUserId,
  }));
}

const horizonEnd = (availability: AgendaAvailability, now: Date) =>
  new Date(now.getTime() + (availability.maxAdvanceDays + 2) * 86_400_000);

export type SlotOffer = {
  slots: AgendaSlot[];
  /** Whoever the conversation is expected to go to, offered first. */
  assignees: string[];
};

/**
 * The free starts the agent may offer right now. Empty when the agenda cannot
 * serve (nobody eligible, nothing free in the horizon): the caller then falls
 * back to a request for the team.
 */
export async function offerSlotsFor(
  manager: EntityManager,
  input: {
    scope: AgendaScope;
    availability: AgendaAvailability;
    closedDates?: ClosedDays;
    preferredAssigneeId?: string | null;
    now?: Date;
    limit?: number;
  },
): Promise<SlotOffer> {
  const now = input.now ?? new Date();
  if (!(await readAppointmentsAddonEnabled(manager, input.scope)))
    return { slots: [], assignees: [] };
  const { assignees, usable } = await resolveAssignees(
    manager,
    input.scope,
    input.availability,
  );
  if (!usable) return { slots: [], assignees };
  const busy = await loadBusyIntervals(
    manager,
    input.scope,
    now,
    horizonEnd(input.availability, now),
  );
  const slots = offerableSlots(
    {
      availability: input.availability,
      closedDates: input.closedDates,
      now,
    },
    busy,
    {
      assignees,
      preferredAssigneeId: input.preferredAssigneeId,
      limit: input.limit,
    },
  );
  return { slots, assignees };
}

export type AgentBookingInput = {
  /** Already locked by the caller (`FOR UPDATE`) inside `manager`'s transaction. */
  conversation: InboxConversationEntity;
  availability: AgendaAvailability;
  closedDates?: ClosedDays;
  slotId: string;
  subject: string | null;
  contactName: string | null;
  opportunityId: string | null;
  /** Who the conversation is expected to go to: tried first, never required. */
  preferredAssigneeId: string | null;
  agentId: string | null;
  decisionId: string;
  now?: Date;
};

export type AgentBookingResult =
  | {
      status: 'booked';
      itemId: string;
      startAt: Date;
      endAt: Date;
      assigneeUserId: string | null;
    }
  | { status: 'already_scheduled'; itemId: string; startAt: Date }
  | {
      status: 'unavailable';
      reason: SlotRefusal | 'taken' | 'no_assignee' | 'addon_disabled';
      alternatives: AgendaSlot[];
    };

/** Everything that serializes the booking of one agenda, in one key. */
const lockKeyOf = (scope: AgendaScope) =>
  `agenda:${scope.tenantId}:${scope.workspaceId}:${scope.agencyClientId ?? '-'}:${scope.companyContextId ?? '-'}`;

/**
 * Takes the agenda's transaction lock. A person dating a pending request takes
 * the same one (before the item's row lock, the order the agent also follows),
 * so the two never write the same request or overlap unseen.
 */
export const lockAgenda = (manager: EntityManager, scope: AgendaScope) =>
  manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    lockKeyOf(scope),
  ]);

/**
 * Books the slot the contact chose, or says why not and what is free instead.
 * Idempotent per conversation: a conversation holding a future appointment gets
 * no second one, and one holding the team's pending request gets that very item
 * dated (one active commitment per conversation).
 */
export async function bookAgentAppointment(
  manager: EntityManager,
  input: AgentBookingInput,
): Promise<AgentBookingResult> {
  const { conversation } = input;
  const scope = scopeOfConversation(conversation);
  const now = input.now ?? new Date();
  const repository = manager.getRepository(ScheduledItemEntity);
  if (!(await readAppointmentsAddonEnabled(manager, scope)))
    return {
      status: 'unavailable',
      reason: 'addon_disabled',
      alternatives: [],
    };
  await lockAgenda(manager, scope);

  // Read under the agenda lock and locking the rows: a request a person has
  // just answered is seen as answered, never overwritten.
  const linked = await repository.find({
    where: {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      sourceConversationId: conversation.id,
      status: 'scheduled',
      type: In(APPOINTMENT_TYPES),
      deletedAt: IsNull(),
    },
    order: { createdAt: 'DESC' },
    lock: { mode: 'pessimistic_write' },
  });
  const held = linked.find(
    (item) => item.startAt && item.startAt.getTime() >= now.getTime(),
  );
  if (held?.startAt)
    return {
      status: 'already_scheduled',
      itemId: held.id,
      startAt: held.startAt,
    };
  const pendingRequest = linked.find((item) => !item.startAt);

  const rules = {
    availability: input.availability,
    closedDates: input.closedDates,
    now,
  };
  const { assignees, usable } = await resolveAssignees(
    manager,
    scope,
    input.availability,
  );
  const alternativesOf = async (taken?: string) => {
    if (!usable) return [];
    const busy = await loadBusyIntervals(
      manager,
      scope,
      now,
      horizonEnd(input.availability, now),
    );
    return offerableSlots(rules, busy, {
      assignees,
      preferredAssigneeId: input.preferredAssigneeId,
      limit: 3,
      exclude: taken ? new Set([taken]) : undefined,
    });
  };
  if (!usable)
    return { status: 'unavailable', reason: 'no_assignee', alternatives: [] };

  const resolved = resolveSlot(rules, input.slotId);
  if ('refusal' in resolved)
    return {
      status: 'unavailable',
      reason: resolved.refusal,
      alternatives: await alternativesOf(),
    };
  const { slot } = resolved;
  const busy = await loadBusyIntervals(
    manager,
    scope,
    slot.startAt,
    slot.endAt,
  );
  const pick = assigneeFor(slot, busy, assignees, input.preferredAssigneeId);
  if (!pick.free)
    return {
      status: 'unavailable',
      reason: 'taken',
      alternatives: await alternativesOf(slot.id),
    };

  const assignedUserId = pick.assigneeUserId ?? input.preferredAssigneeId;
  const booking = {
    source: 'agent',
    slotId: slot.id,
    subject: input.subject,
    agentId: input.agentId,
    decisionId: input.decisionId,
    bookedAt: now.toISOString(),
  };
  let item: ScheduledItemEntity;
  if (pendingRequest) {
    pendingRequest.startAt = slot.startAt;
    pendingRequest.endAt = slot.endAt;
    pendingRequest.timezone = input.availability.timezone;
    pendingRequest.assignedUserId = assignedUserId;
    pendingRequest.ownerUserId ??= assignedUserId;
    pendingRequest.metadata = {
      ...pendingRequest.metadata,
      appointmentStatus: 'confirmed',
      request: {
        ...((pendingRequest.metadata.request as Record<string, unknown>) ?? {}),
        state: 'confirmed',
        answeredAt: now.toISOString(),
        answeredBy: 'agent',
      },
      booking,
    };
    item = await repository.save(pendingRequest);
  } else {
    const title = [
      'Agendamento',
      ...(input.subject ? [input.subject] : []),
      ...(input.contactName ? [input.contactName] : []),
    ]
      .join(' · ')
      .slice(0, 180);
    item = await repository.save(
      repository.create({
        id: randomUUID(),
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        agencyClientId: scope.agencyClientId,
        companyContextId: scope.companyContextId,
        scopeKind: conversation.scopeKind,
        type: 'meeting',
        status: 'scheduled',
        priority: 'medium',
        title,
        description: [
          input.subject ? `Assunto: ${input.subject}` : null,
          'Agendado pelo agente de IA em um horário livre da agenda.',
        ]
          .filter(Boolean)
          .join('\n'),
        notes: null,
        startAt: slot.startAt,
        endAt: slot.endAt,
        dueAt: null,
        allDay: false,
        timezone: input.availability.timezone,
        locationType: 'none',
        locationText: null,
        videoMode: null,
        videoUrl: null,
        phoneUrl: null,
        visibility: 'workspace',
        ownerUserId: assignedUserId,
        assignedUserId,
        createdByUserId: null,
        contactId: conversation.contactId ?? null,
        sourceChannel: sourceChannelOf(conversation.source),
        sourceConversationId: conversation.id,
        sourceLeadId: null,
        sourceOpportunityId: input.opportunityId,
        metadata: { appointmentStatus: 'confirmed', booking },
      }),
    );
  }
  // The same event a person's booking publishes: reminders and score follow.
  const outbox = manager.getRepository(InboxDomainOutboxEntity);
  await outbox.save(
    outbox.create({
      tenantId: item.tenantId,
      workspaceId: item.workspaceId,
      aggregateType: 'scheduled_item',
      aggregateId: item.id,
      eventName: 'leadflow.calendar.appointment.created',
      eventVersion: 1,
      idempotencyKey: `appointment:${item.id}:created`,
      payload: {
        appointmentId: item.id,
        startsAt: slot.startAt.toISOString(),
        serviceRef: item.type,
        channel: item.sourceChannel,
      },
      status: 'pending',
      deliveryKind: 'realtime',
      attempts: 0,
      availableAt: new Date(),
      publishedAt: null,
      lockedAt: null,
      lockedBy: null,
      lastError: null,
      deadLetteredAt: null,
      skippedAt: null,
      skipReason: null,
      retainUntil: null,
    }),
  );
  return {
    status: 'booked',
    itemId: item.id,
    startAt: slot.startAt,
    endAt: slot.endAt,
    assigneeUserId: pick.assigneeUserId,
  };
}

/** What the prompt's `agenda_availability` layer carries. */
export type AgendaSlotsLayer = {
  timezone: string;
  durationMinutes: number;
  slots: Array<{ id: string; label: string }>;
};

/**
 * The prompt layer for the settings' agenda: null whenever the agent cannot
 * book (no structured availability, nobody eligible, nothing free). Null always
 * means "fall back to the request for the team".
 */
export async function agendaSlotsForPrompt(
  manager: EntityManager,
  input: {
    settingsMetadata: Record<string, unknown> | null | undefined;
    /** Published company context: its country decides the holidays. */
    companyContext?: Record<string, unknown> | null;
    scope: AgendaScope;
    preferredAssigneeId?: string | null;
    now?: Date;
  },
): Promise<AgendaSlotsLayer | null> {
  const { availability, closedDates } = agendaRulesFromSettings(
    input.settingsMetadata,
    input.companyContext,
  );
  if (!availability) return null;
  const offer = await offerSlotsFor(manager, {
    scope: input.scope,
    availability,
    closedDates,
    preferredAssigneeId: input.preferredAssigneeId,
    now: input.now,
  });
  if (offer.slots.length === 0) return null;
  return {
    timezone: availability.timezone,
    durationMinutes: availability.slotMinutes,
    slots: offer.slots.map((slot) => ({
      id: slot.id,
      label: slotLabel(slot.startAt, availability.timezone, 'pt'),
    })),
  };
}

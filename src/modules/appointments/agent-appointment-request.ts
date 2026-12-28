import { randomUUID } from 'node:crypto';
import { In, IsNull, type EntityManager } from 'typeorm';
import type { InboxConversationEntity } from '../inbox/entities/inbox-conversation.entity';
import { readAppointmentsAddonEnabled } from './appointments-addon.state';
import { ScheduledItemEntity } from './entities/scheduled-item.entity';

/**
 * A request for an appointment made by an agent (AG6).
 *
 * It is a `scheduled_item` of type `meeting` in the lifecycle `pending` with
 * `metadata.request.state = 'requested'` and no date: the contact only said when
 * they prefer, and the team decides. The storage `status` stays `scheduled`
 * because `chk_scheduled_items_status` has no other value for it; the lifecycle
 * (`metadata.appointmentStatus`) is what every reader already treats as the
 * truth. No appointment event is published until a person confirms it, so no
 * reminder or message goes to the contact for a time nobody agreed to.
 */
export const APPOINTMENT_REQUEST_STATES = [
  'requested',
  'confirmed',
  'declined',
] as const;
export type AppointmentRequestState =
  (typeof APPOINTMENT_REQUEST_STATES)[number];

const REQUESTABLE_TYPES = ['event', 'meeting', 'call'];

/** `chk_scheduled_items_source_channel` accepts only these values. */
export function sourceChannelOf(source: string | null | undefined): string {
  switch (source) {
    case 'whatsapp':
    case 'instagram':
    case 'webchat':
    case 'email':
    case 'phone':
      return source;
    case 'facebook_messenger':
    case 'facebook':
      return 'facebook';
    case 'sms':
      return 'other';
    default:
      return 'inbox';
  }
}

export function isAppointmentRequest(item: {
  metadata?: Record<string, unknown> | null;
}): boolean {
  const request = item.metadata?.request;
  return (
    !!request &&
    typeof request === 'object' &&
    (request as Record<string, unknown>).state === 'requested'
  );
}

export type AgentAppointmentRequestInput = {
  /** Already locked by the caller (`FOR UPDATE`) inside `manager`'s transaction. */
  conversation: InboxConversationEntity;
  preference: string | null;
  subject: string | null;
  contactName: string | null;
  opportunityId: string | null;
  /** Who takes the handoff, when known: the item shows up in their agenda. */
  assignedUserId: string | null;
  agentId: string | null;
  decisionId: string;
};

export type AgentAppointmentRequestResult = {
  itemId: string;
  /** False when the conversation already had a request or an appointment. */
  created: boolean;
};

/**
 * Creates the request, once per conversation. A conversation that already has
 * a pending request or a future appointment (made by a person or an agent) gets
 * no second one: repeating the message, or a new decision on the same thread,
 * returns the existing item. Every read and the insert are scoped by the
 * conversation's own tenant, workspace and company. Null when the company's
 * Agendamentos add-on is off: nothing is read or written.
 */
export async function createAgentAppointmentRequest(
  manager: EntityManager,
  input: AgentAppointmentRequestInput,
): Promise<AgentAppointmentRequestResult | null> {
  const { conversation } = input;
  if (!(await readAppointmentsAddonEnabled(manager, conversation))) return null;
  const repository = manager.getRepository(ScheduledItemEntity);
  const now = new Date();
  const linked = await repository.find({
    where: {
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      sourceConversationId: conversation.id,
      status: 'scheduled',
      type: In(REQUESTABLE_TYPES),
      deletedAt: IsNull(),
    },
    order: { createdAt: 'DESC' },
  });
  const active = linked.find(
    (item) => !item.startAt || item.startAt.getTime() >= now.getTime(),
  );
  if (active) return { itemId: active.id, created: false };

  const subject = input.subject;
  const title = [
    'Solicitação de agendamento',
    ...(subject ? [subject] : []),
    ...(input.contactName ? [input.contactName] : []),
  ]
    .join(' · ')
    .slice(0, 180);
  const description = [
    input.preference ? `Preferência do contato: ${input.preference}` : null,
    subject ? `Assunto: ${subject}` : null,
    'Pedido feito pelo agente de IA; a equipe confirma o horário com o contato.',
  ]
    .filter(Boolean)
    .join('\n');
  const item = await repository.save(
    repository.create({
      id: randomUUID(),
      tenantId: conversation.tenantId,
      workspaceId: conversation.workspaceId,
      agencyClientId: conversation.agencyClientId ?? null,
      companyContextId: conversation.companyContextId ?? null,
      scopeKind: conversation.scopeKind,
      type: 'meeting',
      status: 'scheduled',
      priority: 'medium',
      title,
      description,
      notes: null,
      startAt: null,
      endAt: null,
      dueAt: null,
      allDay: false,
      timezone: null,
      locationType: 'none',
      locationText: null,
      videoMode: null,
      videoUrl: null,
      phoneUrl: null,
      visibility: 'workspace',
      ownerUserId: input.assignedUserId,
      assignedUserId: input.assignedUserId,
      createdByUserId: null,
      contactId: conversation.contactId ?? null,
      sourceChannel: sourceChannelOf(conversation.source),
      sourceConversationId: conversation.id,
      sourceLeadId: null,
      sourceOpportunityId: input.opportunityId,
      metadata: {
        appointmentStatus: 'pending',
        request: {
          state: 'requested' satisfies AppointmentRequestState,
          source: 'agent',
          preference: input.preference,
          subject,
          agentId: input.agentId,
          decisionId: input.decisionId,
          requestedAt: now.toISOString(),
        },
      },
    }),
  );
  return { itemId: item.id, created: true };
}

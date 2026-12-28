import { AgencyWorkspaceUserEntity } from '../../agency/entities/agency-settings.entities';
import { bookAgentAppointment } from '../../appointments/agent-appointment-booking';
import type { AgentBookingResult } from '../../appointments/agent-appointment-booking';
import { ScheduledItemEntity } from '../../appointments/entities/scheduled-item.entity';
import { ContactEntity } from '../../contacts/entities/contact.entity';
import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import { LeadFlowAgentEntity } from '../../leadflow-agents/entities/leadflow-agent.entity';
import { LeadFlowClientSettingsEntity } from '../../leadflow-settings/entities/leadflow-client-settings.entity';
import { InboxChannelEntity } from '../entities/inbox-channel.entity';
import { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import { InboxConversationEventEntity } from '../entities/inbox-conversation-event.entity';
import { InboxGovernedActionEntity } from '../entities/inbox-governed-action.entity';
import { InboxMessageEntity } from '../entities/inbox-message.entity';
import { InboxGovernedActionWorker } from './inbox-governed-action.worker';

// The booking itself (lock, conflict check, insert) is proven against
// PostgreSQL in agent-appointment-booking.postgres.spec.ts. Here the worker is
// proven to turn each outcome into the right text and the right fallback.
jest.mock('../../appointments/agent-appointment-booking', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '../../appointments/agent-appointment-booking',
  ),
  bookAgentAppointment: jest.fn(),
}));
const book = bookAgentAppointment as jest.MockedFunction<
  typeof bookAgentAppointment
>;

const TENANT = '10000000-0000-4000-8000-000000000001';
const WORKSPACE = '20000000-0000-4000-8000-000000000002';
const CONVERSATION = '70000000-0000-4000-8000-000000000007';
const CONTACT = '80000000-0000-4000-8000-000000000008';
const DEFAULT_USER = '30000000-0000-4000-8000-000000000003';

const AVAILABILITY = {
  enabled: true,
  timezone: 'America/Sao_Paulo',
  days: { monday: [{ start: '09:00', end: '12:00' }] },
  slotMinutes: 60,
};

function harness(
  options: {
    allowed?: boolean;
    schedule?: unknown;
    ownershipVersion?: number;
    metadata?: Record<string, unknown>;
    addonOff?: boolean;
    language?: string;
    siblings?: Array<Record<string, unknown>>;
  } = {},
) {
  const conversation = {
    id: CONVERSATION,
    tenantId: TENANT,
    workspaceId: WORKSPACE,
    agencyClientId: null,
    companyContextId: null,
    scopeKind: 'agency',
    channelId: 'channel-1',
    contactId: CONTACT,
    opportunityId: 'opportunity-1',
    assignedUserId: null,
    source: 'whatsapp',
    ownershipState: 'ai_active',
    ownershipVersion: options.ownershipVersion ?? 3,
  };
  const requests: ScheduledItemEntity[] = [];
  const events: Array<Record<string, unknown>> = [];
  const manager = {
    query: jest.fn().mockResolvedValue([]),
    getRepository: jest.fn((entity: unknown) => {
      if (entity === LeadFlowClientSettingsEntity)
        return {
          findOne: jest
            .fn()
            .mockResolvedValue(
              options.addonOff
                ? { enabledApps: { appointments: { enabled: false } } }
                : null,
            ),
        };
      if (entity === InboxConversationEntity)
        return { findOne: jest.fn().mockResolvedValue(conversation) };
      if (entity === InboxMessageEntity)
        return { findOne: jest.fn().mockResolvedValue({ id: 'm-1' }) };
      if (entity === ContactEntity)
        return {
          findOneBy: jest.fn().mockResolvedValue({ displayName: 'Maria' }),
        };
      if (entity === CrmOpportunityEntity)
        return { findOne: jest.fn().mockResolvedValue(null) };
      if (entity === InboxConversationEventEntity)
        return {
          save: jest.fn((value: Record<string, unknown>) => {
            events.push(value);
            return Promise.resolve(value);
          }),
        };
      if (entity === ScheduledItemEntity)
        return {
          create: (value: ScheduledItemEntity) => value,
          find: jest.fn().mockResolvedValue([]),
          save: jest.fn((value: ScheduledItemEntity) => {
            requests.push(value);
            return Promise.resolve(value);
          }),
        };
      throw new Error('Unexpected repository');
    }),
  };
  const dataSource = {
    transaction: (callback: (value: typeof manager) => unknown) =>
      Promise.resolve(callback(manager)),
    getRepository: jest.fn((entity: unknown) => {
      if (entity === LeadFlowAgentEntity)
        return {
          findOneBy: jest.fn().mockResolvedValue({ settingsId: 'settings-1' }),
        };
      if (entity === LeadFlowClientSettingsEntity)
        return {
          findOne: jest.fn().mockResolvedValue({
            metadata: options.metadata ?? { agendaAvailability: AVAILABILITY },
          }),
        };
      if (entity === InboxChannelEntity)
        return {
          findOneBy: jest
            .fn()
            .mockResolvedValue({ defaultAssignedUserId: DEFAULT_USER }),
        };
      if (entity === AgencyWorkspaceUserEntity)
        return {
          findOneBy: jest
            .fn()
            .mockImplementation(({ userId }: { userId: string }) =>
              Promise.resolve({ userId }),
            ),
        };
      if (entity === InboxGovernedActionEntity)
        return {
          findOneBy: jest
            .fn()
            .mockResolvedValue(
              options.siblings === undefined ? null : options.siblings[0],
            ),
        };
      throw new Error('Unexpected repository');
    }),
  };
  const worker = new InboxGovernedActionWorker(
    dataSource as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const action = {
    id: 'action-1',
    tenantId: TENANT,
    workspaceId: WORKSPACE,
    conversationId: CONVERSATION,
    ownershipVersion: 3,
    actionKey: 'schedule_appointment',
    actionType: 'schedule_appointment',
    policyVersion: 'inbox-autonomy-policy-v1',
    auditRef: 'a0000000-0000-4000-8000-00000000000a',
  };
  const decision = {
    id: 'decision-1',
    agentId: 'agent-1',
    tenantId: TENANT,
    workspaceId: WORKSPACE,
    proposal: {},
    contextSnapshot: { latestInboundId: 'm-1' },
    actionPlan: [
      {
        key: 'schedule_appointment',
        type: 'schedule_appointment',
        allowed: options.allowed ?? true,
        schedule: options.schedule ?? {
          slotId: '2026-12-22T14:00',
          subject: 'Orçamento',
          language: options.language ?? 'pt-BR',
        },
      },
    ],
  };
  const internals = worker as unknown as {
    scheduleAppointment: (
      action: unknown,
      decision: unknown,
      conversation: unknown,
    ) => Promise<Record<string, unknown>>;
    bookingReplyFor: (
      action: unknown,
      decision: unknown,
    ) => Promise<{ text: string } | { unresolved: true } | null>;
  };
  return {
    run: () => internals.scheduleAppointment(action, decision, conversation),
    replyFor: () => internals.bookingReplyFor(action, decision),
    requests,
    events,
  };
}

const slot = (id: string, iso: string) => ({
  id,
  startAt: new Date(iso),
  endAt: new Date(new Date(iso).getTime() + 3_600_000),
});

describe('InboxGovernedActionWorker schedule_appointment (AG7)', () => {
  beforeEach(() => book.mockReset());

  it('books, audits, and answers with the server text only after the item exists', async () => {
    book.mockResolvedValue({
      status: 'booked',
      itemId: 'item-1',
      startAt: new Date('2026-12-22T17:00:00Z'),
      endAt: new Date('2026-12-22T18:00:00Z'),
      assigneeUserId: DEFAULT_USER,
    } satisfies AgentBookingResult);
    const h = harness();
    const result = await h.run();
    expect(result).toMatchObject({
      outcome: 'booked',
      appointmentId: 'item-1',
      assigneeUserId: DEFAULT_USER,
    });
    expect(result.replyText).toContain('Agendado!');
    expect(result.replyText).toContain('terça-feira, 22/12 às 14h');
    expect(book).toHaveBeenCalledTimes(1);
    expect(book.mock.calls[0][1]).toMatchObject({
      slotId: '2026-12-22T14:00',
      subject: 'Orçamento',
      contactName: 'Maria',
      preferredAssigneeId: DEFAULT_USER,
      decisionId: 'decision-1',
    });
    expect(h.events).toEqual([
      expect.objectContaining({ eventType: 'appointment_booked' }),
    ]);
    expect(h.requests).toHaveLength(0);
  });

  it('writes the confirmation in the agent language', async () => {
    book.mockResolvedValue({
      status: 'booked',
      itemId: 'item-1',
      startAt: new Date('2026-12-22T17:00:00Z'),
      endAt: new Date('2026-12-22T18:00:00Z'),
      assigneeUserId: null,
    });
    const result = await harness({ language: 'en-US' }).run();
    expect(result.replyText).toContain('Booked!');
    expect(result.replyText).toContain('Tuesday, 22/12 at 14:00');
  });

  it('offers other times when the slot was taken, and never says it is booked', async () => {
    book.mockResolvedValue({
      status: 'unavailable',
      reason: 'taken',
      alternatives: [
        slot('2026-12-22T15:00', '2026-12-22T18:00:00Z'),
        slot('2026-12-23T10:00', '2026-12-23T13:00:00Z'),
      ],
    });
    const h = harness();
    const result = await h.run();
    expect(result).toMatchObject({
      outcome: 'unavailable',
      reason: 'taken',
      alternatives: ['2026-12-22T15:00', '2026-12-23T10:00'],
    });
    expect(result.replyText).toContain('não está mais disponível');
    expect(result.replyText).toContain('terça-feira, 22/12 às 15h');
    expect(result.replyText).not.toMatch(/agendado/i);
    expect(h.requests).toHaveLength(0);
    expect(h.events).toEqual([
      expect.objectContaining({ eventType: 'appointment_booking_unavailable' }),
    ]);
  });

  it('hands the choice to the team when nothing is free', async () => {
    book.mockResolvedValue({
      status: 'unavailable',
      reason: 'taken',
      alternatives: [],
    });
    const h = harness();
    const result = await h.run();
    expect(result).toMatchObject({ outcome: 'requested', created: true });
    expect(result.replyText).toContain('Uma pessoa da equipe');
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].metadata).toMatchObject({
      appointmentStatus: 'pending',
      request: { state: 'requested' },
    });
    expect(h.requests[0].description).toContain('2026-12-22 14:00');
    expect(h.events).toEqual([
      expect.objectContaining({ eventType: 'appointment_requested' }),
    ]);
  });

  it('writes nothing and says nothing when the add-on is off', async () => {
    const h = harness({ addonOff: true });
    await expect(h.run()).rejects.toThrow('appointments_addon_disabled');
    expect(h.requests).toHaveLength(0);
  });

  it('falls back to a request when the agenda was switched off after the offer', async () => {
    const h = harness({ metadata: {} });
    const result = await h.run();
    expect(book).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      outcome: 'requested',
      reason: 'not_configured',
    });
    expect(h.requests).toHaveLength(1);
  });

  it('tells a contact who already holds a time which one it is', async () => {
    book.mockResolvedValue({
      status: 'already_scheduled',
      itemId: 'item-0',
      startAt: new Date('2026-12-23T13:00:00Z'),
    });
    const result = await harness().run();
    expect(result).toMatchObject({
      outcome: 'already_scheduled',
      appointmentId: 'item-0',
    });
    expect(result.replyText).toContain('quarta-feira, 23/12 às 10h');
  });

  it.each([
    ['a plan item the planner refused', { allowed: false }],
    ['an item without a slot', { schedule: { slotId: ' ', subject: null } }],
  ])('fails closed for %s', async (_label, options) => {
    const h = harness(options);
    await expect(h.run()).rejects.toThrow('schedule_appointment_invalid');
    expect(book).not.toHaveBeenCalled();
  });

  it('does not book once a person owns the conversation', async () => {
    await expect(harness({ ownershipVersion: 4 }).run()).rejects.toThrow(
      'ownership_changed',
    );
    expect(book).not.toHaveBeenCalled();
  });

  describe('the reply of a booking turn', () => {
    it('is the booking text when the booking was applied', async () => {
      const h = harness({
        siblings: [
          {
            actionType: 'schedule_appointment',
            status: 'applied',
            applicationResult: { replyText: 'Agendado! Ficamos combinados.' },
          },
        ],
      });
      await expect(h.replyFor()).resolves.toEqual({
        text: 'Agendado! Ficamos combinados.',
      });
    });

    it('is nothing when the booking did not run: the model words never speak for it', async () => {
      for (const status of ['failed', 'stale', 'blocked'])
        await expect(
          harness({
            siblings: [
              {
                actionType: 'schedule_appointment',
                status,
                applicationResult: {},
              },
            ],
          }).replyFor(),
        ).resolves.toEqual({ unresolved: true });
    });

    it('waits while the booking is planned or being applied by another worker', async () => {
      for (const status of ['planned', 'claimed'])
        await expect(
          harness({
            siblings: [
              {
                actionType: 'schedule_appointment',
                status,
                applicationResult: {},
              },
            ],
          }).replyFor(),
        ).resolves.toEqual({ pending: true });
    });

    it('is the model reply when the decision booked nothing', async () => {
      await expect(
        harness({ siblings: undefined }).replyFor(),
      ).resolves.toBeNull();
    });
  });
});

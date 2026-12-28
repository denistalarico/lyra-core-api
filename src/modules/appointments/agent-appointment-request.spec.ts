import { LeadFlowClientSettingsEntity } from '../leadflow-settings/entities/leadflow-client-settings.entity';
import type { EntityManager } from 'typeorm';
import type { InboxConversationEntity } from '../inbox/entities/inbox-conversation.entity';
import {
  createAgentAppointmentRequest,
  isAppointmentRequest,
} from './agent-appointment-request';
import { ScheduledItemEntity } from './entities/scheduled-item.entity';

const TENANT = '10000000-0000-4000-8000-000000000001';
const WORKSPACE = '20000000-0000-4000-8000-000000000002';
const COMPANY = '60000000-0000-4000-8000-000000000006';
const CONVERSATION = '70000000-0000-4000-8000-000000000007';
const CONTACT = '80000000-0000-4000-8000-000000000008';

type Operator = { _type?: string; _value?: unknown };

/** A repository that honours the equality, In and IsNull filters the code uses. */
function memoryManager(rows: ScheduledItemEntity[], settings: unknown = null) {
  const matches = (row: Record<string, unknown>, where: Operator) =>
    Object.entries(where).every(([key, expected]) => {
      const actual = row[key];
      const operator = expected as Operator | null;
      if (operator && typeof operator === 'object' && '_type' in operator) {
        if (operator._type === 'isNull') return actual == null;
        if (operator._type === 'in')
          return (operator._value as unknown[]).includes(actual);
        throw new Error(`Unsupported operator ${String(operator._type)}`);
      }
      return actual === expected;
    });
  const repository = {
    create: (value: ScheduledItemEntity) => value,
    save: (value: ScheduledItemEntity) => {
      rows.push(value);
      return Promise.resolve(value);
    },
    find: ({ where }: { where: Operator }) =>
      Promise.resolve(
        rows.filter((row) =>
          matches(row as unknown as Record<string, unknown>, where),
        ),
      ),
  };
  return {
    getRepository: (entity: unknown) => {
      if (entity === LeadFlowClientSettingsEntity)
        return { findOne: () => Promise.resolve(settings) };
      if (entity !== ScheduledItemEntity)
        throw new Error('Unexpected repository');
      return repository;
    },
  } as unknown as EntityManager;
}

const conversation = (
  overrides: Partial<InboxConversationEntity> = {},
): InboxConversationEntity =>
  ({
    id: CONVERSATION,
    tenantId: TENANT,
    workspaceId: WORKSPACE,
    agencyClientId: null,
    companyContextId: COMPANY,
    scopeKind: 'company',
    contactId: CONTACT,
    source: 'whatsapp',
    ...overrides,
  }) as InboxConversationEntity;

const input = (overrides = {}) => ({
  conversation: conversation(),
  preference: 'terça à tarde',
  subject: 'Orçamento',
  contactName: 'Maria Souza',
  opportunityId: '90000000-0000-4000-8000-000000000009',
  assignedUserId: '30000000-0000-4000-8000-000000000003',
  agentId: 'a0000000-0000-4000-8000-00000000000a',
  decisionId: 'b0000000-0000-4000-8000-00000000000b',
  ...overrides,
});

describe('createAgentAppointmentRequest (AG6)', () => {
  it('creates one pending, undated request carrying conversation, contact, scope and owner', async () => {
    const rows: ScheduledItemEntity[] = [];
    const result = await createAgentAppointmentRequest(
      memoryManager(rows),
      input(),
    );

    expect(result?.created).toBe(true);
    expect(rows).toHaveLength(1);
    const [item] = rows;
    expect(item).toMatchObject({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      companyContextId: COMPANY,
      scopeKind: 'company',
      type: 'meeting',
      status: 'scheduled',
      startAt: null,
      endAt: null,
      dueAt: null,
      contactId: CONTACT,
      sourceChannel: 'whatsapp',
      sourceConversationId: CONVERSATION,
      sourceOpportunityId: '90000000-0000-4000-8000-000000000009',
      assignedUserId: '30000000-0000-4000-8000-000000000003',
      createdByUserId: null,
    });
    expect(item.title).toBe(
      'Solicitação de agendamento · Orçamento · Maria Souza',
    );
    expect(item.description).toContain('Preferência do contato: terça à tarde');
    expect(item.metadata).toMatchObject({
      appointmentStatus: 'pending',
      request: { state: 'requested', source: 'agent', subject: 'Orçamento' },
    });
    expect(isAppointmentRequest(item)).toBe(true);
  });

  it('does not duplicate: a second request on the same conversation returns the first', async () => {
    const rows: ScheduledItemEntity[] = [];
    const manager = memoryManager(rows);
    const first = await createAgentAppointmentRequest(manager, input());
    const second = await createAgentAppointmentRequest(
      manager,
      input({ decisionId: 'c0000000-0000-4000-8000-00000000000c' }),
    );

    expect(second).toEqual({ itemId: first?.itemId, created: false });
    expect(rows).toHaveLength(1);
  });

  it('counts a future appointment made by a person, but not a past or canceled one', async () => {
    const base = {
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      sourceConversationId: CONVERSATION,
      type: 'meeting',
      deletedAt: null,
    };
    const future = Object.assign(new ScheduledItemEntity(), {
      ...base,
      id: 'future',
      status: 'scheduled',
      startAt: new Date(Date.now() + 86_400_000),
    });
    const past = Object.assign(new ScheduledItemEntity(), {
      ...base,
      id: 'past',
      status: 'scheduled',
      startAt: new Date(Date.now() - 86_400_000),
    });
    const canceled = Object.assign(new ScheduledItemEntity(), {
      ...base,
      id: 'canceled',
      status: 'canceled',
      startAt: null,
    });

    const blocked = await createAgentAppointmentRequest(
      memoryManager([future]),
      input(),
    );
    expect(blocked).toEqual({ itemId: 'future', created: false });

    const rows = [past, canceled];
    const created = await createAgentAppointmentRequest(
      memoryManager(rows),
      input(),
    );
    expect(created?.created).toBe(true);
    expect(rows).toHaveLength(3);
  });

  it('never reuses an item of another tenant, workspace or conversation', async () => {
    const foreign = (overrides: Record<string, unknown>) =>
      Object.assign(new ScheduledItemEntity(), {
        id: `foreign-${Object.keys(overrides)[0]}`,
        tenantId: TENANT,
        workspaceId: WORKSPACE,
        sourceConversationId: CONVERSATION,
        type: 'meeting',
        status: 'scheduled',
        startAt: null,
        deletedAt: null,
        ...overrides,
      });
    const rows = [
      foreign({ tenantId: '11111111-1111-4111-8111-111111111111' }),
      foreign({ workspaceId: '22222222-2222-4222-8222-222222222222' }),
      foreign({ sourceConversationId: '33333333-3333-4333-8333-333333333333' }),
    ];
    const result = await createAgentAppointmentRequest(
      memoryManager(rows),
      input(),
    );
    expect(result?.created).toBe(true);
    expect(rows).toHaveLength(4);
  });

  it.each([
    ['whatsapp', 'whatsapp'],
    ['facebook_messenger', 'facebook'],
    ['sms', 'other'],
    ['manual', 'inbox'],
  ])(
    'maps the conversation source %s to the allowed channel %s',
    async (source, expected) => {
      const rows: ScheduledItemEntity[] = [];
      await createAgentAppointmentRequest(
        memoryManager(rows),
        input({ conversation: conversation({ source }) }),
      );
      expect(rows[0].sourceChannel).toBe(expected);
    },
  );

  it.each([
    ['off', { enabledApps: { appointments: { enabled: false } } }],
    ['missing from a configured context', { enabledApps: {} }],
  ])('creates nothing when the add-on is %s', async (_label, settings) => {
    const rows: ScheduledItemEntity[] = [];
    await expect(
      createAgentAppointmentRequest(memoryManager(rows, settings), input()),
    ).resolves.toBeNull();
    expect(rows).toHaveLength(0);
  });
});

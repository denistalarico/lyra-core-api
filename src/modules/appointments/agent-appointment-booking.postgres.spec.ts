import { randomUUID } from 'node:crypto';
import { AgencyDataSource } from '../../database/agency-typeorm.datasource';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import { AgencyWorkspaceUserEntity } from '../agency/entities/agency-settings.entities';
import { InboxDomainOutboxEntity } from '../inbox/entities/inbox-domain-outbox.entity';
import { InboxConversationEntity } from '../inbox/entities/inbox-conversation.entity';
import {
  bookAgentAppointment,
  lockAgenda,
  offerSlotsFor,
  scopeOfConversation,
  type AgentBookingResult,
} from './agent-appointment-booking';
import { createAgentAppointmentRequest } from './agent-appointment-request';
import type { AgendaAvailability } from './agent-appointment-availability';
import { ScheduledItemEntity } from './entities/scheduled-item.entity';

const run = describePostgresIntegration();

// Monday 2026-12-21 08:00 in São Paulo. Notice 120 min: first start 10:00.
const NOW = new Date('2026-12-21T11:00:00Z');
const SLOT = '2026-12-21T10:00';
const OTHER_SLOT = '2026-12-21T11:00';

run('Agent appointment booking PostgreSQL (AG7)', () => {
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const rolled: Array<() => Promise<unknown>> = [];

  type Company = { agencyClientId: string; companyContextId: string };
  const companies: Company[] = [];
  // The database ties a conversation to a real company context, and an item to
  // its conversation's scope: so the companies here are real rows.
  const newCompany = async (): Promise<Company> => {
    const contactId = randomUUID();
    const company = {
      agencyClientId: randomUUID(),
      companyContextId: randomUUID(),
    };
    await AgencyDataSource.query(
      `INSERT INTO contacts (id, tenant_id, workspace_id, type, display_name)
       VALUES ($1, $2, $3, 'organization', 'AG7 booking spec')`,
      [contactId, tenantId, workspaceId],
    );
    await AgencyDataSource.query(
      `INSERT INTO agency_clients (id, tenant_id, workspace_id, contact_id, display_name)
       VALUES ($1, $2, $3, $4, 'AG7 booking spec')`,
      [company.agencyClientId, tenantId, workspaceId, contactId],
    );
    await AgencyDataSource.query(
      `INSERT INTO agency_client_company_contexts
        (id, tenant_id, workspace_id, agency_client_id, company_contact_id, status, is_primary)
       VALUES ($1, $2, $3, $4, $5, 'active', true)`,
      [
        company.companyContextId,
        tenantId,
        workspaceId,
        company.agencyClientId,
        contactId,
      ],
    );
    companies.push(company);
    rolled.push(async () => {
      await AgencyDataSource.query(
        'DELETE FROM agency_client_company_contexts WHERE id = $1',
        [company.companyContextId],
      );
      await AgencyDataSource.query('DELETE FROM agency_clients WHERE id = $1', [
        company.agencyClientId,
      ]);
      await AgencyDataSource.query('DELETE FROM contacts WHERE id = $1', [
        contactId,
      ]);
    });
    return company;
  };
  let main: Company;

  const availability = (
    overrides: Partial<AgendaAvailability> = {},
  ): AgendaAvailability => ({
    enabled: true,
    timezone: 'America/Sao_Paulo',
    days: {
      sunday: [],
      monday: [{ start: '09:00', end: '12:00' }],
      tuesday: [],
      wednesday: [],
      thursday: [],
      friday: [],
      saturday: [],
    },
    slotMinutes: 60,
    minNoticeMinutes: 120,
    maxAdvanceDays: 14,
    assigneeUserIds: [],
    ...overrides,
  });

  const conversation = (
    overrides: Partial<InboxConversationEntity> & {
      company?: Company | null;
    } = {},
  ): Promise<InboxConversationEntity> => {
    const { company: given, ...rest } = overrides;
    const company = given === undefined ? main : given;
    return AgencyDataSource.getRepository(InboxConversationEntity).save({
      tenantId,
      workspaceId,
      agencyClientId: company?.agencyClientId ?? null,
      companyContextId: company?.companyContextId ?? null,
      scopeKind: company ? 'company' : 'agency',
      source: 'whatsapp',
      externalThreadId: `thread-${randomUUID()}`,
      status: 'open',
      ownershipState: 'ai_active',
      ownershipVersion: 1,
      aiEnabled: true,
      metadata: {},
      ...rest,
    } as Partial<InboxConversationEntity> as InboxConversationEntity);
  };

  const book = (
    conv: InboxConversationEntity,
    options: {
      slotId?: string;
      availability?: AgendaAvailability;
    } = {},
  ): Promise<AgentBookingResult> =>
    AgencyDataSource.transaction((manager) =>
      bookAgentAppointment(manager, {
        conversation: conv,
        availability: options.availability ?? availability(),
        slotId: options.slotId ?? SLOT,
        subject: 'Orçamento',
        contactName: 'Maria',
        opportunityId: null,
        preferredAssigneeId: null,
        agentId: null,
        decisionId: randomUUID(),
        now: NOW,
      }),
    );

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
    main = await newCompany();
    const members = AgencyDataSource.getRepository(AgencyWorkspaceUserEntity);
    for (const [userId, name] of [
      [userA, 'A'],
      [userB, 'B'],
    ])
      await members.save({
        tenantId,
        workspaceId,
        userId,
        name,
        email: `${userId}@example.test`,
        role: 'member',
        status: 'active',
        lastAccess: '',
      });
    rolled.push(() => members.delete({ tenantId }));
  });

  afterAll(async () => {
    await AgencyDataSource.getRepository(InboxDomainOutboxEntity).delete({
      tenantId,
    });
    await AgencyDataSource.getRepository(ScheduledItemEntity).delete({
      tenantId,
    });
    await AgencyDataSource.getRepository(InboxConversationEntity).delete({
      tenantId,
    });
    for (const cleanup of rolled) await cleanup();
    await AgencyDataSource.destroy();
  });

  it('gives a slot to exactly one of two concurrent confirmations', async () => {
    const [first, second] = [await conversation(), await conversation()];
    const results = await Promise.all([
      book(first, { slotId: SLOT }),
      book(second, { slotId: SLOT }),
    ]);
    const booked = results.filter((result) => result.status === 'booked');
    const refused = results.filter((result) => result.status === 'unavailable');
    expect(booked).toHaveLength(1);
    expect(refused).toHaveLength(1);
    const loser = refused[0];
    if (loser.status !== 'unavailable') throw new Error('unreachable');
    expect(loser.reason).toBe('taken');
    // Offered instead: other times, never the one just taken.
    expect(loser.alternatives.length).toBeGreaterThan(0);
    expect(loser.alternatives.map((slot) => slot.id)).not.toContain(SLOT);
    const rows = await AgencyDataSource.getRepository(ScheduledItemEntity).find(
      {
        where: { tenantId, companyContextId: main.companyContextId },
      },
    );
    expect(
      rows.filter(
        (row) => row.startAt?.toISOString() === '2026-12-21T13:00:00.000Z',
      ),
    ).toHaveLength(1);
  });

  it('survives a burst: many contacts, one slot, one winner', async () => {
    const slot = '2026-12-21T09:00';
    const wide = availability({ minNoticeMinutes: 0 });
    const burstCompany = await newCompany();
    const contenders = await Promise.all(
      Array.from({ length: 8 }, () => conversation({ company: burstCompany })),
    );
    const results = await Promise.all(
      contenders.map((contender) =>
        book(contender, { slotId: slot, availability: wide }),
      ),
    );
    expect(results.filter((r) => r.status === 'booked')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'unavailable')).toHaveLength(7);
  });

  it('writes the item with its origin and publishes the created event', async () => {
    const conv = await conversation();
    const result = await book(conv, { slotId: OTHER_SLOT });
    expect(result.status).toBe('booked');
    if (result.status !== 'booked') return;
    const item = await AgencyDataSource.getRepository(
      ScheduledItemEntity,
    ).findOneByOrFail({ id: result.itemId });
    expect(item).toMatchObject({
      tenantId,
      workspaceId,
      companyContextId: main.companyContextId,
      status: 'scheduled',
      type: 'meeting',
      sourceConversationId: conv.id,
      sourceChannel: 'whatsapp',
      timezone: 'America/Sao_Paulo',
    });
    expect(item.startAt?.toISOString()).toBe('2026-12-21T14:00:00.000Z');
    expect(item.endAt?.toISOString()).toBe('2026-12-21T15:00:00.000Z');
    expect(item.metadata).toMatchObject({
      appointmentStatus: 'confirmed',
      booking: { source: 'agent', slotId: OTHER_SLOT },
    });
    const events = await AgencyDataSource.getRepository(
      InboxDomainOutboxEntity,
    ).find({ where: { tenantId, aggregateId: result.itemId } });
    expect(events).toEqual([
      expect.objectContaining({
        eventName: 'leadflow.calendar.appointment.created',
        idempotencyKey: `appointment:${result.itemId}:created`,
      }),
    ]);
  });

  it('is idempotent per conversation and dates the team request instead of duplicating it', async () => {
    // Another company's calendar: no clash with the burst above.
    const scoped = await conversation({ company: await newCompany() });
    const slot = '2026-12-21T09:00';
    const wide = availability({ minNoticeMinutes: 0, maxAdvanceDays: 14 });
    const request = await AgencyDataSource.transaction((manager) =>
      createAgentAppointmentRequest(manager, {
        conversation: scoped,
        preference: 'segunda cedo',
        subject: 'Orçamento',
        contactName: null,
        opportunityId: null,
        assignedUserId: null,
        agentId: null,
        decisionId: randomUUID(),
      }),
    );
    const first = await book(scoped, { slotId: slot, availability: wide });
    expect(first).toMatchObject({ status: 'booked', itemId: request!.itemId });
    const again = await book(scoped, {
      slotId: '2026-12-21T10:00',
      availability: wide,
    });
    expect(again).toMatchObject({
      status: 'already_scheduled',
      itemId: request!.itemId,
    });
    const rows = await AgencyDataSource.getRepository(ScheduledItemEntity).find(
      { where: { tenantId, sourceConversationId: scoped.id } },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({
      appointmentStatus: 'confirmed',
      request: { state: 'confirmed', answeredBy: 'agent' },
    });
  });

  it('waits for a person dating the request and then leaves it alone (shared lock, read again)', async () => {
    const scoped = await conversation({ company: await newCompany() });
    const request = await AgencyDataSource.transaction((manager) =>
      createAgentAppointmentRequest(manager, {
        conversation: scoped,
        preference: 'segunda cedo',
        subject: 'Orçamento',
        contactName: null,
        opportunityId: null,
        assignedUserId: null,
        agentId: null,
        decisionId: randomUUID(),
      }),
    );
    const wide = availability({ minNoticeMinutes: 0, maxAdvanceDays: 14 });
    const personsSlot = new Date('2026-12-21T17:00:00Z');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => undefined;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    // What a manual confirmation does: the agenda lock, then the row.
    const person = AgencyDataSource.transaction(async (manager) => {
      await lockAgenda(manager, scopeOfConversation(scoped));
      const repository = manager.getRepository(ScheduledItemEntity);
      const item = await repository.findOneOrFail({
        where: { id: request!.itemId },
        lock: { mode: 'pessimistic_write' },
      });
      locked();
      await held;
      item.startAt = personsSlot;
      item.endAt = new Date(personsSlot.getTime() + 3_600_000);
      item.metadata = {
        ...item.metadata,
        request: { state: 'confirmed', answeredByUserId: 'person' },
      };
      await repository.save(item);
    });
    await lockTaken;
    const agent = book(scoped, {
      slotId: '2026-12-21T09:00',
      availability: wide,
    });
    // The agent is queued behind the person, not racing them.
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await person;
    const result = await agent;
    expect(result).toMatchObject({
      status: 'already_scheduled',
      itemId: request!.itemId,
    });
    const rows = await AgencyDataSource.getRepository(ScheduledItemEntity).find(
      { where: { tenantId, sourceConversationId: scoped.id } },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].startAt?.toISOString()).toBe(personsSlot.toISOString());
    expect(rows[0].metadata).toMatchObject({
      request: { state: 'confirmed', answeredByUserId: 'person' },
    });
    expect(rows[0].metadata).not.toHaveProperty('booking');
  });

  it('never lets another company or tenant take a slot away', async () => {
    const slot = '2026-12-21T11:00';
    const companyA = await newCompany();
    const companyB = await newCompany();
    const inA = await conversation({ company: companyA });
    const inB = await conversation({ company: companyB });
    // Another tenant with the same agenda shape: agency scope, same slot.
    const otherTenant = await conversation({
      tenantId: randomUUID(),
      workspaceId: randomUUID(),
      company: null,
    });
    const agencyScope = await conversation({ company: null });
    expect((await book(inA, { slotId: slot })).status).toBe('booked');
    expect((await book(inB, { slotId: slot })).status).toBe('booked');
    expect((await book(agencyScope, { slotId: slot })).status).toBe('booked');
    expect((await book(otherTenant, { slotId: slot })).status).toBe('booked');
    // And the same company still sees its own commitment.
    expect(
      (
        await book(await conversation({ company: companyA }), {
          slotId: slot,
        })
      ).status,
    ).toBe('unavailable');
    await AgencyDataSource.getRepository(ScheduledItemEntity).delete({
      tenantId: otherTenant.tenantId,
    });
    await AgencyDataSource.getRepository(InboxDomainOutboxEntity).delete({
      tenantId: otherTenant.tenantId,
    });
    await AgencyDataSource.getRepository(InboxConversationEntity).delete({
      tenantId: otherTenant.tenantId,
    });
  });

  it('shares the slot among the eligible people and refuses past their number', async () => {
    const company = await newCompany();
    const team = availability({ assigneeUserIds: [userA, userB] });
    const slot = '2026-12-21T10:00';
    const contenders = await Promise.all(
      Array.from({ length: 3 }, () => conversation({ company })),
    );
    const results = await Promise.all(
      contenders.map((contender) =>
        book(contender, { slotId: slot, availability: team }),
      ),
    );
    const booked = results.filter(
      (result): result is Extract<AgentBookingResult, { status: 'booked' }> =>
        result.status === 'booked',
    );
    expect(booked).toHaveLength(2);
    expect(booked.map((result) => result.assigneeUserId).sort()).toEqual(
      [userA, userB].sort(),
    );
    expect(results.filter((r) => r.status === 'unavailable')).toHaveLength(1);
  });

  it('treats a company whose people are all inactive as unable to book', async () => {
    const result = await book(
      await conversation({ company: await newCompany() }),
      {
        availability: availability({ assigneeUserIds: [randomUUID()] }),
      },
    );
    expect(result).toEqual({
      status: 'unavailable',
      reason: 'no_assignee',
      alternatives: [],
    });
    const probe = await conversation();
    const offer = await AgencyDataSource.transaction((manager) =>
      offerSlotsFor(manager, {
        scope: scopeOfConversation(probe),
        availability: availability({ assigneeUserIds: [randomUUID()] }),
        now: NOW,
      }),
    );
    expect(offer.slots).toEqual([]);
  });

  it('frees the slot when the commitment is canceled, and a pending request takes none', async () => {
    const company = await newCompany();
    const first = await conversation({ company });
    const booked = await book(first, { slotId: '2026-12-21T10:00' });
    expect(booked.status).toBe('booked');
    if (booked.status !== 'booked') return;
    // A request with no date holds no time.
    const pending = await conversation({ company });
    await AgencyDataSource.transaction((manager) =>
      createAgentAppointmentRequest(manager, {
        conversation: pending,
        preference: 'qualquer',
        subject: null,
        contactName: null,
        opportunityId: null,
        assignedUserId: null,
        agentId: null,
        decisionId: randomUUID(),
      }),
    );
    const offerBefore = await AgencyDataSource.transaction((manager) =>
      offerSlotsFor(manager, {
        scope: scopeOfConversation(first),
        availability: availability(),
        now: NOW,
      }),
    );
    expect(offerBefore.slots.map((slot) => slot.id)).not.toContain(
      '2026-12-21T10:00',
    );
    await AgencyDataSource.getRepository(ScheduledItemEntity).update(
      { id: booked.itemId },
      { status: 'canceled' },
    );
    const offerAfter = await AgencyDataSource.transaction((manager) =>
      offerSlotsFor(manager, {
        scope: scopeOfConversation(first),
        availability: availability(),
        now: NOW,
      }),
    );
    expect(offerAfter.slots.map((slot) => slot.id)).toContain(
      '2026-12-21T10:00',
    );
  });

  it('refuses a slot the grid does not hold, whatever the model typed', async () => {
    for (const slotId of ['2026-12-21T10:30', '2026-12-26T10:00', 'amanhã'])
      expect(
        await book(await conversation({ company: await newCompany() }), {
          slotId,
        }),
      ).toMatchObject({ status: 'unavailable' });
  });
});

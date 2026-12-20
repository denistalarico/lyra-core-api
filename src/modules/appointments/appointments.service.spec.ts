import type { DataSource, EntityManager, Repository } from 'typeorm';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { InboxDomainOutboxEntity } from '../inbox/entities/inbox-domain-outbox.entity';
import type { TeamChatMeetingsService } from '../team-chat/services/team-chat-meetings.service';
import { AppointmentsService } from './appointments.service';
import { ScheduledItemEntity } from './entities/scheduled-item.entity';
import { ScheduledItemParticipantEntity } from './entities/scheduled-item-participant.entity';
import { ScheduledItemReminderEntity } from './entities/scheduled-item-reminder.entity';

type StoredEntity = { id: string; createdAt?: Date; updatedAt?: Date };

function createRepository<T extends StoredEntity>(rows: T[]) {
  let sequence = 0;
  return {
    create: jest.fn((value: T) => value),
    save: jest.fn((value: T) => {
      const now = new Date();
      value.id ||= `90000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
      value.createdAt ??= now;
      value.updatedAt = now;
      const index = rows.findIndex((row) => row.id === value.id);
      if (index >= 0) rows[index] = value;
      else rows.push(value);
      return Promise.resolve(value);
    }),
    findOne: jest.fn(({ where }: { where: { id?: string } }) =>
      Promise.resolve(
        rows.find((row) => !where.id || row.id === where.id) ?? null,
      ),
    ),
    find: jest.fn(() => Promise.resolve(rows)),
  } as unknown as Repository<T>;
}

describe('AppointmentsService', () => {
  const ctx = {
    tenantId: '10000000-0000-4000-8000-000000000001',
    workspaceId: '20000000-0000-4000-8000-000000000002',
    userId: '30000000-0000-4000-8000-000000000003',
  };

  let items: ScheduledItemEntity[];
  let participants: ScheduledItemParticipantEntity[];
  let reminders: ScheduledItemReminderEntity[];
  let outbox: InboxDomainOutboxEntity[];
  let service: AppointmentsService;
  let itemRepository: Repository<ScheduledItemEntity>;
  let meetings: jest.Mocked<
    Pick<
      TeamChatMeetingsService,
      | 'createForAppointment'
      | 'syncAppointmentBinding'
      | 'detachAppointmentBinding'
    >
  >;

  beforeEach(() => {
    items = [];
    participants = [];
    reminders = [];
    outbox = [];
    itemRepository = createRepository(items);
    const participantRepository = createRepository(participants);
    const reminderRepository = createRepository(reminders);
    const outboxRepository = createRepository(outbox);
    const manager = {
      query: jest.fn(() => Promise.resolve([])),
      getRepository: jest.fn((entity) => {
        if (entity === ScheduledItemEntity) return itemRepository;
        if (entity === ScheduledItemParticipantEntity) {
          return participantRepository;
        }
        if (entity === ScheduledItemReminderEntity) return reminderRepository;
        if (entity === InboxDomainOutboxEntity) return outboxRepository;
        throw new Error(`Unexpected repository: ${String(entity)}`);
      }),
    } as unknown as EntityManager;
    const dataSource = {
      transaction: jest.fn(
        (callback: (transactionManager: EntityManager) => unknown) =>
          Promise.resolve(callback(manager)),
      ),
    } as unknown as DataSource;
    meetings = {
      createForAppointment: jest.fn<
        ReturnType<TeamChatMeetingsService['createForAppointment']>,
        Parameters<TeamChatMeetingsService['createForAppointment']>
      >(() =>
        Promise.resolve({
          meetingRoomId: '40000000-0000-4000-8000-000000000004',
          publicUrl: '/meet/leadflow-room',
          providerRoomName: 'agency-workspace-room',
        }),
      ),
      syncAppointmentBinding: jest.fn<
        ReturnType<TeamChatMeetingsService['syncAppointmentBinding']>,
        Parameters<TeamChatMeetingsService['syncAppointmentBinding']>
      >(() =>
        Promise.resolve({
          meetingRoomId: '40000000-0000-4000-8000-000000000004',
          publicUrl: '/meet/leadflow-room',
          providerRoomName: 'agency-workspace-room',
        }),
      ),
      detachAppointmentBinding: jest.fn<
        ReturnType<TeamChatMeetingsService['detachAppointmentBinding']>,
        Parameters<TeamChatMeetingsService['detachAppointmentBinding']>
      >(() => Promise.resolve()),
    };
    service = new AppointmentsService(
      dataSource,
      itemRepository,
      participantRepository,
      reminderRepository,
      meetings as unknown as TeamChatMeetingsService,
    );
  });

  it('creates a pending native-video appointment and leaves its future confirmation window to the scheduler', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-07-31T12:00:00.000Z'));

    try {
      const result = await service.createScheduledItem(ctx, {
        type: 'meeting',
        title: 'Diagnóstico',
        startAt: '2026-08-01T13:00:00.000Z',
        endAt: '2026-08-01T14:00:00.000Z',
        locationType: 'video',
        videoMode: 'native',
        metadata: { appointmentStatus: 'pending' },
      });

      expect(result.videoUrl).toBe('/meet/leadflow-room');
      expect(result.metadata).toMatchObject({
        appointmentStatus: 'pending',
        meetingRoomId: '40000000-0000-4000-8000-000000000004',
        meetingProvider: 'livekit',
      });
      expect(meetings.createForAppointment).toHaveBeenCalledTimes(1);
      expect(outbox.map((event) => event.eventName)).toEqual([
        'leadflow.calendar.appointment.created',
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('isolates agenda roots to Company A while allowing a shared Contact participant', async () => {
    const companyAContext = {
      ...ctx,
      managedContext: {
        productKey: 'leadflow',
        operatingMode: 'client',
        clientId: '60000000-0000-4000-8000-000000000006',
        companyContextId: '70000000-0000-4000-8000-000000000007',
        managedTenantId: null,
      },
    } as const;
    const stored = await service.createScheduledItem(companyAContext, {
      type: 'task',
      title: 'Retorno',
      contactId: '80000000-0000-4000-8000-000000000008',
    });
    expect(stored).toMatchObject({
      agencyClientId: companyAContext.managedContext.clientId,
      companyContextId: companyAContext.managedContext.companyContextId,
      scopeKind: 'company',
      contactId: '80000000-0000-4000-8000-000000000008',
    });
    await service.addParticipant(companyAContext, stored.id, {
      participantType: 'contact',
      contactId: '80000000-0000-4000-8000-000000000008',
    } as never);
    expect(participants).toContainEqual(
      expect.objectContaining({
        scheduledItemId: stored.id,
        contactId: '80000000-0000-4000-8000-000000000008',
      }),
    );

    const repository = itemRepository as unknown as {
      find: jest.Mock;
      findOne: jest.Mock;
    };
    await service.listScheduledItems(companyAContext);
    expect(repository.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          agencyClientId: companyAContext.managedContext.clientId,
          companyContextId: companyAContext.managedContext.companyContextId,
          scopeKind: 'company',
        }),
      }),
    );
    await service.listScheduledItems(companyAContext, {
      relatedUserId: ctx.userId,
    });
    const scope = {
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      agencyClientId: companyAContext.managedContext.clientId,
      companyContextId: companyAContext.managedContext.companyContextId,
      scopeKind: 'company',
    };
    expect(repository.find).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: [
          expect.objectContaining({ ...scope, ownerUserId: ctx.userId }),
          expect.objectContaining({ ...scope, createdByUserId: ctx.userId }),
          expect.objectContaining({ ...scope, assignedUserId: ctx.userId }),
        ],
      }),
    );

    repository.findOne.mockResolvedValue(null);
    await expect(
      service.getScheduledItem(companyAContext, 'item-b'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.patchScheduledItem(companyAContext, 'item-b', {
        title: 'Editado',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.deleteScheduledItem(companyAContext, 'item-b'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(repository.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'item-b',
          agencyClientId: companyAContext.managedContext.clientId,
          companyContextId: companyAContext.managedContext.companyContextId,
          scopeKind: 'company',
        }),
      }),
    );
  });

  it('publishes confirmation_pending immediately when the declared window is already due', async () => {
    await service.createScheduledItem(ctx, {
      type: 'meeting',
      title: 'Diagnóstico imediato',
      startAt: '2030-08-01T13:00:00.000Z',
      metadata: {
        appointmentStatus: 'pending',
        confirmationDueAt: '2020-01-01T00:00:00.000Z',
      },
    });

    expect(outbox.map((event) => event.eventName)).toEqual([
      'leadflow.calendar.appointment.created',
      'leadflow.calendar.appointment.confirmation_pending',
    ]);
  });

  it('maps no-show to the legacy missed storage status and emits the canonical event once', async () => {
    const item = Object.assign(new ScheduledItemEntity(), {
      id: '50000000-0000-4000-8000-000000000005',
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      type: 'meeting',
      status: 'scheduled',
      title: 'Reunião',
      description: null,
      startAt: new Date('2026-08-02T13:00:00.000Z'),
      dueAt: null,
      locationType: 'video',
      videoMode: 'native',
      videoUrl: '/meet/leadflow-room',
      sourceChannel: 'manual',
      metadata: {
        appointmentStatus: 'confirmed',
        meetingRoomId: '40000000-0000-4000-8000-000000000004',
      },
      createdAt: new Date('2026-07-28T12:00:00.000Z'),
      updatedAt: new Date('2026-07-28T12:00:00.000Z'),
      deletedAt: null,
    });
    items.push(item);

    const result = await service.patchAppointmentLifecycleStatus(ctx, item.id, {
      status: 'no_show',
      reason: 'operator_marked',
    });

    expect(result.status).toBe('missed');
    expect(result.metadata.appointmentStatus).toBe('no_show');
    expect(meetings.syncAppointmentBinding).toHaveBeenCalledWith(
      expect.anything(),
      '40000000-0000-4000-8000-000000000004',
      expect.objectContaining({ lifecycleStatus: 'no_show' }),
      expect.anything(),
    );
    expect(outbox.map((event) => event.eventName)).toEqual([
      'leadflow.calendar.appointment.updated',
      'leadflow.calendar.appointment.no_show',
    ]);

    await service.patchAppointmentLifecycleStatus(ctx, item.id, {
      status: 'no_show',
    });
    expect(outbox).toHaveLength(2);
  });

  it('marks an overdue current appointment as no-show atomically and rejects an obsolete clock', async () => {
    const item = Object.assign(new ScheduledItemEntity(), {
      id: '51000000-0000-4000-8000-000000000005',
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      type: 'meeting',
      status: 'scheduled',
      title: 'Reunião sem presença',
      description: null,
      startAt: new Date('2026-08-02T13:00:00.000Z'),
      endAt: new Date('2026-08-02T14:00:00.000Z'),
      dueAt: null,
      locationType: 'physical',
      videoMode: null,
      videoUrl: null,
      sourceChannel: 'manual',
      metadata: { appointmentStatus: 'pending' },
      createdAt: new Date('2026-07-28T12:00:00.000Z'),
      updatedAt: new Date('2026-07-28T12:00:00.000Z'),
      deletedAt: null,
    });
    items.push(item);

    await expect(
      service.markNoShowIfDue(
        ctx,
        item.id,
        '2026-08-01T13:00:00.000Z',
        new Date('2026-08-02T14:30:00.000Z'),
      ),
    ).resolves.toBe('not_eligible');
    expect(outbox).toHaveLength(0);

    await expect(
      service.markNoShowIfDue(
        ctx,
        item.id,
        item.startAt.toISOString(),
        new Date('2026-08-02T14:30:00.000Z'),
      ),
    ).resolves.toBe('marked');

    expect(item.status).toBe('missed');
    expect(item.metadata).toMatchObject({
      appointmentStatus: 'no_show',
      noShowDetection: 'scheduler',
      noShowDetectedAt: '2026-08-02T14:30:00.000Z',
    });
    expect(outbox.map((event) => event.eventName)).toEqual([
      'leadflow.calendar.appointment.updated',
      'leadflow.calendar.appointment.no_show',
    ]);
  });

  it.each([
    ['confirmed', 'scheduled', 'leadflow.calendar.appointment.confirmed'],
    ['canceled', 'canceled', 'leadflow.calendar.appointment.cancelled'],
    ['completed', 'completed', 'leadflow.calendar.appointment.completed'],
  ] as const)(
    'persists lifecycle %s and emits its canonical event',
    async (lifecycleStatus, storageStatus, eventName) => {
      const item = Object.assign(new ScheduledItemEntity(), {
        id: `60000000-0000-4000-8000-00000000000${outbox.length}`,
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
        type: 'meeting',
        status: 'scheduled',
        title: 'Reunião',
        description: null,
        startAt: new Date('2026-08-03T13:00:00.000Z'),
        dueAt: null,
        locationType: 'physical',
        videoMode: null,
        videoUrl: null,
        sourceChannel: 'manual',
        metadata: { appointmentStatus: 'pending' },
        createdAt: new Date('2026-07-28T12:00:00.000Z'),
        updatedAt: new Date('2026-07-28T12:00:00.000Z'),
        deletedAt: null,
      });
      items.push(item);

      const result = await service.patchAppointmentLifecycleStatus(
        ctx,
        item.id,
        { status: lifecycleStatus },
      );

      expect(result.status).toBe(storageStatus);
      expect(outbox.map((event) => event.eventName)).toEqual([
        'leadflow.calendar.appointment.updated',
        eventName,
      ]);
    },
  );

  it('detaches the LiveKit room when an appointment changes modality', async () => {
    const item = Object.assign(new ScheduledItemEntity(), {
      id: '70000000-0000-4000-8000-000000000007',
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      type: 'meeting',
      status: 'scheduled',
      title: 'Reunião externa',
      description: null,
      startAt: new Date('2026-08-04T13:00:00.000Z'),
      dueAt: null,
      locationType: 'video',
      videoMode: 'native',
      videoUrl: '/meet/leadflow-room',
      sourceChannel: 'manual',
      metadata: {
        appointmentStatus: 'confirmed',
        meetingRoomId: '40000000-0000-4000-8000-000000000004',
        meetingProvider: 'livekit',
      },
      createdAt: new Date('2026-07-28T12:00:00.000Z'),
      updatedAt: new Date('2026-07-28T12:00:00.000Z'),
      deletedAt: null,
    });
    items.push(item);

    const result = await service.patchScheduledItem(ctx, item.id, {
      locationType: 'video',
      videoMode: 'external_url',
      videoUrl: 'https://meet.example.com/external',
    });

    expect(meetings.detachAppointmentBinding).toHaveBeenCalledTimes(1);
    expect(result.videoUrl).toBe('https://meet.example.com/external');
    expect(result.metadata).not.toHaveProperty('meetingRoomId');
  });

  describe('agent appointment request (AG6)', () => {
    const request = () =>
      Object.assign(new ScheduledItemEntity(), {
        id: '52000000-0000-4000-8000-000000000005',
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
        type: 'meeting',
        status: 'scheduled',
        title: 'Solicitação de agendamento',
        description: null,
        startAt: null,
        endAt: null,
        dueAt: null,
        locationType: 'none',
        videoMode: null,
        sourceChannel: 'whatsapp',
        sourceConversationId: '70000000-0000-4000-8000-000000000007',
        metadata: {
          appointmentStatus: 'pending',
          request: { state: 'requested', preference: 'terça à tarde' },
        },
        createdAt: new Date('2026-07-28T12:00:00.000Z'),
        updatedAt: new Date('2026-07-28T12:00:00.000Z'),
        deletedAt: null,
      });

    it('confirms a request on a date, publishes created once and refuses a second answer', async () => {
      const item = request();
      items.push(item);

      const confirmed = await service.confirmAppointmentRequest(ctx, item.id, {
        startAt: '2026-08-05T14:00:00.000Z',
        endAt: '2026-08-05T15:00:00.000Z',
        assignedUserId: ctx.userId,
      });

      expect(confirmed.startAt?.toISOString()).toBe('2026-08-05T14:00:00.000Z');
      expect(confirmed.status).toBe('scheduled');
      expect(confirmed.assignedUserId).toBe(ctx.userId);
      expect(confirmed.metadata).toMatchObject({
        appointmentStatus: 'confirmed',
        request: { state: 'confirmed', answeredByUserId: ctx.userId },
      });
      expect(outbox.map((event) => event.eventName)).toEqual([
        'leadflow.calendar.appointment.created',
      ]);

      await expect(
        service.confirmAppointmentRequest(ctx, item.id, {
          startAt: '2026-08-06T14:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(
        service.declineAppointmentRequest(ctx, item.id, {}),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(outbox).toHaveLength(1);
    });

    it('declines a request keeping the record as canceled', async () => {
      const item = request();
      items.push(item);

      const declined = await service.declineAppointmentRequest(ctx, item.id, {
        reason: 'sem agenda na semana',
      });

      expect(declined.status).toBe('canceled');
      expect(declined.metadata).toMatchObject({
        appointmentStatus: 'canceled',
        request: { state: 'declined', declineReason: 'sem agenda na semana' },
      });
      expect(outbox.map((event) => event.eventName)).toEqual([
        'leadflow.calendar.appointment.cancelled',
      ]);
    });

    it('does not confirm a normal appointment through the request command', async () => {
      const item = request();
      item.metadata = { appointmentStatus: 'confirmed' } as never;
      items.push(item);

      await expect(
        service.confirmAppointmentRequest(ctx, item.id, {
          startAt: '2026-08-05T14:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('needs a date to confirm a request through the lifecycle status', async () => {
      const item = request();
      items.push(item);

      await expect(
        service.patchAppointmentLifecycleStatus(ctx, item.id, {
          status: 'confirmed',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      const canceled = await service.patchAppointmentLifecycleStatus(
        ctx,
        item.id,
        { status: 'canceled' },
      );
      expect(canceled.metadata).toMatchObject({
        request: { state: 'declined' },
      });
    });
  });
});

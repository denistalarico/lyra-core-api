import { ForbiddenException } from '@nestjs/common';
import { ClientConversationMeetingService } from './client-conversation-meeting.service';

describe('F6 — client channel meeting invitation (D14)', () => {
  const actor = {
    tenantId: 't',
    workspaceId: 'w',
    userId: 'u',
    role: 'member',
  };
  const scope = {
    tenantId: 't',
    workspaceId: 'w',
    agencyClientId: 'c',
    companyContextId: 'co',
  };
  const room = {
    id: 'room',
    title: 'Alinhamento',
    publicSlug: 'slug',
    accessMode: 'public_link',
    status: 'scheduled',
    startsAt: new Date('2027-01-05T13:00:00.000Z'),
  };

  function setup(overrides: Record<string, unknown> = {}) {
    const mocks = {
      access: { resolveScope: jest.fn().mockResolvedValue(scope) },
      conversations: {
        detail: jest.fn().mockResolvedValue({}),
        findAccessible: jest.fn().mockResolvedValue({ id: 'conv' }),
        findPlatformLine: jest.fn().mockResolvedValue(null),
        publishCard: jest.fn().mockResolvedValue({
          status: 'posted',
          message: { id: 'm', createdAt: new Date() },
        }),
      },
      meetings: {
        get: jest.fn().mockResolvedValue({ ...room, ...overrides }),
        create: jest.fn().mockResolvedValue({ ...room, ...overrides }),
      },
      permissions: { assertAny: jest.fn().mockResolvedValue(undefined) },
      notifications: { publishMessageCreated: jest.fn() },
      clientRealtime: { broadcastMessageCreated: jest.fn() },
      agencyRealtime: { broadcastMessageCreated: jest.fn() },
    };
    const service = new ClientConversationMeetingService(
      mocks.access as never,
      mocks.conversations as never,
      mocks.meetings as never,
      mocks.permissions as never,
      mocks.notifications as never,
      mocks.clientRealtime as never,
      mocks.agencyRealtime as never,
    );
    return { service, ...mocks };
  }
  const invite = (
    service: ClientConversationMeetingService,
    input: Record<string, unknown>,
  ) => service.invite(actor, 'co', 'conv', { requestId: 'req', ...input });

  it('posts the guest link of an existing room to both rooms and notifies', async () => {
    const t = setup();
    await invite(t.service, { meetingRoomId: 'room' });
    expect(t.permissions.assertAny).toHaveBeenCalledWith(
      actor,
      ['agency.chat.channels.view.assigned'],
      expect.anything(),
    );
    expect(t.conversations.publishCard).toHaveBeenCalledWith(
      scope,
      {
        kind: 'meeting_card',
        meetingRoomId: 'room',
        title: 'Alinhamento',
        publicPath: '/meet/slug',
        startsAt: '2027-01-05T13:00:00.000Z',
      },
      'client_conversation.meeting:conv:req',
    );
    expect(t.meetings.create).not.toHaveBeenCalled();
    expect(t.clientRealtime.broadcastMessageCreated).toHaveBeenCalled();
    expect(t.notifications.publishMessageCreated).toHaveBeenCalled();
  });

  it('creating a room takes the Team Chat create permission', async () => {
    const t = setup();
    t.permissions.assertAny.mockRejectedValue(new ForbiddenException());
    await expect(invite(t.service, { title: 'Nova' })).rejects.toMatchObject({
      status: 403,
    });
    expect(t.permissions.assertAny).toHaveBeenCalledWith(
      actor,
      ['agency.chat.channels.create.department'],
      expect.anything(),
    );
    expect(t.meetings.create).not.toHaveBeenCalled();
  });

  it.each([{}, { title: '  ' }, { title: 'x', meetingRoomId: 'room' }])(
    'refuses %j',
    async (input) => {
      const t = setup();
      await expect(invite(t.service, input)).rejects.toMatchObject({
        response: { code: 'client_conversation_meeting_input_invalid' },
      });
    },
  );

  it.each([
    [{ accessMode: 'private' }, 'client_conversation_meeting_no_guest_link'],
    [{ status: 'ended' }, 'client_conversation_meeting_closed'],
    [{ status: 'canceled' }, 'client_conversation_meeting_closed'],
  ])('refuses a room %j', async (overrides, code) => {
    const t = setup(overrides);
    await expect(
      invite(t.service, { meetingRoomId: 'room' }),
    ).rejects.toMatchObject({ response: { code } });
    expect(t.conversations.publishCard).not.toHaveBeenCalled();
  });

  it('a retry returns the sent card without creating another room', async () => {
    const t = setup();
    t.conversations.findPlatformLine.mockResolvedValue({ id: 'm' });
    await expect(invite(t.service, { title: 'Nova' })).resolves.toEqual({
      message: { id: 'm' },
    });
    expect(t.meetings.create).not.toHaveBeenCalled();
    expect(t.clientRealtime.broadcastMessageCreated).not.toHaveBeenCalled();
  });
});

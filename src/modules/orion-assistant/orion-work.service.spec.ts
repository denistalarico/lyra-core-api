import { ForbiddenException } from '@nestjs/common';
import { OrionWorkService } from './orion-work.service';

/**
 * D24 — the reschedule is checked on the contact the appointment has inside the
 * transaction that moves it, not on the one stored with the card.
 */
describe('OrionWorkService reschedule by an agent', () => {
  const OLD = '11111111-1111-4111-8111-111111111111';
  const NEW = '22222222-2222-4222-8222-222222222222';

  function service(contactNow: string) {
    const moved = jest.fn();
    const row = {
      id: 'card',
      surface: 'operations_room',
      agentId: 'agent',
      intent: 'reschedule_appointment',
      status: 'pending_confirmation',
      revision: 1,
      result: null,
      payload: {
        draft: { plannedDate: '2099-01-10', plannedTime: '10:00' },
        targetId: 'appointment',
        contactId: OLD,
      },
    };
    const manager = { query: jest.fn().mockResolvedValue([row]) };
    const agenda = {
      patchAppointment: async (
        _ctx: unknown,
        _id: string,
        _dto: unknown,
        guard: (item: { contactId: string }) => Promise<void>,
      ) => {
        await guard({ contactId: contactNow });
        moved();
      },
    };
    const agents = {
      list: () => Promise.resolve({ items: [{ id: 'agent', channels: [] }] }),
      findScopedEntity: () =>
        Promise.resolve({
          id: 'agent',
          name: 'Ana',
          metadata: { allowedActions: ['schedule_appointment'] },
        }),
    };
    const work = new OrionWorkService(
      {
        transaction: (run: (m: typeof manager) => unknown) => run(manager),
      } as never,
      {} as never,
      { can: () => Promise.resolve(true) } as never,
      { assert: () => Promise.resolve() } as never,
      // Only the contact of the card is on the agent's channels.
      {
        agentReach: (_c: unknown, _ids: unknown, _k: unknown, ids: string[]) =>
          Promise.resolve(new Set(ids.filter((id) => id === OLD))),
      } as never,
      agents as never,
      { timeZone: 'America/Sao_Paulo' } as never,
      {} as never,
      agenda as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const confirm = () =>
      work.confirm(
        { kind: 'agency', permission: { userId: 'user' } } as never,
        { tenantId: 't', workspaceId: 'w', userId: 'user' } as never,
        'card',
        1,
      );
    return { confirm, moved };
  }

  it('refuses a contact that left the agent channels', async () => {
    const { confirm, moved } = service(NEW);
    await expect(confirm()).rejects.toBeInstanceOf(ForbiddenException);
    expect(moved).not.toHaveBeenCalled();
  });

  it('moves it while the contact is still within reach', async () => {
    const { confirm, moved } = service(OLD);
    await confirm();
    expect(moved).toHaveBeenCalledTimes(1);
  });
});

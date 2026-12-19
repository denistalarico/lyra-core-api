import { BadRequestException } from '@nestjs/common';
import { LeadFlowAgentService } from './leadflow-agent.service';
import { defaultAttendanceFlow } from '../catalog/attendance-flow.default';

type Internals = {
  validateBehaviorConfig: (
    value: Record<string, unknown>,
    businessMode?: string | null,
  ) => Record<string, unknown>;
  preserveAttendanceFlow: (
    agent: { behaviorConfig: Record<string, unknown> },
    previous: unknown,
    input: unknown,
  ) => void;
};

const service = Object.create(
  LeadFlowAgentService.prototype,
) as unknown as Internals;

const dangling = {
  version: 1,
  entryNodeId: 'greet',
  nodes: [
    { id: 'greet', type: 'greeting', title: 'Abertura', next: 'info' },
    { id: 'info', type: 'inform', title: 'Informar' },
  ],
};

describe('saving the attendance tab', () => {
  it('assumes the introduction on the first reply, as the screen and runtime do', () => {
    expect(service.validateBehaviorConfig({}).introductionPolicy).toBe(
      'first_reply',
    );
    expect(
      service.validateBehaviorConfig({ introductionPolicy: 'never' })
        .introductionPolicy,
    ).toBe('never');
    // The assistant disclosure stays even though the screen no longer shows it.
    expect(service.validateBehaviorConfig({}).aiDisclosure).toBe(
      'Sou um assistente virtual.',
    );
  });

  it('saves a complete flow turned on, and the default flow is one', () => {
    const attendance = {
      mode: 'flow',
      flow: defaultAttendanceFlow('sales', 'local_services'),
    };
    expect(
      service.validateBehaviorConfig({ attendance }, 'local_services'),
    ).toMatchObject({ attendance: { mode: 'flow' } });
  });

  it('refuses a flow that does not end with the switch on (400)', () => {
    expect(() =>
      service.validateBehaviorConfig({
        attendance: { mode: 'flow', flow: dangling },
      }),
    ).toThrow(BadRequestException);
  });

  it('refuses the switch on without a flow', () => {
    expect(() =>
      service.validateBehaviorConfig({ attendance: { mode: 'flow' } }),
    ).toThrow(BadRequestException);
  });

  it('keeps an unfinished flow stored while the switch is off', () => {
    const saved = service.validateBehaviorConfig({
      attendance: { mode: 'text', flow: dangling },
    });
    expect(saved.attendance).toMatchObject({
      mode: 'text',
      flow: { entryNodeId: 'greet' },
    });
  });

  it('keeps the product selection when a screen that does not know it saves', () => {
    const agent = {
      behaviorConfig: { attendance: { version: 2, instructions: 'novo' } },
    };
    service.preserveAttendanceFlow(
      agent,
      { version: 2, offerScope: ['Corte'], instructions: 'antigo' },
      { instructions: 'novo' },
    );
    expect(agent.behaviorConfig.attendance).toMatchObject({
      instructions: 'novo',
      offerScope: ['Corte'],
    });
    // Sending the list (even empty = all) replaces it.
    const replaced = {
      behaviorConfig: { attendance: { version: 2, offerScope: ['Barba'] } },
    };
    service.preserveAttendanceFlow(
      replaced,
      { version: 2, offerScope: ['Corte'] },
      { offerScope: ['Barba'] },
    );
    expect(replaced.behaviorConfig.attendance).toMatchObject({
      offerScope: ['Barba'],
    });
  });
});

describe('saving the handoff routes', () => {
  const MARINA = '3f0f0d3e-6f4e-4c3a-8f0a-1b2c3d4e5f60';
  const PAULO = '5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  type RoutesInternals = {
    workspaceUsersRepository: { find: jest.Mock };
    requireWorkspaceId: (ctx: unknown) => string;
    validateHandoffRoutes: (
      ctx: { tenantId: string; workspaceId: string; role?: string },
      stored: unknown,
      incoming: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
  };
  const route = (id: string, targetId: string) => ({
    id,
    description: 'falar sobre reclamação',
    targetType: 'user',
    targetId,
  });
  const ctx = { tenantId: 'tenant', workspaceId: 'workspace' };

  function routesService(activeUserIds: string[]) {
    const find = jest.fn(
      ({ where }: { where: { tenantId: string; userId: { _value: string[] } } }) =>
        Promise.resolve(
          where.userId._value
            .filter((userId) => activeUserIds.includes(userId))
            .map((userId) => ({ userId })),
        ),
    );
    const instance = Object.create(
      LeadFlowAgentService.prototype,
    ) as unknown as RoutesInternals;
    instance.workspaceUsersRepository = { find };
    instance.requireWorkspaceId = (value) =>
      (value as { workspaceId: string }).workspaceId;
    return { instance, find };
  }

  it('leaves the routes alone when the screen does not send them', async () => {
    const { instance, find } = routesService([MARINA]);
    await expect(
      instance.validateHandoffRoutes(ctx, {}, { targetUserIds: [] }),
    ).resolves.toEqual({});
    expect(find).not.toHaveBeenCalled();
  });

  it('saves routes to active members of the same tenant and workspace', async () => {
    const { instance, find } = routesService([MARINA, PAULO]);
    const saved = await instance.validateHandoffRoutes(ctx, {}, {
      routes: [route('a', MARINA), route('b', PAULO)],
      defaultRouteId: 'a',
    });
    expect(saved).toMatchObject({ defaultRouteId: 'a' });
    expect(find).toHaveBeenCalledWith({
      where: expect.objectContaining({
        tenantId: 'tenant',
        workspaceId: 'workspace',
        status: 'active',
      }) as unknown,
    });
  });

  it('refuses a person who is not an active member (400)', async () => {
    const { instance } = routesService([MARINA]);
    await expect(
      instance.validateHandoffRoutes(ctx, {}, {
        routes: [route('a', PAULO)],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('refuses malformed routes (400)', async () => {
    const { instance } = routesService([MARINA]);
    await expect(
      instance.validateHandoffRoutes(ctx, {}, {
        routes: [{ ...route('a', MARINA), targetType: 'sector' }],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('keeps a stored route whose person has since left, so saving other things still works', async () => {
    const { instance } = routesService([]);
    await expect(
      instance.validateHandoffRoutes(
        ctx,
        { routes: [route('a', PAULO)], defaultRouteId: 'a' },
        { routes: [route('a', PAULO)], defaultRouteId: 'a' },
      ),
    ).resolves.toMatchObject({ defaultRouteId: 'a' });
  });

  it('checks a changed default against the stored routes', async () => {
    const { instance } = routesService([MARINA]);
    await expect(
      instance.validateHandoffRoutes(
        ctx,
        { routes: [route('a', MARINA)] },
        { defaultRouteId: 'a' },
      ),
    ).resolves.toMatchObject({ defaultRouteId: 'a' });
    await expect(
      instance.validateHandoffRoutes(
        ctx,
        { routes: [route('a', MARINA)] },
        { defaultRouteId: 'z' },
      ),
    ).rejects.toThrow(BadRequestException);
  });
});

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
  assertFlowOnlyRole: (
    type: string,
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

describe('"Pedidos e reservas" always in a flow', () => {
  const onFlow = { version: 2, mode: 'flow' };

  it('refuses to send a concierge that runs a flow back to Instruções (400)', () => {
    expect(() =>
      service.assertFlowOnlyRole('concierge', onFlow, { mode: 'text' }),
    ).toThrow(BadRequestException);
  });

  it('lets a screen that does not send the mode, or keeps the flow, save', () => {
    expect(() =>
      service.assertFlowOnlyRole('concierge', onFlow, { instructions: 'x' }),
    ).not.toThrow();
    expect(() =>
      service.assertFlowOnlyRole('concierge', onFlow, { mode: 'flow' }),
    ).not.toThrow();
  });

  it('does not touch a concierge saved before the rule, still on text', () => {
    expect(() =>
      service.assertFlowOnlyRole('concierge', { version: 2 }, { mode: 'text' }),
    ).not.toThrow();
    expect(() =>
      service.assertFlowOnlyRole('concierge', undefined, { mode: 'text' }),
    ).not.toThrow();
  });

  it('applies to the role only', () => {
    expect(() =>
      service.assertFlowOnlyRole('sales', onFlow, { mode: 'text' }),
    ).not.toThrow();
  });
});

describe('saving the handoff routes', () => {
  const MARINA = '3f0f0d3e-6f4e-4c3a-8f0a-1b2c3d4e5f60';
  const PAULO = '5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  type RoutesInternals = {
    workspaceUsersRepository: { find: jest.Mock };
    agentsRepository: { manager: { getRepository: jest.Mock } };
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
    const pipelines: Array<Record<string, unknown>> = [];
    const stages: Array<Record<string, unknown>> = [];
    const match = (list: Array<Record<string, unknown>>, where: Record<string, unknown>) =>
      Promise.resolve(
        list.find((item) =>
          Object.entries(where).every(([key, value]) => item[key] === value),
        ) ?? null,
      );
    instance.agentsRepository = {
      manager: {
        getRepository: jest.fn((entity: { name: string }) => ({
          findOneBy: (where: Record<string, unknown>) =>
            match(entity.name === 'CrmPipelineEntity' ? pipelines : stages, where),
        })),
      },
    };
    instance.requireWorkspaceId = (value) =>
      (value as { workspaceId: string }).workspaceId;
    return { instance, find, pipelines, stages };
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

  describe('routes to a pipeline', () => {
    const PIPE = '7c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
    const STAGE = '9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';
    const pipelineRoute = (stageId?: string) => ({
      id: 'p',
      description: 'comprar',
      targetType: 'pipeline',
      targetId: PIPE,
      ...(stageId ? { stageId } : {}),
    });
    const scoped = { tenantId: 'tenant', workspaceId: 'workspace' };

    it('saves a route to an active pipeline of this workspace, with its own stage', async () => {
      const { instance, pipelines, stages } = routesService([]);
      pipelines.push({ id: PIPE, ...scoped, status: 'active' });
      stages.push({ id: STAGE, ...scoped, pipelineId: PIPE });
      await expect(
        instance.validateHandoffRoutes(ctx, {}, { routes: [pipelineRoute(STAGE)] }),
      ).resolves.toMatchObject({
        routes: [expect.objectContaining({ targetId: PIPE, stageId: STAGE })],
      });
    });

    it.each([
      ['a pipeline of another tenant', { tenantId: 'other' }],
      ['an archived pipeline', { status: 'archived' }],
    ])('refuses %s (400)', async (_label, override) => {
      const { instance, pipelines } = routesService([]);
      pipelines.push({ id: PIPE, ...scoped, status: 'active', ...override });
      await expect(
        instance.validateHandoffRoutes(ctx, {}, { routes: [pipelineRoute()] }),
      ).rejects.toThrow(BadRequestException);
    });

    it('refuses an entry stage from another pipeline (400)', async () => {
      const { instance, pipelines, stages } = routesService([]);
      pipelines.push({ id: PIPE, ...scoped, status: 'active' });
      stages.push({ id: STAGE, ...scoped, pipelineId: 'another-pipeline' });
      await expect(
        instance.validateHandoffRoutes(ctx, {}, { routes: [pipelineRoute(STAGE)] }),
      ).rejects.toThrow(BadRequestException);
    });

    it('keeps a stored route as it is, without asking the CRM again', async () => {
      const { instance } = routesService([]);
      await expect(
        instance.validateHandoffRoutes(
          ctx,
          { routes: [pipelineRoute()] },
          { routes: [pipelineRoute()] },
        ),
      ).resolves.toMatchObject({ routes: [expect.objectContaining({ id: 'p' })] });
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

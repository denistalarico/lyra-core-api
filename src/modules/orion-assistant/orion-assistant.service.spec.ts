import { ConflictException, NotFoundException } from '@nestjs/common';
import { OrionLimitError, OrionProviderError } from '../orion/orion.errors';
import { assertOrionLimits } from '../orion/orion-budget.service';
import type { OrionAccess } from '../orion/tools/orion-tool-access.service';
import {
  DAILY_LIMIT_TEXT,
  NOT_MY_AREA_TEXT,
  PRIVATE_ONLY_TEXT,
} from './orion-assistant.answers';
import {
  OrionAssistantService,
  type OrionAskInput,
} from './orion-assistant.service';

const AGENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHANNEL = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const access = {
  kind: 'client_area',
  context: {
    tenantId: 't',
    workspaceId: 'w',
    agencyClientId: 'c',
    companyContextId: 'co',
    userId: 'u',
  },
} as unknown as OrionAccess;

function build(options: { available?: boolean; permission?: string } = {}) {
  const data = {
    permission: jest.fn().mockResolvedValue(options.permission ?? 'ok'),
    allowed: jest.fn().mockResolvedValue(['tasks']),
    read: jest.fn().mockResolvedValue({ text: 'dados', links: [] }),
  };
  const provider = {
    providerName: 'openai-compatible',
    classifierModelName: 'gpt-6-luna',
    classify: jest.fn().mockResolvedValue({
      content: '{"intent":"invoices","period":"today"}',
      usage: {},
      attempts: 1,
    }),
  };
  const budget = {
    reserve: jest.fn().mockResolvedValue({ id: 'turn-1' }),
    succeed: jest.fn(),
    fail: jest.fn(),
  };
  const agents = {
    list: jest.fn().mockResolvedValue({
      items: [
        {
          id: AGENT,
          name: 'Bia',
          status: 'active',
          channels: [
            { externalRef: CHANNEL, status: 'active', config: {} },
            { externalRef: 'not-a-uuid', status: 'active', config: {} },
            { externalRef: AGENT, status: 'disabled', config: {} },
          ],
        },
      ],
    }),
  };
  const service = new OrionAssistantService(
    data as never,
    { available: options.available ?? true } as never,
    provider as never,
    budget as never,
    agents as never,
    { query: jest.fn().mockResolvedValue([]) } as never,
    {
      resolveActorNames: jest.fn().mockResolvedValue({ u: 'Ana Souza' }),
    } as never,
  );
  const ask = (text: string, extra: Partial<OrionAskInput> = {}) =>
    service.ask({
      access,
      ctx: { tenantId: 't', workspaceId: 'w', userId: 'u' },
      surface: 'assistant',
      text,
      requestKey: 'k',
      ...extra,
    });
  return { ask, data, provider, budget, agents };
}

describe('OrionAssistantService', () => {
  it('a recognized question never reaches the model', async () => {
    const deps = build();
    const result = await deps.ask('meus prazos');
    expect(result).toMatchObject({
      handled: true,
      layer: 'rules',
      fromData: true,
      text: 'dados',
    });
    expect(deps.budget.reserve).not.toHaveBeenCalled();
    expect(deps.provider.classify).not.toHaveBeenCalled();
  });

  it('with the provider disabled, an unknown question gets examples', async () => {
    const deps = build({ available: false });
    const result = await deps.ask('xyz blá');
    expect(result.text).toBe(
      'Ana, não entendi a pergunta. Você pode perguntar, por exemplo: "meus prazos".',
    );
    expect(deps.budget.reserve).not.toHaveBeenCalled();
  });

  it('the model only names the subject; permission is still the server’s', async () => {
    const deps = build({ permission: 'denied' });
    const classified = await deps.ask('e aquilo que te falei?');
    expect(classified).toMatchObject({
      intent: 'invoices',
      layer: 'classifier',
      fromData: false,
    });
    expect(classified.text).toContain('seu acesso não permite ver faturas');
    expect(deps.data.read).not.toHaveBeenCalled();
    expect(deps.provider.classify).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'e aquilo que te falei?' }),
    );
    expect(deps.budget.succeed).toHaveBeenCalled();
  });

  it('at the daily limit, says to come back tomorrow without calling the model', async () => {
    const deps = build();
    deps.budget.reserve.mockRejectedValue(
      new OrionLimitError('orion_daily_limit'),
    );
    const result = await deps.ask('xyz blá');
    expect(result).toMatchObject({
      text: DAILY_LIMIT_TEXT,
      limit: 'daily_limit',
      handled: true,
    });
    expect(deps.provider.classify).not.toHaveBeenCalled();
  });

  it('a question already being classified answers 409', async () => {
    const deps = build();
    deps.budget.reserve.mockRejectedValue(
      new OrionLimitError('orion_turn_in_progress'),
    );
    await expect(deps.ask('xyz blá')).rejects.toBeInstanceOf(ConflictException);
  });

  it('a provider failure is settled and the person still gets an answer', async () => {
    const deps = build();
    deps.provider.classify.mockRejectedValue(
      new OrionProviderError('orion_provider_timeout', 2),
    );
    const result = await deps.ask('xyz blá');
    expect(result.text).toContain('não entendi');
    expect(deps.budget.fail).toHaveBeenCalledWith(
      { id: 'turn-1' },
      expect.objectContaining({
        errorCode: 'orion_provider_timeout',
        attempts: 2,
      }),
    );
  });

  it('the room without an agent keeps its free turn for the rest', async () => {
    for (const text of ['pausa o agente', 'por que caiu?']) {
      const deps = build();
      await expect(
        deps.ask(text, { surface: 'operations_room' }),
      ).resolves.toMatchObject({ handled: false, text: '' });
    }
  });

  it('an agent answers only its own area, from its own channels', async () => {
    const deps = build();
    const out = await deps.ask('minhas faturas', {
      surface: 'operations_room',
      agentId: AGENT,
    });
    expect(out).toMatchObject({
      handled: true,
      text: NOT_MY_AREA_TEXT,
      responder: { type: 'agent', agentId: AGENT, name: 'Bia' },
    });
    expect(deps.data.read).not.toHaveBeenCalled();

    await deps.ask('conversas de hoje', {
      surface: 'operations_room',
      agentId: AGENT,
    });
    expect(deps.data.read).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: expect.objectContaining({ channelIds: [CHANNEL] }) as unknown,
      }),
    );
  });

  it('an agent outside the caller’s list is not found', async () => {
    const deps = build();
    await expect(
      deps.ask('conversas', {
        surface: 'operations_room',
        agentId: CHANNEL,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(deps.data.read).not.toHaveBeenCalled();
  });

  it('the channel speaks only of tasks and approvals, in summary', async () => {
    const deps = build();
    for (const text of ['minhas faturas', 'oi', 'cria uma tarefa']) {
      await expect(
        deps.ask(text, { surface: 'client_chat' }),
      ).resolves.toMatchObject({ text: PRIVATE_ONLY_TEXT, fromData: false });
    }
    expect(deps.data.read).not.toHaveBeenCalled();
    await deps.ask('meus prazos', { surface: 'client_chat' });
    expect(deps.data.read).toHaveBeenCalledWith(
      expect.objectContaining({ intent: 'tasks', summaryOnly: true }),
    );
  });
});

describe('daily ceilings', () => {
  const limits = {
    monthlyBudgetUsd: 5,
    userHourlyLimit: 30,
    userDailyLimit: 3,
    companyDailyLimit: 10,
    reserveUsd: 0.08,
  };
  const spent = { monthSpendUsd: 0, userTurnsLastHour: 0 };

  it('stops the person or the company at the ceiling of the day', () => {
    for (const day of [
      { userTurnsToday: 3, companyTurnsToday: 3 },
      { userTurnsToday: 0, companyTurnsToday: 10 },
    ])
      expect(() => assertOrionLimits({ ...spent, ...day }, limits)).toThrow(
        'orion_daily_limit',
      );
    expect(() =>
      assertOrionLimits(
        { ...spent, userTurnsToday: 2, companyTurnsToday: 9 },
        limits,
      ),
    ).not.toThrow();
  });
});

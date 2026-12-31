import type { DataSource } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { AGENT_SCOPE_HANDOFF_REPLY } from '../../leadflow-agents/catalog/agent-scope.catalog';
import type { LeadFlowAgentService } from '../../leadflow-agents/services/leadflow-agent.service';
import {
  AgentDecisionPromptBuilder,
  AgentDecisionV1Service,
  type BusinessModeActionPlanner,
} from '../runtime/agent-decision-v1.service';
import { ConversationPlaybookStateService } from '../runtime/conversation-playbook-state.service';
import type { InboxProviderService } from '../runtime/inbox-provider.service';
import { InboxAgentSimulationService } from './inbox-agent-simulation.service';

const CHANNEL_TEXT =
  'Para novas compras, fale com o comercial pelo WhatsApp (11) 90000-0000.';

function decision(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    reply: 'O plano X custa R$ 99. Posso fechar para você agora?',
    follow_text: 'Voltei para fechar o plano.',
    follow_text_next_day: 'Ainda quer o plano?',
    stage_key: null,
    stage_name: null,
    tags: [],
    handoff: false,
    handoff_reason: null,
    agent_summary: 'Quer o preço do plano X.',
    service: null,
    urgency: 'normal',
    close_reason: null,
    confidence: 0.9,
    evidence_refs: ['message:sim-1'],
    extracted_facts: [],
    recommended_cta: null,
    proposed_phase: null,
    stage_transition: null,
    flow: null,
    intent: 'sales_interest',
    proposed_actions: [],
    ...overrides,
  };
}

const answer = (decisionValue: unknown) => ({
  decision: decisionValue,
  provider: 'p',
  model: 'm',
  usage: {},
  latencyMs: 1,
});

type Turn = {
  decision: {
    reply: string | null;
    handoff: boolean;
    handoff_reason: string | null;
    follow_text: string | null;
  } | null;
  scope: {
    intent: string | null;
    outcome: string;
    mode?: string;
    modelReply?: string | null;
    redirected: string[];
  };
  attempts: Array<{ outcome: string; reason?: string }>;
  prompt?: { systemPolicy: string };
};

describe('InboxAgentSimulationService scope by role', () => {
  const ctx = {
    tenantId: 'tenant-1',
    workspaceId: 'workspace-1',
    userId: 'user-1',
  } as RequestContext;
  const settings = {
    id: 'settings-1',
    businessModeKey: 'agency_services',
    businessModeTemplateId: null,
    companyContextPublished: { identity: { publicName: 'Agência Demo' } },
    companyContextPublishedVersion: 1,
    companyContextPublishedHash: 'h',
    clientPromptConfig: {},
    businessModeOverrides: {},
    agentConfig: {},
  };

  function build(
    type: string,
    decide: jest.Mock,
    scope: Record<string, unknown> | null = {
      redirects: {
        sales_interest: { mode: 'inform_channel', text: CHANNEL_TEXT },
      },
    },
  ) {
    const agent = {
      id: 'agent-1',
      name: 'Lia',
      type,
      status: 'draft',
      businessModeKey: 'agency_services',
      behaviorConfig: {},
      metadata: {},
    };
    const contract = {
      agentIdentity: { name: 'Lia', type },
      behavior: {
        attendance: {
          version: 2,
          instructions: 'Atenda a Agência Demo.',
          ...(scope ? { scope } : {}),
        },
      },
      safetyRules: [],
    };
    return new InboxAgentSimulationService(
      {
        getRepository: jest.fn(() => ({
          find: jest.fn().mockResolvedValue([]),
        })),
      } as unknown as DataSource,
      {
        getSimulationSubject: jest
          .fn()
          .mockResolvedValue({ agent, settings, contract }),
      } as unknown as LeadFlowAgentService,
      { decide } as unknown as InboxProviderService,
      new AgentDecisionPromptBuilder(),
      new AgentDecisionV1Service(),
      {
        plan: jest.fn().mockResolvedValue([]),
      } as unknown as BusinessModeActionPlanner,
      new ConversationPlaybookStateService(),
    );
  }

  const simulate = async (
    service: InboxAgentSimulationService,
    text: string,
    extra: Record<string, unknown> = {},
  ) =>
    (await service.simulate(ctx, 'agent-1', {
      messages: [{ from: 'lead', text }],
      // D11: a named contact, so a transfer is not held for the name.
      leadName: 'Maria Souza',
      ...extra,
    })) as unknown as Turn;

  it('support does not sell: the registered channel text replaces the pitch', async () => {
    const decide = jest.fn().mockResolvedValue(answer(decision()));
    const turn = await simulate(
      build('support', decide),
      'Quanto custa o plano X?',
    );
    expect(decide).toHaveBeenCalledTimes(1);
    expect(turn.decision).toMatchObject({
      reply: CHANNEL_TEXT,
      handoff: false,
      follow_text: null,
    });
    expect(turn.scope).toMatchObject({
      intent: 'sales_interest',
      outcome: 'redirect',
      mode: 'inform_channel',
      modelReply: 'O plano X custa R$ 99. Posso fechar para você agora?',
      redirected: ['sales_interest'],
    });
  });

  it('does not count a transfer held for the name as already redirected', async () => {
    const decide = jest.fn().mockResolvedValue(
      answer(
        decision({
          handoff: true,
          handoff_reason: 'route:sales',
          reply: 'Uma pessoa do time continua por aqui.',
        }),
      ),
    );
    const turn = await simulate(
      build('support', decide, null),
      'Quanto custa o plano X?',
      { leadName: undefined },
    );
    expect(turn.decision).toMatchObject({ handoff: false });
    expect(turn.scope.redirected).toEqual([]);
  });

  it('sales does not provide support: it routes to the team with a reason', async () => {
    const decide = jest.fn().mockResolvedValue(
      answer(
        decision({
          intent: 'support_request',
          reply: 'Sinto muito! Vou chamar uma pessoa do time.',
          handoff: true,
          handoff_reason: 'pedido errado',
        }),
      ),
    );
    const turn = await simulate(
      build('sales', decide, null),
      'Meu pedido veio errado',
    );
    expect(turn.decision).toMatchObject({
      handoff: true,
      handoff_reason: 'route:support',
    });
    expect(turn.scope).toMatchObject({
      outcome: 'redirect',
      mode: 'handoff_team',
    });
  });

  it('repairs a team redirect that kept talking, naming the reason', async () => {
    const decide = jest
      .fn()
      .mockResolvedValueOnce(
        answer(
          decision({ intent: 'support_request', reply: 'Vou trocar já.' }),
        ),
      )
      .mockResolvedValueOnce(
        answer(
          decision({
            intent: 'support_request',
            reply: 'Uma pessoa do time continua por aqui.',
            handoff: true,
            handoff_reason: 'route:support',
          }),
        ),
      );
    const turn = await simulate(
      build('sales', decide, null),
      'Meu pedido veio errado',
    );
    expect(turn.attempts).toEqual([
      { attempt: 0, outcome: 'rejected', reason: 'decision_scope_violation' },
      { attempt: 1, outcome: 'valid' },
    ]);
    const repair = (decide.mock.calls as unknown[][])[1][0] as {
      systemPolicy: string;
    };
    expect(repair.systemPolicy).toContain(
      'REPAIR_ERROR: decision_scope_violation',
    );
    expect(repair.systemPolicy).toContain('route:support');
    expect(turn.decision?.handoff_reason).toBe('route:support');
  });

  it('hands the contact who insists on the same subject to a person', async () => {
    const decide = jest
      .fn()
      .mockResolvedValueOnce(answer(decision()))
      .mockResolvedValueOnce(
        answer(
          decision({
            reply: 'Vou chamar uma pessoa do time para te ajudar.',
            handoff: true,
            handoff_reason: 'insiste',
          }),
        ),
      );
    const turn = await simulate(
      build('support', decide),
      'Mas eu quero comprar o plano X',
      { scopeRedirected: ['sales_interest'] },
    );
    expect(turn.attempts[0]).toMatchObject({
      outcome: 'rejected',
      reason: 'decision_scope_violation',
    });
    expect(turn.decision).toMatchObject({
      handoff: true,
      handoff_reason: 'scope_insisting',
    });
    expect(turn.scope.outcome).toBe('insisting');
  });

  it('forces a neutral handoff, not a failed batch, when the repair fails too', async () => {
    const decide = jest.fn().mockResolvedValue(answer(decision()));
    const turn = await simulate(
      build('support', decide),
      'Mas eu quero comprar o plano X',
      { scopeRedirected: ['sales_interest'] },
    );
    expect(decide).toHaveBeenCalledTimes(2);
    expect(turn.attempts.map((item) => item.outcome)).toEqual([
      'rejected',
      'rejected',
      'forced_handoff',
    ]);
    expect(turn.decision).toMatchObject({
      reply: AGENT_SCOPE_HANDOFF_REPLY,
      handoff: true,
      handoff_reason: 'scope_violation',
    });
    expect(turn.scope.outcome).toBe('forced_handoff');
  });

  it('falls back to a person when the channel text was never registered', async () => {
    const decide = jest.fn().mockResolvedValue(
      answer(
        decision({
          reply: 'Uma pessoa do time continua por aqui.',
          handoff: true,
          handoff_reason: 'x',
        }),
      ),
    );
    const turn = await simulate(
      build('support', decide, null),
      'Quanto custa o plano X?',
    );
    expect(turn.scope).toMatchObject({
      outcome: 'redirect',
      mode: 'handoff_team',
    });
    expect(turn.decision?.handoff_reason).toBe('route:sales');
  });

  it('leaves a subject of the role, an ambiguous message and an unclassified one alone', async () => {
    for (const intent of ['support_request', 'information', 'other', null]) {
      const decide = jest
        .fn()
        .mockResolvedValue(
          answer(decision({ intent, reply: 'Posso ajudar com isso.' })),
        );
      const turn = await simulate(
        build('support', decide),
        'Oi, preciso de ajuda',
      );
      expect(turn.scope.outcome).toBe('in_scope');
      expect(turn.decision?.reply).toBe('Posso ajudar com isso.');
    }
  });

  it('puts the scope in the trusted role layer, never the operator’s text', async () => {
    const service = build('support', jest.fn());
    const turn = (await service.simulate(ctx, 'agent-1', {
      messages: [{ from: 'lead', text: 'Oi' }],
      promptOnly: true,
    })) as unknown as { prompt: { systemPolicy: string } };
    const policy = turn.prompt.systemPolicy;
    expect(policy).toContain('platform-system-policy-v36');
    expect(policy).toContain('Preencha sempre intent');
    expect(policy).toContain('Escopo: você atende support_request');
    expect(policy).toContain('- sales_interest (');
    expect(policy).toContain('scope_insisting');
    expect(policy).not.toContain(CHANNEL_TEXT);
  });

  it('D11: asks for the name before transferring, and transfers on the next message', async () => {
    const decide = jest
      .fn()
      .mockResolvedValue(
        answer(decision({ handoff: true, handoff_reason: 'human_requested' })),
      );
    const held = await simulate(build('sales', decide), 'Quero uma pessoa', {
      leadName: undefined,
    });
    expect(held.decision).toMatchObject({ handoff: false });
    expect(held.decision?.reply).toContain('como você se chama');

    decide.mockResolvedValue(answer(decision({ handoff: false })));
    const released = (await build('sales', decide).simulate(ctx, 'agent-1', {
      messages: [
        { from: 'lead', text: 'Quero uma pessoa' },
        { from: 'agent', text: held.decision?.reply as string },
        { from: 'lead', text: 'Prefiro não dizer' },
      ],
    })) as unknown as Turn;
    expect(released.decision).toMatchObject({
      handoff: true,
      handoff_reason: 'contact_data_requested',
    });
  });

  it('D11: a risk or emergency is transferred at once', async () => {
    const decide = jest.fn().mockResolvedValue(
      answer(
        decision({
          handoff: true,
          handoff_reason: 'emergency',
          urgency: 'urgent',
        }),
      ),
    );
    const turn = await simulate(build('sales', decide), 'Cheiro de gás!', {
      leadName: undefined,
    });
    expect(turn.decision).toMatchObject({
      handoff: true,
      handoff_reason: 'emergency',
    });
  });
});

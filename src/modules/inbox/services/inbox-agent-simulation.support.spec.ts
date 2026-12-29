import type { DataSource } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import type { LeadFlowAgentService } from '../../leadflow-agents/services/leadflow-agent.service';
import {
  AgentDecisionPromptBuilder,
  AgentDecisionV1Service,
  type BusinessModeActionPlanner,
} from '../runtime/agent-decision-v1.service';
import { supportHandoffText } from '../runtime/agent-support';
import { ConversationPlaybookStateService } from '../runtime/conversation-playbook-state.service';
import type { InboxProviderService } from '../runtime/inbox-provider.service';
import { InboxAgentSimulationService } from './inbox-agent-simulation.service';

function decision(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    reply: 'Abra Configurações, toque em Conta e reinicie. Isso resolveu?',
    follow_text: null,
    follow_text_next_day: null,
    stage_key: null,
    stage_name: null,
    tags: [],
    handoff: false,
    handoff_reason: null,
    agent_summary: 'Não consegue acessar o relatório.',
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
    intent: 'support_request',
    disposition: 'continue',
    support: { turn: 'solution', sensitive_topic: null },
    proposed_actions: [],
    ...overrides,
  };
}

const answer = (value: unknown) => ({
  decision: value,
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
  support?: {
    turn: string | null;
    outcome: string;
    cause?: string;
    handoffReason?: string;
    modelReply?: string | null;
    state: { solutionAttempts: number; noBasisStreak: number };
  };
  prompt?: { systemPolicy: string };
};

describe('InboxAgentSimulationService support (AG9)', () => {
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
    support: Record<string, unknown> | null = null,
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
          ...(support ? { support } : {}),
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
    messages: Array<{ from: 'lead' | 'agent'; text: string }>,
    extra: Record<string, unknown> = {},
  ) =>
    (await service.simulate(ctx, 'agent-1', {
      messages,
      // D11: a named contact, so a transfer is not held for the name.
      leadName: 'Maria Souza',
      ...extra,
    })) as unknown as Turn;

  const lead = (text: string) => ({ from: 'lead' as const, text });

  it('counts a solution attempt and hands the third one to a person', async () => {
    const decide = jest.fn().mockResolvedValue(answer(decision()));
    const service = build('support', decide);
    const first = await simulate(service, [
      lead('Não consigo acessar o relatório'),
    ]);
    expect(first.support).toMatchObject({
      turn: 'solution',
      outcome: 'none',
      state: { solutionAttempts: 1, noBasisStreak: 0 },
    });
    expect(first.decision?.handoff).toBe(false);

    const second = await simulate(
      service,
      [lead('Não consigo acessar o relatório')],
      { supportState: first.support!.state },
    );
    expect(second.support?.state.solutionAttempts).toBe(2);
    expect(second.decision?.handoff).toBe(false);

    const third = await simulate(
      service,
      [lead('Continua sem abrir, o erro mudou.')],
      { supportState: second.support!.state },
    );
    expect(third.support).toMatchObject({
      outcome: 'handoff',
      cause: 'unresolved',
      handoffReason: 'support:unresolved',
      // The attempt that never happened is not counted.
      state: { solutionAttempts: 2 },
    });
    expect(third.decision).toMatchObject({
      handoff: true,
      handoff_reason: 'support:unresolved',
      reply: supportHandoffText('pt-BR'),
    });
    expect(third.support?.modelReply).toMatch(/Isso resolveu/);
  });

  it('hands off a sensitive subject only for a company that turned it on', async () => {
    const refund = decision({
      support: { turn: 'none', sensitive_topic: 'refund' },
      reply: 'Claro, o reembolso sai em 3 dias.',
    });
    const off = await simulate(
      build('support', jest.fn().mockResolvedValue(answer(refund))),
      [lead('Quero meu dinheiro de volta')],
    );
    expect(off.decision?.handoff).toBe(false);
    const on = await simulate(
      build('support', jest.fn().mockResolvedValue(answer(refund)), {
        sensitiveTopics: ['refund', 'legal'],
      }),
      [lead('Quero meu dinheiro de volta')],
    );
    expect(on.support).toMatchObject({
      outcome: 'handoff',
      cause: 'sensitive',
      handoffReason: 'support:sensitive:refund',
    });
    expect(on.decision?.reply).not.toMatch(/reembolso/i);
  });

  it('offers a person when the reply ceiling is reached', async () => {
    const messages = Array.from({ length: 12 }, (_, index) => [
      lead(`Pergunta diferente número ${index} sobre outro assunto`),
      { from: 'agent' as const, text: `Resposta ${index}` },
    ]).flat();
    const turn = await simulate(
      build('support', jest.fn().mockResolvedValue(answer(decision()))),
      [...messages, lead('E agora, como eu continuo?')],
    );
    expect(turn.support).toMatchObject({
      outcome: 'handoff',
      cause: 'reply_limit',
    });
    expect(turn.decision?.handoff).toBe(true);
  });

  it('treats the contact’s confirmation as a resolution, not a transfer', async () => {
    const turn = await simulate(
      build(
        'support',
        jest.fn().mockResolvedValue(
          answer(
            decision({
              disposition: 'done_success',
              support: { turn: 'none', sensitive_topic: null },
              reply: 'Que bom! Qualquer coisa, é só chamar.',
            }),
          ),
        ),
      ),
      [
        lead('Não abre o relatório'),
        { from: 'agent', text: 'Reinicie o app. Isso resolveu?' },
        lead('Resolveu sim, obrigado!'),
      ],
      { supportState: { solutionAttempts: 2, noBasisStreak: 0 } },
    );
    expect(turn.support).toMatchObject({
      outcome: 'resolved',
      state: { solutionAttempts: 0, noBasisStreak: 0 },
    });
    expect(turn.decision?.handoff).toBe(false);
  });

  it('asks only a Support agent for the signal and applies nothing to the others', async () => {
    const others = await simulate(
      build(
        'sales',
        jest
          .fn()
          .mockResolvedValue(
            answer(decision({ intent: 'sales_interest', support: null })),
          ),
        { sensitiveTopics: ['refund'] },
      ),
      [lead('Quero comprar o plano')],
    );
    expect(others.support).toBeUndefined();

    const policyOf = async (type: string) =>
      (
        (await build(type, jest.fn()).simulate(ctx, 'agent-1', {
          messages: [lead('Oi')],
          promptOnly: true,
          includePrompt: true,
        })) as unknown as Turn
      ).prompt!.systemPolicy;
    const support = await policyOf('support');
    expect(support).toContain('Preencha sempre support');
    expect(support).toContain('duas tentativas de solução');
    expect(await policyOf('sales')).not.toContain('Preencha sempre support');
    expect(await policyOf('reception')).not.toContain('turn="no_basis"');
  });
});

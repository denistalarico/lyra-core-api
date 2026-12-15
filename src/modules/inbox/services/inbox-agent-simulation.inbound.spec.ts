import type { DataSource } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import type { LeadFlowAgentService } from '../../leadflow-agents/services/leadflow-agent.service';
import {
  AgentDecisionPromptBuilder,
  AgentDecisionV1Service,
  type BusinessModeActionPlanner,
} from '../runtime/agent-decision-v1.service';
import { ConversationPlaybookStateService } from '../runtime/conversation-playbook-state.service';
import type { InboxProviderService } from '../runtime/inbox-provider.service';
import { InboxAgentSimulationService } from './inbox-agent-simulation.service';

function decision(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    reply: 'Entendi. Posso ajudar com mais alguma coisa?',
    follow_text: 'Voltei para saber se ainda quer.',
    follow_text_next_day: 'Ainda faz sentido?',
    stage_key: null,
    stage_name: null,
    tags: [],
    handoff: false,
    handoff_reason: null,
    agent_summary: 'Resumo.',
    service: null,
    urgency: 'normal',
    close_reason: null,
    confidence: 0.92,
    evidence_refs: ['message:sim-1'],
    extracted_facts: [],
    recommended_cta: null,
    proposed_phase: null,
    stage_transition: null,
    flow: null,
    intent: 'other',
    disposition: 'continue',
    inbound_kind: 'marketing',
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
  decision: { reply: string | null; follow_text: string | null } | null;
  inboundClassification: Record<string, unknown>;
  actionPlan: unknown[];
};

describe('InboxAgentSimulationService message filter (§8B.3)', () => {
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
  function build(type: string, decide: jest.Mock) {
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
      behavior: { attendance: { version: 1, instructions: 'Atenda.' } },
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
      ...extra,
    })) as unknown as Turn;

  const PITCH = 'Somos uma agência e queremos apresentar nossos serviços.';

  it('live: shows the flag and drops the reply', async () => {
    const decide = jest.fn().mockResolvedValue(answer(decision()));
    const turn = await simulate(
      build('qualifier', decide),
      [{ from: 'lead', text: PITCH }],
      { inboundMode: 'live' },
    );
    expect(turn.decision).toMatchObject({ reply: null, follow_text: null });
    expect(turn.inboundClassification).toMatchObject({
      value: 'marketing',
      mode: 'live',
      outcome: 'flag',
      applied: true,
      screeningOpen: false,
    });
  });

  it('shadow (the default): records the verdict and keeps the reply', async () => {
    const decide = jest.fn().mockResolvedValue(answer(decision()));
    const turn = await simulate(build('qualifier', decide), [
      { from: 'lead', text: PITCH },
    ]);
    expect(turn.decision?.reply).not.toBeNull();
    expect(turn.inboundClassification).toMatchObject({
      mode: 'shadow',
      outcome: 'flag',
      applied: false,
    });
  });

  it('never screens a conversation the agent already answered', async () => {
    const decide = jest
      .fn()
      .mockResolvedValue(
        answer(decision({ evidence_refs: ['message:sim-3'] })),
      );
    const turn = await simulate(
      build('qualifier', decide),
      [
        { from: 'lead', text: 'Oi' },
        { from: 'agent', text: 'Olá! Como posso ajudar?' },
        { from: 'lead', text: PITCH },
      ],
      { inboundMode: 'live' },
    );
    expect(turn.inboundClassification).toMatchObject({
      outcome: 'none',
      ignored: 'not_screening',
    });
    expect(turn.decision?.reply).not.toBeNull();
  });
});

import { BadRequestException } from '@nestjs/common';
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

function validDecision(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    reply: 'Olá! Como posso ajudar?',
    follow_text: null,
    follow_text_next_day: null,
    stage_key: null,
    stage_name: null,
    tags: [],
    handoff: false,
    handoff_reason: null,
    agent_summary: 'Lead pediu informações.',
    service: null,
    urgency: 'normal',
    close_reason: null,
    confidence: 0.8,
    evidence_refs: ['message:sim-1'],
    extracted_facts: [],
    recommended_cta: null,
    proposed_phase: null,
    stage_transition: null,
    proposed_actions: [],
    ...overrides,
  };
}

describe('InboxAgentSimulationService', () => {
  const ctx = {
    tenantId: 'tenant-1',
    workspaceId: 'workspace-1',
    userId: 'user-1',
  } as RequestContext;
  const agent = {
    id: 'agent-1',
    name: 'Lia',
    type: 'support',
    status: 'draft',
    businessModeKey: 'restaurants_food',
    behaviorConfig: { tone: 'acolhedor' },
    metadata: {},
  };
  const settings = {
    id: 'settings-1',
    businessModeKey: 'restaurants_food',
    businessModeTemplateId: null,
    companyContextPublished: { identity: { publicName: 'Pizzaria Demo' } },
    companyContextPublishedVersion: 4,
    companyContextPublishedHash: 'hash-4',
    clientPromptConfig: {},
    businessModeOverrides: {},
    agentConfig: {},
  };
  const contract = {
    agentIdentity: { name: 'Lia', type: 'support' },
    behavior: { tone: 'acolhedor', formality: 'informal' },
    safetyRules: ['stay_within_business_scope'],
  };

  function build(decide: jest.Mock) {
    const find = jest.fn().mockResolvedValue([]);
    const dataSource = {
      getRepository: jest.fn(() => ({ find })),
    } as unknown as DataSource;
    const agents = {
      getSimulationSubject: jest
        .fn()
        .mockResolvedValue({ agent, settings, contract }),
    } as unknown as LeadFlowAgentService;
    const plan = jest.fn().mockResolvedValue([{ key: 'summary' }]);
    const service = new InboxAgentSimulationService(
      dataSource,
      agents,
      { decide } as unknown as InboxProviderService,
      new AgentDecisionPromptBuilder(),
      new AgentDecisionV1Service(),
      { plan } as unknown as BusinessModeActionPlanner,
      new ConversationPlaybookStateService(),
    );
    return { service, plan };
  }

  it('compiles the prompt without calling the model in promptOnly mode', async () => {
    const decide = jest.fn();
    const { service } = build(decide);
    const result = await service.simulate(ctx, 'agent-1', {
      messages: [{ from: 'lead', text: 'Vocês entregam no centro?' }],
      promptOnly: true,
    });
    expect(decide).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      simulation: true,
      sideEffects: 'none',
      agent: { id: 'agent-1', configuration: 'current' },
      businessMode: 'restaurants_food',
    });
    expect(result.prompt?.systemPolicy).toContain('Papel do agente: Suporte.');
    expect(result.prompt?.systemPolicy).toContain('Formalidade: informal');
    expect(result.prompt?.untrustedData).toContain('Pizzaria Demo');
    expect(result.prompt?.untrustedData).toContain('message:sim-1');
  });

  it('returns the validated decision and its action plan', async () => {
    const decide = jest.fn().mockResolvedValue({
      decision: validDecision(),
      provider: 'openai-compatible',
      model: 'model-x',
      usage: { inputTokens: 10, outputTokens: 5 },
      latencyMs: 12,
    });
    const { service, plan } = build(decide);
    const result = await service.simulate(ctx, 'agent-1', {
      messages: [{ from: 'lead', text: 'Oi' }],
    });
    expect(decide).toHaveBeenCalledTimes(1);
    const [firstCall] = decide.mock.calls as Array<
      [{ idempotencyKey: string }]
    >;
    expect(firstCall[0].idempotencyKey).toMatch(/^simulation:.+:decision$/);
    expect('decision' in result && result.decision?.reply).toBe(
      'Olá! Como posso ajudar?',
    );
    expect('attempts' in result && result.attempts).toEqual([
      { attempt: 0, outcome: 'valid' },
    ]);
    expect(plan).toHaveBeenCalledWith(
      expect.objectContaining({ opportunity: null, transitionCatalog: null }),
    );
  });

  it('repairs once and reports the rejected output when both attempts fail', async () => {
    const bad = validDecision({ reply: 'Um? Dois? Três?' });
    const decide = jest.fn().mockResolvedValue({
      decision: bad,
      provider: 'openai-compatible',
      model: 'model-x',
      usage: {},
      latencyMs: 1,
    });
    const { service, plan } = build(decide);
    const result = await service.simulate(ctx, 'agent-1', {
      messages: [{ from: 'lead', text: 'Oi' }],
    });
    expect(decide).toHaveBeenCalledTimes(2);
    const calls = decide.mock.calls as Array<[{ systemPolicy: string }]>;
    expect(calls[1][0].systemPolicy).toContain(
      'REPAIR_ERROR: decision_playbook_too_many_questions',
    );
    expect('attempts' in result && result.attempts).toEqual([
      {
        attempt: 0,
        outcome: 'rejected',
        reason: 'decision_playbook_too_many_questions',
      },
      {
        attempt: 1,
        outcome: 'rejected',
        reason: 'decision_playbook_too_many_questions',
      },
    ]);
    expect('decision' in result && result.decision).toBeNull();
    expect('rejectedDecision' in result && result.rejectedDecision).toBe(bad);
    expect(plan).not.toHaveBeenCalled();
  });

  it('refuses a conversation that does not end with the lead', async () => {
    const { service } = build(jest.fn());
    await expect(
      service.simulate(ctx, 'agent-1', {
        messages: [
          { from: 'lead', text: 'Oi' },
          { from: 'agent', text: 'Olá!' },
        ],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

import type { DataSource } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { ATTENDANCE_FLOW_MODELS } from '../../leadflow-agents/catalog/attendance-flow.catalog';
import type { LeadFlowAgentService } from '../../leadflow-agents/services/leadflow-agent.service';
import {
  AgentDecisionPromptBuilder,
  AgentDecisionV1Service,
  type BusinessModeActionPlanner,
} from '../runtime/agent-decision-v1.service';
import { ConversationPlaybookStateService } from '../runtime/conversation-playbook-state.service';
import type { InboxProviderService } from '../runtime/inbox-provider.service';
import { InboxAgentSimulationService } from './inbox-agent-simulation.service';

function callOf(mock: jest.Mock, index: number): unknown {
  return (mock.mock.calls as unknown[][])[index][0];
}

const flow = ATTENDANCE_FLOW_MODELS.find(
  (item) => item.key === 'restaurants_food.order_and_reservation',
)!.flow;

function decision(
  move: { node_id: string; transition: string; branch_id?: string | null },
  overrides: Record<string, unknown> = {},
) {
  return {
    schema_version: 1,
    reply: 'Certo!',
    follow_text: null,
    follow_text_next_day: null,
    stage_key: null,
    stage_name: null,
    tags: [],
    handoff: move.transition === 'handoff',
    handoff_reason: move.transition === 'handoff' ? 'pedido pronto' : null,
    agent_summary: 'Resumo.',
    service: null,
    urgency: 'normal',
    close_reason: null,
    confidence: 0.9,
    evidence_refs: ['message:sim-1'],
    extracted_facts: [],
    recommended_cta: null,
    proposed_phase: null,
    stage_transition: null,
    flow: { branch_id: null, ...move },
    proposed_actions: [],
    ...overrides,
  };
}

function fact(key: string, value: string) {
  return {
    field_key: key,
    proposed_target: null,
    value,
    evidence_refs: ['message:sim-1'],
    confidence: 0.9,
    requires_confirmation: false,
    update_intent: 'enrich',
  };
}

describe('InboxAgentSimulationService with an attendance flow', () => {
  const ctx = {
    tenantId: 'tenant-1',
    workspaceId: 'workspace-1',
    userId: 'user-1',
  } as RequestContext;
  const agent = {
    id: 'agent-1',
    name: 'Lia',
    type: 'sales',
    status: 'draft',
    businessModeKey: 'restaurants_food',
    behaviorConfig: {},
    metadata: {},
  };
  const settings = {
    id: 'settings-1',
    businessModeKey: 'restaurants_food',
    businessModeTemplateId: null,
    companyContextPublished: { identity: { publicName: 'Pizzaria Demo' } },
    companyContextPublishedVersion: 1,
    companyContextPublishedHash: 'h',
    clientPromptConfig: {},
    businessModeOverrides: {},
    agentConfig: {},
  };
  const contract = {
    agentIdentity: { name: 'Lia', type: 'sales' },
    behavior: {
      attendance: {
        version: 2,
        mode: 'flow',
        instructions: 'Entrega 40–50 min.',
        flow,
      },
    },
    safetyRules: [],
  };

  function build(decide: jest.Mock) {
    const service = new InboxAgentSimulationService(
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
    return service;
  }

  const answer = (decisionValue: unknown) => ({
    decision: decisionValue,
    provider: 'p',
    model: 'm',
    usage: {},
    latencyMs: 1,
  });

  type Turn = {
    flow?: {
      state: { nodeId: string; knownFields: string[]; branchId: string | null };
    };
    attempts?: Array<{ outcome: string; reason?: string }>;
  };

  it('leads the pizzeria conversation turn by turn, carrying the state', async () => {
    const decide = jest
      .fn()
      .mockResolvedValueOnce(
        answer(decision({ node_id: 'need', transition: 'advance' })),
      )
      .mockResolvedValueOnce(
        answer(
          decision(
            {
              node_id: 'order_custom',
              transition: 'branch',
              branch_id: 'order',
            },
            { extracted_facts: [fact('orderItems', 'calabresa grande')] },
          ),
        ),
      )
      .mockResolvedValueOnce(
        answer(decision({ node_id: 'order_custom', transition: 'stay' })),
      );
    const service = build(decide);

    const first = (await service.simulate(ctx, 'agent-1', {
      messages: [{ from: 'lead', text: 'Oi' }],
    })) as Turn;
    expect(first.flow?.state).toMatchObject({ nodeId: 'need' });

    const second = (await service.simulate(ctx, 'agent-1', {
      messages: [
        { from: 'lead', text: 'Oi' },
        { from: 'agent', text: 'Olá! O que você precisa?' },
        { from: 'lead', text: 'Uma pizza de calabresa grande' },
      ],
      flowState: first.flow!.state,
    })) as Turn;
    expect(second.flow?.state).toMatchObject({
      nodeId: 'order_custom',
      branchId: 'order',
    });
    expect(second.flow?.state.knownFields).toContain('orderItems');

    const third = (await service.simulate(ctx, 'agent-1', {
      messages: [{ from: 'lead', text: 'Sem borda' }],
      flowState: second.flow!.state,
    })) as Turn;
    expect(third.flow?.state).toMatchObject({ nodeId: 'order_custom' });
    expect(decide).toHaveBeenCalledTimes(3);
    // The model is shown the closed set of step ids for the turn.
    const input = callOf(decide, 0) as {
      flow: { nodeIds: string[]; branchIds: string[] };
      systemPolicy: string;
    };
    expect(input.flow.nodeIds).toContain('res_details');
    expect(input.flow.branchIds).toEqual(
      expect.arrayContaining(['order', 'reservation', 'question']),
    );
    expect(input.systemPolicy).toContain('Início do fluxo');
    expect(
      (callOf(decide, 1) as { systemPolicy: string }).systemPolicy,
    ).toContain('Etapa atual: [need]');
  });

  it('repairs an illegal jump once, naming the legal steps', async () => {
    const decide = jest
      .fn()
      .mockResolvedValueOnce(
        answer(decision({ node_id: 'order_summary', transition: 'advance' })),
      )
      .mockResolvedValueOnce(
        answer(decision({ node_id: 'need', transition: 'stay' })),
      );
    const result = (await build(decide).simulate(ctx, 'agent-1', {
      messages: [{ from: 'lead', text: 'Quero a pizza e reservar' }],
      flowState: { nodeId: 'need', turnsInNode: 1 },
    })) as Turn;
    expect(result.attempts).toEqual([
      {
        attempt: 0,
        outcome: 'rejected',
        reason: 'decision_flow_invalid_transition',
      },
      { attempt: 1, outcome: 'valid' },
    ]);
    const repair = (callOf(decide, 1) as { systemPolicy: string }).systemPolicy;
    expect(repair).toContain('REPAIR_ERROR: decision_flow_invalid_transition');
    expect(result.flow?.state).toMatchObject({ nodeId: 'need' });
  });

  it('returns no flow block for an agent that works from text', async () => {
    const decide = jest
      .fn()
      .mockResolvedValue(
        answer(decision({ node_id: 'x', transition: 'stay' }, { flow: null })),
      );
    const service = new InboxAgentSimulationService(
      {
        getRepository: jest.fn(() => ({
          find: jest.fn().mockResolvedValue([]),
        })),
      } as unknown as DataSource,
      {
        getSimulationSubject: jest.fn().mockResolvedValue({
          agent,
          settings,
          contract: { ...contract, behavior: {} },
        }),
      } as unknown as LeadFlowAgentService,
      { decide } as unknown as InboxProviderService,
      new AgentDecisionPromptBuilder(),
      new AgentDecisionV1Service(),
      {
        plan: jest.fn().mockResolvedValue([]),
      } as unknown as BusinessModeActionPlanner,
      new ConversationPlaybookStateService(),
    );
    const result = await service.simulate(ctx, 'agent-1', {
      messages: [{ from: 'lead', text: 'Oi' }],
    });
    expect(result).not.toHaveProperty('flow');
    expect((callOf(decide, 0) as { flow: unknown }).flow).toBeNull();
  });

  describe('with the customer history (F5B)', () => {
    const usual = {
      version: 1,
      entryNodeId: 'usual',
      nodes: [
        {
          id: 'usual',
          type: 'check_history',
          title: 'O de sempre',
          next: 'bye',
        },
        { id: 'bye', type: 'end', title: 'Encerrar' },
      ],
    };
    const simulate = async (history?: unknown) => {
      contract.behavior.attendance.flow = usual as typeof flow;
      const decide = jest
        .fn()
        .mockResolvedValue(
          answer(
            decision(
              { node_id: 'usual', transition: 'advance' },
              { reply: 'Oi! É o de sempre?' },
            ),
          ),
        );
      const result = await build(decide).simulate(ctx, 'agent-1', {
        messages: [{ from: 'lead', text: 'Quero pedir' }],
        ...(history ? { history: history as never } : {}),
      });
      return { result, input: callOf(decide, 0) } as unknown as {
        result: {
          decision: { reply: string };
          customerHistory?: { applied: boolean };
        };
        input: { systemPolicy: string; untrustedData: string };
      };
    };
    const orders = [
      { daysAgo: 20, fields: { orderItems: 'Calabresa', orderTotal: '80' } },
    ];

    afterEach(() => {
      contract.behavior.attendance.flow = flow;
    });

    it('gives the history step the past order, never its price', async () => {
      const { result, input } = await simulate(orders);
      expect(result.decision.reply).toBe('Oi! É o de sempre?');
      expect(result.customerHistory?.applied).toBe(true);
      expect(input.systemPolicy).toContain('customerHistory traz');
      expect(input.systemPolicy).toContain('(Consultar histórico)');
      expect(input.untrustedData).toContain('Calabresa');
      expect(input.untrustedData).not.toContain('"80"');
      // What the contact did before is data, never part of the system policy.
      expect(input.systemPolicy).not.toContain('Calabresa');
    });

    it('sends nothing without history or with it turned off', async () => {
      const none = await simulate();
      expect(none.input.systemPolicy).not.toContain('customerHistory traz');
      expect(none.input.untrustedData).not.toContain('customerHistory');

      Object.assign(settings, {
        metadata: { customerHistory: { enabled: false } },
      });
      const off = await simulate(orders);
      expect(off.result.customerHistory?.applied).toBe(false);
      expect(off.input.untrustedData).not.toContain('Calabresa');
      Object.assign(settings, { metadata: {} });
    });
  });
});

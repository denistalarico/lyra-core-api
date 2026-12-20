import { normalizeAgentAttendance } from '../../leadflow-agents/catalog/agent-attendance.catalog';
import { ATTENDANCE_FLOW_MODELS } from '../../leadflow-agents/catalog/attendance-flow.catalog';
import {
  compileAgentOperatorLayer,
  type AgentPromptProfile,
} from './agent-prompt-profile';
import {
  ConversationPlaybookDecisionError,
  ConversationPlaybookStateService,
} from './conversation-playbook-state.service';
import type { AgentDecisionV1 } from './inbox-runtime.contracts';
import { decisionRepairInstruction } from '../services/inbox-agent-runtime.service';

/** AG8 · the item of a field "do cadastro" is one of the registered offers. */

const flow = ATTENDANCE_FLOW_MODELS.find(
  (item) => item.key === 'events_tourism.hospedagem',
)!.flow;
const attendance = normalizeAgentAttendance(
  { mode: 'flow', flow },
  { businessMode: 'events_tourism' },
)!;
const profile: AgentPromptProfile = {
  name: 'Lia',
  type: 'concierge',
  behavior: {},
  safetyRules: [],
  attendance,
};
const service = new ConversationPlaybookStateService();
const OFFERS = ['Suíte Master', 'Quarto Standard'];

function decision(roomType: string | null): AgentDecisionV1 {
  return {
    schema_version: 1,
    reply: 'Certo!',
    follow_text: null,
    follow_text_next_day: null,
    stage_key: null,
    stage_name: null,
    tags: [],
    handoff: false,
    handoff_reason: null,
    agent_summary: 'Resumo.',
    service: null,
    urgency: 'normal',
    close_reason: null,
    confidence: 0.9,
    evidence_refs: ['message:1'],
    extracted_facts: [
      {
        field_key: 'accommodationType',
        value: roomType,
        evidence_refs: ['message:1'],
        confidence: 0.9,
        requires_confirmation: false,
      },
    ],
    recommended_cta: null,
    proposed_phase: null,
    stage_transition: null,
    flow: { node_id: 'stay_notes', transition: 'advance', branch_id: null },
    proposed_actions: [],
  } as unknown as AgentDecisionV1;
}

function assert(roomType: string | null, offers?: string[]) {
  return service.assertFlowDecision({
    flow,
    previous: {
      flow: {
        nodeId: 'stay_room',
        branchId: null,
        visited: [],
        turnsInNode: 1,
      },
      facts: {},
    } as never,
    decision: decision(roomType),
    offers,
  });
}

describe('item from the cadastro in the flow decision', () => {
  it('accepts a registered item', () => {
    expect(() => assert('Suíte Master', OFFERS)).not.toThrow();
  });

  it('rejects an item that is not registered, with the list to repair from', () => {
    try {
      assert('Chalé de luxo', OFFERS);
      throw new Error('expected a rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(ConversationPlaybookDecisionError);
      const rejected = error as ConversationPlaybookDecisionError;
      expect(rejected.code).toBe('decision_flow_offer_invalid');
      expect(rejected.details).toEqual({
        offerField: 'accommodationType',
        allowedOffers: OFFERS,
      });
    }
  });

  it('rejects any item when nothing is registered', () => {
    expect(() => assert('Suíte Master', [])).toThrow(
      'decision_flow_offer_invalid',
    );
  });

  it('lets the agent leave the field empty (and calls no check without a list)', () => {
    expect(() => assert(null, [])).not.toThrow();
    expect(() => assert('qualquer', undefined)).not.toThrow();
  });
});

describe('item from the cadastro in the prompt', () => {
  it('tells the model to pick from companyContext.offers or call a person', () => {
    const layer = compileAgentOperatorLayer(profile, {
      nodeId: 'stay_guests',
      branchId: null,
      visited: [],
      turnsInNode: 1,
    });
    expect(layer).toContain('exatamente um item de companyContext.offers');
    expect(layer).toContain('chame uma pessoa');
  });

  it('repairs with the list and never promises availability', () => {
    const text = decisionRepairInstruction(
      'decision_flow_offer_invalid',
      ['message:1'],
      { offerField: 'accommodationType', allowedOffers: OFFERS },
    );
    expect(text).toContain('ALLOWED_OFFERS');
    expect(text).toContain('Suíte Master');
    expect(text).toContain('Nunca prometa disponibilidade');
  });
});

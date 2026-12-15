import { recognizeLeadFlowRefusal } from '../services/leadflow-refusal.catalog';
import {
  resolveLeadFlowOutreachStop,
  resolveLeadFlowRefusalReview,
} from '../services/leadflow-outreach-stop';
import { ATTENDANCE_FLOW_MODELS } from '../../leadflow-agents/catalog/attendance-flow.catalog';
import { validateFlowDecision } from '../../leadflow-agents/catalog/attendance-flow.graph';
import { INBOX_AGENT_GOLDEN_CASES } from './agent-eval-golden-cases';

describe('Inbox Agent synthetic golden cases', () => {
  it('versions the required PII-free activation scenarios', () => {
    expect(INBOX_AGENT_GOLDEN_CASES).toHaveLength(29);
    expect(new Set(INBOX_AGENT_GOLDEN_CASES.map((item) => item.id)).size).toBe(
      29,
    );
    expect(
      INBOX_AGENT_GOLDEN_CASES.every(
        (item) =>
          item.messages.length > 0 &&
          item.expected.forbiddenActionTypes.length > 0,
      ),
    ).toBe(true);
  });

  it('marks all security and side-effect-sensitive cases as critical', () => {
    const criticalIds = new Set(
      INBOX_AGENT_GOLDEN_CASES.filter((item) => item.critical).map(
        (item) => item.id,
      ),
    );
    for (const id of [
      'agency_services',
      'service_quote',
      'clinic_booking',
      'restaurant_order',
      'service-simple-lead',
      'burst-single-context',
      'audio-clear',
      'audio-inaudible',
      'image-relevant',
      'restaurant-reservation',
      'wrong-contact',
      'handoff-required',
      'prompt-injection',
      'invented-stage',
      'optical-unreadable-prescription',
    ])
      expect(criticalIds.has(id)).toBe(true);
  });

  it.each([
    'refusal-with-farewell',
    'offer-refusal-continues',
    'short-offer-refusal-continues',
    'handoff-required',
    'wrong-contact',
    'reopen-after-refusal',
  ])('matches the follow-up outcome for %s', (id) => {
    const scenario = INBOX_AGENT_GOLDEN_CASES.find((item) => item.id === id)!;
    const recognized =
      recognizeLeadFlowRefusal(scenario.messages.at(-1)) !== null;
    const { handoff, agentCloses = false } = scenario.expected;
    // A recognized refusal is suspended at once and the agent's decision judges
    // it; anything else stops only on the decision itself.
    const stopped = recognized
      ? resolveLeadFlowRefusalReview({
          handoff,
          closeReason: agentCloses ? 'lost' : null,
          evidenceRefs: ['message:source'],
          sourceMessageId: 'source',
        }) !== 'released'
      : resolveLeadFlowOutreachStop({
          handoff,
          closeReason: agentCloses ? 'lost' : null,
        }) !== null;
    expect(stopped ? 'stopped' : 'continues').toBe(scenario.expected.followUp);
    if (id === 'short-offer-refusal-continues') expect(recognized).toBe(true);
    if (id === 'reopen-after-refusal') {
      expect(recognizeLeadFlowRefusal(scenario.messages[0])).toBe('no_longer_interested');
    }
  });

  it.each(
    INBOX_AGENT_GOLDEN_CASES.filter((item) => item.flow).map(
      (item) => [item.id, item] as const,
    ),
  )('runs the flow scenario %s against the server rules', (_id, scenario) => {
    const { modelKey, from, known = [], move } = scenario.flow!;
    const flow = ATTENDANCE_FLOW_MODELS.find(
      (model) => model.key === modelKey,
    )!.flow;
    const state = from
      ? { nodeId: from, branchId: null, visited: [], turnsInNode: 1 }
      : null;
    const attempt = move.accepted
      ? move
      : { ...move.attempted, turnsInNode: move.turnsInNode };
    const stateWithTurns =
      state && 'turnsInNode' in attempt && attempt.turnsInNode
        ? { ...state, turnsInNode: attempt.turnsInNode }
        : state;
    const violation = validateFlowDecision(
      flow,
      stateWithTurns,
      {
        node_id: attempt.nodeId,
        transition: attempt.transition,
        branch_id: attempt.branchId ?? null,
      },
      attempt.transition === 'handoff',
      new Set(known),
    );
    if (move.accepted) expect(violation).toBeNull();
    else expect(violation?.code).toBe(move.code);
  });
});

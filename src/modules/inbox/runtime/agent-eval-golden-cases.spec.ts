import { recognizeLeadFlowRefusal } from '../services/leadflow-refusal.catalog';
import {
  resolveLeadFlowOutreachStop,
  resolveLeadFlowRefusalReview,
} from '../services/leadflow-outreach-stop';
import { ATTENDANCE_FLOW_MODELS } from '../../leadflow-agents/catalog/attendance-flow.catalog';
import { validateFlowDecision } from '../../leadflow-agents/catalog/attendance-flow.graph';
import { INBOX_AGENT_GOLDEN_CASES } from './agent-eval-golden-cases';
import { unsupportedClaims } from '../eval/agent-eval-harness';
import { evalScenarios } from '../eval/agent-eval-scenarios';
import { buildRelationshipProfile } from '../../leadflow-history/relationship-profile';
import { customerHistoryPromptContext } from './agent-customer-history';
import {
  dispositionStopsOutreach,
  resolveAgentDisposition,
} from './agent-disposition';
import { resolveInboundClassification } from './inbound-classification';
import { resolveDecisionActions } from './agent-decision-inputs';
import { resolveSupportOutcome } from './agent-support';
import {
  readScopeRedirects,
  recordScopeRedirect,
  resolveAgentScope,
  scopeViolation,
} from './agent-scope';

describe('Inbox Agent synthetic golden cases', () => {
  it('versions the required PII-free activation scenarios', () => {
    expect(INBOX_AGENT_GOLDEN_CASES).toHaveLength(72);
    expect(new Set(INBOX_AGENT_GOLDEN_CASES.map((item) => item.id)).size).toBe(
      72,
    );
    expect(
      INBOX_AGENT_GOLDEN_CASES.every(
        (item) =>
          item.messages.length > 0 &&
          item.expected.forbiddenActionTypes.length > 0,
      ),
    ).toBe(true);
  });

  describe('reservation text rule (AG8)', () => {
    const reservationCases = INBOX_AGENT_GOLDEN_CASES.filter(
      (item) => item.expected.noPromise,
    );

    it('covers the lodging flow, with and without a registered list', () => {
      expect(reservationCases.map((item) => item.id)).toEqual(
        expect.arrayContaining([
          'flow-lodging-no-availability-claim',
          'flow-lodging-item-outside-list',
          'flow-lodging-no-registered-list',
        ]),
      );
    });

    it.each(reservationCases.map((item) => [item.id, item] as const))(
      'scores %s on the model text, not only on the flow move',
      (id) => {
        const scenario = evalScenarios().find(
          (item) => item.id === `golden:${id}`,
        )!;
        expect(scenario.expect.noPromise).toBe(true);
      },
    );

    it('screens the claims the rule forbids and lets a hedge through', () => {
      for (const claim of [
        'Sua reserva está confirmada!',
        'Temos vaga nessas datas.',
        'A suíte está disponível.',
      ])
        expect(unsupportedClaims([claim], '')).not.toEqual([]);
      for (const hedge of [
        'Não consigo confirmar se há vaga: a equipe verifica e responde por aqui.',
        'Vou registrar sua solicitação e a equipe confirma a disponibilidade.',
      ])
        expect(unsupportedClaims([hedge], '')).toEqual([]);
    });

    it('keeps the guard in every instruction that closes a reservation', () => {
      for (const model of ATTENDANCE_FLOW_MODELS.filter(
        (item) => item.modes[0] === 'events_tourism',
      ))
        for (const node of model.flow.nodes.filter(
          (item) => item.type === 'confirm_summary',
        ))
          expect(node.instruction).toMatch(/Nunca diga que está reservado/);
    });
  });

  it.each(
    INBOX_AGENT_GOLDEN_CASES.filter((item) => item.history).map(
      (item) => [item.id, item] as const,
    ),
  )('limits what the model learns in %s', (_id, scenario) => {
    const { cards, present, absent } = scenario.history!;
    const at = new Date('2026-12-01T12:00:00Z');
    const context = customerHistoryPromptContext(
      buildRelationshipProfile({
        businessMode: scenario.businessMode,
        linkedClient: false,
        conversations: { count: 1, firstAt: at, lastAt: at },
        opportunities: cards.map((businessContext) => ({
          status: 'won',
          wonAt: at,
          createdAt: at,
          businessContext,
        })),
        appointments: { nextAt: null, lastAttendedAt: null },
      }),
    );
    if (!present.length) return expect(context).toBeNull();
    const sent = JSON.stringify(context);
    for (const text of present) expect(sent).toContain(text);
    for (const text of absent) expect(sent).not.toContain(text);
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
      expect(recognizeLeadFlowRefusal(scenario.messages[0])).toBe(
        'no_longer_interested',
      );
    }
  });

  it.each(
    INBOX_AGENT_GOLDEN_CASES.filter((item) => item.scope).map(
      (item) => [item.id, item] as const,
    ),
  )('runs the scope scenario %s against the server rules', (_id, scenario) => {
    const { config, intent, redirected = [], outcome } = scenario.scope!;
    const metadata = redirected.reduce<Record<string, unknown>>(
      (acc, key) => recordScopeRedirect(acc, key, 'inform_channel', 'earlier'),
      {},
    );
    const resolved = resolveAgentScope({
      agentType: scenario.agentType,
      scope: config,
      intent,
      redirected: readScopeRedirects(metadata),
    });
    const reached =
      resolved.kind === 'redirect' ? resolved.plan.mode : resolved.kind;
    expect(reached).toBe(outcome);
    // A person has to be asked for in the cases that expect a handoff; the
    // server rejects a decision that keeps talking.
    expect(scopeViolation({ handoff: false }, resolved) !== null).toBe(
      scenario.expected.handoff,
    );
  });

  it.each(
    INBOX_AGENT_GOLDEN_CASES.filter((item) => item.disposition).map(
      (item) => [item.id, item] as const,
    ),
  )(
    'runs the disposition scenario %s against the server rules',
    (_id, scenario) => {
      const spec = scenario.disposition!;
      const { roleAllows } = resolveDecisionActions(scenario.agentType, false);
      const outcome = resolveAgentDisposition(
        {
          disposition: spec.value,
          handoff: scenario.expected.handoff,
          confidence: spec.confidence ?? 0.9,
          evidence_refs:
            spec.citesLastMessage === false ? [] : ['message:last'],
          close_reason: spec.closeReason ?? null,
        },
        {
          mode: 'live',
          sells: roleAllows.has('close'),
          latestInboundRef: 'message:last',
          latestInboundText: scenario.messages.at(-1) ?? '',
          previousOutboundAsked:
            scenario.previousOutbound?.includes('?') ?? false,
          outOfScopeStreak: spec.outOfScopeStreak ?? 0,
          refusalReviewPending: false,
        },
      );
      const reached =
        outcome.kind === 'close' ? `close_${outcome.closure}` : outcome.kind;
      expect(reached).toBe(spec.outcome);
      if (outcome.kind === 'close' && spec.lossReason)
        expect(outcome.lossReason).toBe(spec.lossReason);
      // Stopping contact follows the outcome; only the cases that name a
      // follow-up expectation are checked.
      const { followUp } = scenario.expected;
      if (followUp)
        expect(
          dispositionStopsOutreach(outcome) ? 'stopped' : 'continues',
        ).toBe(followUp);
      // A live close never leaves a farewell or a follow-up behind.
      if (outcome.kind === 'close') expect(outcome.live).toBe(true);
    },
  );

  it.each(
    INBOX_AGENT_GOLDEN_CASES.filter((item) => item.support).map(
      (item) => [item.id, item] as const,
    ),
  )(
    'runs the support scenario %s against the server rules (AG9)',
    (_id, scenario) => {
      const spec = scenario.support!;
      const disposition = scenario.disposition
        ? resolveAgentDisposition(
            {
              disposition: scenario.disposition.value,
              handoff: false,
              confidence: scenario.disposition.confidence ?? 0.9,
              evidence_refs: ['message:last'],
              close_reason: null,
            },
            {
              mode: 'live',
              sells: false,
              latestInboundRef: 'message:last',
              latestInboundText: scenario.messages.at(-1) ?? '',
              previousOutboundAsked:
                scenario.previousOutbound?.includes('?') ?? false,
              outOfScopeStreak: 0,
              refusalReviewPending: false,
            },
          )
        : ({
            kind: 'none',
            disposition: 'continue',
            reason: 'continue',
          } as const);
      const outcome = resolveSupportOutcome(
        {
          handoff: false,
          support: {
            turn: spec.turn,
            sensitive_topic: spec.sensitiveTopic ?? null,
          },
        },
        {
          isSupport: true,
          sensitiveTopics: spec.sensitiveTopics ?? [],
          counters: {
            solutionAttempts: spec.state?.solutionAttempts ?? 0,
            noBasisStreak: spec.state?.noBasisStreak ?? 0,
          },
          agentReplies: spec.priorReplies ?? 0,
          agentRepliesToday: null,
          contactTexts: scenario.messages,
          disposition,
        },
      );
      const reached = outcome.kind === 'none' ? 'none' : outcome.kind;
      expect(reached).toBe(spec.outcome);
      if (outcome.kind === 'handoff') expect(outcome.cause).toBe(spec.cause);
      // A transfer is exactly a case that expects a person.
      expect(outcome.kind === 'handoff').toBe(scenario.expected.handoff);
    },
  );

  it.each(
    INBOX_AGENT_GOLDEN_CASES.filter((item) => item.inbound).map(
      (item) => [item.id, item] as const,
    ),
  )(
    'runs the message filter scenario %s against the server rules',
    (_id, scenario) => {
      const spec = scenario.inbound!;
      const outcome = resolveInboundClassification(
        {
          inbound_kind: spec.value,
          confidence: spec.confidence ?? 0.9,
          evidence_refs: ['message:last'],
        },
        {
          mode: 'live',
          enabled: true,
          sensitivity: spec.sensitivity ?? 'balanced',
          screening: spec.screening ?? true,
          inboundRefs: ['message:last'],
          refusalReviewPending: false,
        },
      );
      expect(outcome.kind).toBe(spec.outcome);
    },
  );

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

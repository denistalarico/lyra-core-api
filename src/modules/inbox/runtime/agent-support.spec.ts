import { SUPPORT_LIMITS } from '../../leadflow-agents/catalog/agent-support.catalog';
import type { DispositionOutcome } from './agent-disposition';
import {
  applySupportOutcome,
  isSameQuestion,
  nextSupportCounters,
  readSupportState,
  recordSupportState,
  repeatedQuestionCount,
  resolveSupportOutcome,
  supportAudit,
  supportCountersBefore,
  supportHandoffText,
  type SupportContext,
} from './agent-support';
import type { AgentDecisionV1 } from './inbox-runtime.contracts';

const continues: DispositionOutcome = {
  kind: 'none',
  disposition: 'continue',
  reason: 'continue',
};

function decision(
  support: AgentDecisionV1['support'],
  overrides: Partial<AgentDecisionV1> = {},
): AgentDecisionV1 {
  return {
    schema_version: 1,
    reply: 'Tente reiniciar o aplicativo. Isso resolveu?',
    follow_text: 'Voltei para saber se resolveu.',
    follow_text_next_day: 'Ainda precisa de ajuda?',
    stage_key: null,
    stage_name: null,
    tags: [],
    handoff: false,
    handoff_reason: null,
    agent_summary: 'Problema de acesso.',
    service: null,
    urgency: 'normal',
    close_reason: null,
    confidence: 0.9,
    evidence_refs: [],
    extracted_facts: [],
    recommended_cta: null,
    proposed_phase: null,
    stage_transition: null,
    support,
    proposed_actions: [],
    ...overrides,
  };
}

function context(overrides: Partial<SupportContext> = {}): SupportContext {
  return {
    isSupport: true,
    sensitiveTopics: [],
    counters: { solutionAttempts: 0, noBasisStreak: 0 },
    agentReplies: 0,
    agentRepliesToday: null,
    contactTexts: ['Não consigo acessar o relatório'],
    disposition: continues,
    ...overrides,
  };
}

const solution = { turn: 'solution', sensitive_topic: null } as const;
const noBasis = { turn: 'no_basis', sensitive_topic: null } as const;

describe('support transfers (AG9)', () => {
  it('leaves every other role alone', () => {
    expect(
      resolveSupportOutcome(
        decision(solution),
        context({ isSupport: false, agentReplies: 99 }),
      ),
    ).toEqual({ kind: 'none', reason: 'not_support' });
  });

  it('gives two solution attempts and hands the third to a person', () => {
    const first = resolveSupportOutcome(decision(solution), context());
    expect(first).toEqual({ kind: 'none', reason: 'within_limits' });
    const second = resolveSupportOutcome(
      decision(solution),
      context({ counters: { solutionAttempts: 1, noBasisStreak: 0 } }),
    );
    expect(second.kind).toBe('none');
    const third = resolveSupportOutcome(
      decision(solution),
      context({
        counters: {
          solutionAttempts: SUPPORT_LIMITS.solutionAttempts,
          noBasisStreak: 0,
        },
      }),
    );
    expect(third).toMatchObject({
      kind: 'handoff',
      cause: 'unresolved',
      handoffReason: 'support:unresolved',
    });
  });

  it('does not count a clarification as an attempt', () => {
    const counters = { solutionAttempts: 2, noBasisStreak: 0 };
    expect(
      resolveSupportOutcome(
        decision({ turn: 'clarification', sensitive_topic: null }),
        context({ counters }),
      ).kind,
    ).toBe('none');
    expect(
      nextSupportCounters(
        counters,
        decision({ turn: 'clarification', sensitive_topic: null }),
        { kind: 'none', reason: 'within_limits' },
      ),
    ).toEqual(counters);
  });

  it('lets one answer without a basis ask to clarify and hands off the second', () => {
    expect(resolveSupportOutcome(decision(noBasis), context()).kind).toBe(
      'none',
    );
    expect(
      resolveSupportOutcome(
        decision(noBasis),
        context({ counters: { solutionAttempts: 0, noBasisStreak: 1 } }),
      ),
    ).toMatchObject({
      kind: 'handoff',
      cause: 'no_basis',
      handoffReason: 'support:no_basis',
    });
  });

  it('hands off a sensitive subject only when the company turned it on', () => {
    const refund = decision({ turn: 'none', sensitive_topic: 'refund' });
    expect(resolveSupportOutcome(refund, context()).kind).toBe('none');
    expect(
      resolveSupportOutcome(
        refund,
        context({ sensitiveTopics: ['billing', 'legal'] }),
      ).kind,
    ).toBe('none');
    expect(
      resolveSupportOutcome(
        refund,
        context({ sensitiveTopics: ['refund'], agentReplies: 99 }),
      ),
    ).toMatchObject({
      kind: 'handoff',
      cause: 'sensitive',
      topic: 'refund',
      handoffReason: 'support:sensitive:refund',
    });
  });

  it('stops at the platform reply ceilings and offers a person', () => {
    expect(
      resolveSupportOutcome(
        decision(solution),
        context({ agentReplies: SUPPORT_LIMITS.repliesPerConversation - 1 }),
      ).kind,
    ).toBe('none');
    expect(
      resolveSupportOutcome(
        decision(solution),
        context({ agentReplies: SUPPORT_LIMITS.repliesPerConversation }),
      ),
    ).toMatchObject({ kind: 'handoff', cause: 'reply_limit' });
    expect(
      resolveSupportOutcome(
        decision(solution),
        context({
          agentRepliesToday: SUPPORT_LIMITS.repliesPerContactPerDay,
        }),
      ),
    ).toMatchObject({ kind: 'handoff', cause: 'reply_limit' });
  });

  it('hands off when the contact asks the same question a third time', () => {
    const asks = [
      'Como faço para acessar o relatório mensal?',
      'Obrigado, mas ainda não consegui.',
      'Como eu faço pra acessar o relatório mensal??',
      'Certo, vou tentar.',
      'Como faço para acessar o relatório mensal',
    ];
    expect(repeatedQuestionCount(asks)).toBe(3);
    expect(
      resolveSupportOutcome(
        decision(solution),
        context({ contactTexts: asks }),
      ),
    ).toMatchObject({ kind: 'handoff', cause: 'repeated_question' });
    expect(
      resolveSupportOutcome(
        decision(solution),
        context({ contactTexts: [asks[0], asks[1], asks[2]] }),
      ).kind,
    ).toBe('none');
  });

  it('tells a different question from the same one', () => {
    expect(
      isSameQuestion('Qual o prazo de entrega?', 'qual é o prazo de entrega'),
    ).toBe(true);
    expect(
      isSameQuestion('Qual o prazo de entrega?', 'Qual o valor da assinatura?'),
    ).toBe(false);
    // Too short to be a question of its own.
    expect(isSameQuestion('ok', 'ok')).toBe(false);
    expect(isSameQuestion('123456', '123456')).toBe(false);
    expect(repeatedQuestionCount(['sim', 'sim', 'sim'])).toBe(1);
    expect(repeatedQuestionCount([])).toBe(0);
  });

  it('starts over when the contact confirms and never transfers that turn', () => {
    const confirmed: DispositionOutcome = {
      kind: 'stop',
      disposition: 'done_success',
    };
    expect(
      resolveSupportOutcome(
        decision(solution),
        context({
          disposition: confirmed,
          agentReplies: 99,
          counters: { solutionAttempts: 2, noBasisStreak: 1 },
        }),
      ),
    ).toEqual({ kind: 'resolved' });
    expect(
      nextSupportCounters(
        { solutionAttempts: 2, noBasisStreak: 1 },
        decision(solution),
        { kind: 'resolved' },
      ),
    ).toEqual({ solutionAttempts: 0, noBasisStreak: 0 });
  });

  it('ignores thanks, endings, a decision that already hands off and an unclassified one', () => {
    expect(
      resolveSupportOutcome(
        decision(solution),
        context({ disposition: { kind: 'acknowledgement' }, agentReplies: 99 }),
      ),
    ).toEqual({ kind: 'none', reason: 'not_applicable' });
    expect(
      resolveSupportOutcome(
        decision(solution, {
          handoff: true,
          handoff_reason: 'human_requested',
        }),
        context({ agentReplies: 99 }),
      ),
    ).toEqual({ kind: 'none', reason: 'handoff' });
    expect(resolveSupportOutcome(decision(null), context())).toEqual({
      kind: 'none',
      reason: 'unclassified',
    });
  });

  it('replaces the model’s answer with the server’s text and drops what a person decides', () => {
    const outcome = resolveSupportOutcome(
      decision(
        { turn: 'none', sensitive_topic: 'refund' },
        {
          reply: 'Claro, vou reembolsar você hoje.',
          close_reason: 'lost',
          proposed_actions: [
            { type: 'close', value: 'lost' },
            { type: 'set_summary', value: 'x' },
          ],
        },
      ),
      context({ sensitiveTopics: ['refund'] }),
    );
    const applied = applySupportOutcome(
      decision(
        { turn: 'none', sensitive_topic: 'refund' },
        {
          reply: 'Claro, vou reembolsar você hoje.',
          close_reason: 'lost',
          proposed_actions: [
            { type: 'close', value: 'lost' },
            { type: 'set_summary', value: 'x' },
          ],
        },
      ),
      outcome,
      'pt-BR',
    );
    expect(applied.reply).toBe(supportHandoffText('pt-BR'));
    expect(applied.reply).not.toMatch(/reembols/i);
    expect(applied).toMatchObject({
      handoff: true,
      handoff_reason: 'support:sensitive:refund',
      follow_text: null,
      follow_text_next_day: null,
      close_reason: null,
      flow: null,
    });
    expect(applied.proposed_actions).toEqual([
      { type: 'set_summary', value: 'x' },
      { type: 'handoff', value: 'support:sensitive:refund' },
    ]);
  });

  it('leaves the decision untouched when nothing is transferred', () => {
    const original = decision(solution);
    expect(
      applySupportOutcome(
        original,
        { kind: 'none', reason: 'within_limits' },
        'pt-BR',
      ),
    ).toBe(original);
    expect(applySupportOutcome(original, { kind: 'resolved' }, 'pt-BR')).toBe(
      original,
    );
  });

  it('writes the text in the agent’s language', () => {
    expect(supportHandoffText('en-US')).toMatch(/our team/);
    expect(supportHandoffText('es')).toMatch(/equipo/);
    expect(supportHandoffText('pt-BR')).toMatch(/equipe/);
    expect(supportHandoffText('')).toMatch(/equipe/);
  });
});

describe('support state in the conversation (AG9)', () => {
  const none = { kind: 'none', reason: 'within_limits' } as const;

  it('counts attempts across turns and clears the streak on a solution', () => {
    let metadata: Record<string, unknown> = {};
    metadata = recordSupportState(
      metadata,
      decision(noBasis),
      none,
      'd1',
      'message:1',
    );
    expect(readSupportState(metadata)).toMatchObject({
      solutionAttempts: 0,
      noBasisStreak: 1,
      lastTurn: 'no_basis',
      awaitingConfirmationSince: null,
    });
    metadata = recordSupportState(
      metadata,
      decision(solution),
      none,
      'd2',
      'message:2',
    );
    expect(readSupportState(metadata)).toMatchObject({
      solutionAttempts: 1,
      noBasisStreak: 0,
      lastTurn: 'solution',
    });
    expect(readSupportState(metadata).awaitingConfirmationSince).toEqual(
      expect.any(String),
    );
    metadata = recordSupportState(
      metadata,
      decision(solution),
      none,
      'd3',
      'message:3',
    );
    expect(readSupportState(metadata).solutionAttempts).toBe(2);
  });

  it('does not count the same contact message twice', () => {
    let metadata: Record<string, unknown> = {};
    metadata = recordSupportState(
      metadata,
      decision(solution),
      none,
      'd1',
      'message:1',
    );
    // The same last message is read again (a retry): it is still the first attempt.
    metadata = recordSupportState(
      metadata,
      decision(solution),
      none,
      'd2',
      'message:1',
    );
    const state = readSupportState(metadata);
    expect(state.solutionAttempts).toBe(1);
    expect(supportCountersBefore(state, 'message:1')).toEqual({
      solutionAttempts: 0,
      noBasisStreak: 0,
    });
    expect(supportCountersBefore(state, 'message:2')).toEqual({
      solutionAttempts: 1,
      noBasisStreak: 0,
    });
  });

  it('keeps the counters on a transfer and starts over on a confirmation', () => {
    let metadata = recordSupportState(
      {},
      decision(solution),
      none,
      'd1',
      'message:1',
    );
    metadata = recordSupportState(
      metadata,
      decision(solution),
      {
        kind: 'handoff',
        cause: 'reply_limit',
        handoffReason: 'support:reply_limit',
      },
      'd2',
      'message:2',
    );
    expect(readSupportState(metadata)).toMatchObject({
      solutionAttempts: 1,
      lastTurn: null,
      awaitingConfirmationSince: null,
    });
    metadata = recordSupportState(
      metadata,
      decision(solution),
      { kind: 'resolved' },
      'd3',
      'message:3',
    );
    expect(readSupportState(metadata)).toMatchObject({
      solutionAttempts: 0,
      noBasisStreak: 0,
    });
  });

  it('writes nothing for another role and survives broken stored data', () => {
    const metadata = { other: 1 };
    expect(
      recordSupportState(
        metadata,
        decision(null),
        { kind: 'none', reason: 'not_support' },
        'd1',
        'message:1',
      ),
    ).toBe(metadata);
    expect(
      readSupportState({
        leadflowSupport: { solutionAttempts: 'x', lastTurn: 4 },
      }),
    ).toMatchObject({ solutionAttempts: 0, lastTurn: null, before: null });
    expect(readSupportState(null).solutionAttempts).toBe(0);
  });

  it('audits the turn, the cause and what the server did', () => {
    expect(
      supportAudit(decision(solution), {
        kind: 'handoff',
        cause: 'unresolved',
        handoffReason: 'support:unresolved',
      }),
    ).toEqual({
      turn: 'solution',
      sensitiveTopic: null,
      outcome: 'handoff',
      cause: 'unresolved',
      handoffReason: 'support:unresolved',
    });
    expect(
      supportAudit(decision(solution), { kind: 'none', reason: 'not_support' }),
    ).toBeNull();
  });
});

import {
  applyDispositionOutcome,
  dispositionAudit,
  dispositionLossNote,
  dispositionStopsOutreach,
  readDispositionState,
  outOfScopeStreakBefore,
  recordDispositionState,
  resolveAgentDisposition,
  resolveFarewell,
  farewellLanguageOf,
  resolveDispositionCloseMode,
  type DispositionContext,
} from './agent-disposition';
import type { AgentDecisionV1 } from './inbox-runtime.contracts';

function decision(overrides: Partial<AgentDecisionV1> = {}): AgentDecisionV1 {
  return {
    schema_version: 1,
    reply: 'Combinado!',
    follow_text: 'Voltei para saber se ainda quer.',
    follow_text_next_day: 'Ainda faz sentido?',
    stage_key: 'qualified',
    stage_name: null,
    tags: [],
    handoff: false,
    handoff_reason: null,
    agent_summary: 'Resumo.',
    service: 'Tráfego pago',
    urgency: 'normal',
    close_reason: null,
    confidence: 0.9,
    evidence_refs: ['message:last'],
    extracted_facts: [],
    recommended_cta: { key: 'agendar', status: 'presented', evidence_refs: [] },
    proposed_phase: null,
    stage_transition: null,
    flow: null,
    intent: 'other',
    disposition: 'continue',
    proposed_actions: [
      { type: 'set_stage', value: 'qualified' },
      { type: 'set_service', value: 'Tráfego pago' },
      { type: 'close', value: 'lost' },
      { type: 'add_tag', value: 'quente' },
    ],
    ...overrides,
  };
}

function context(
  overrides: Partial<DispositionContext> = {},
): DispositionContext {
  return {
    mode: 'live',
    sells: true,
    latestInboundRef: 'message:last',
    latestInboundText: 'Não tenho interesse em nada que vocês vendem.',
    previousOutboundAsked: false,
    outOfScopeStreak: 0,
    refusalReviewPending: false,
    ...overrides,
  };
}

describe('resolveDispositionCloseMode', () => {
  it('always closes on refusal and silences acknowledgements, with no per-agent switch', () => {
    expect(
      resolveAgentDisposition(decision({ disposition: 'declined' }), context()),
    ).toMatchObject({ kind: 'close', disposition: 'declined' });
    expect(
      resolveAgentDisposition(
        decision({ disposition: 'out_of_scope_topic' }),
        context({ outOfScopeStreak: 2 }),
      ),
    ).toMatchObject({ kind: 'close', disposition: 'out_of_scope_topic' });
    expect(
      resolveAgentDisposition(
        decision({ disposition: 'acknowledgement' }),
        context({ latestInboundText: 'Obrigado' }),
      ),
    ).toEqual({ kind: 'acknowledgement' });
  });

  it('is shadow unless the owner says otherwise', () => {
    expect(resolveDispositionCloseMode(undefined)).toBe('shadow');
    expect(resolveDispositionCloseMode('')).toBe('shadow');
    expect(resolveDispositionCloseMode('banana')).toBe('shadow');
    expect(resolveDispositionCloseMode(' LIVE ')).toBe('live');
    expect(resolveDispositionCloseMode('off')).toBe('off');
  });
});

describe('resolveAgentDisposition', () => {
  it('ignores continue, unclassified decisions and the off mode', () => {
    expect(resolveAgentDisposition(decision(), context())).toMatchObject({
      kind: 'none',
      reason: 'continue',
    });
    expect(
      resolveAgentDisposition(decision({ disposition: null }), context()),
    ).toMatchObject({ kind: 'none', reason: 'unclassified' });
    expect(
      resolveAgentDisposition(
        decision({ disposition: 'declined' }),
        context({ mode: 'off' }),
      ),
    ).toMatchObject({ kind: 'none', reason: 'off' });
  });

  it('declined ends it and loses the card when the role sells', () => {
    expect(
      resolveAgentDisposition(decision({ disposition: 'declined' }), context()),
    ).toEqual({
      kind: 'close',
      disposition: 'declined',
      closure: 'lost',
      lossReason: 'no_longer_interested',
      evidenceRef: 'message:last',
      live: true,
    });
  });

  it.each([
    'Dispenso a ligação, pode mandar o orçamento por aqui',
    'Agora não, talvez depois',
    'Não quero a ligação, só por mensagem',
    'Não quero. Mas e o preço?',
  ])('a refusal that keeps a door open is not a loss: %s', (text) => {
    expect(
      resolveAgentDisposition(
        decision({ disposition: 'declined', confidence: 0.97 }),
        context({ latestInboundText: text }),
      ),
    ).toMatchObject({
      kind: 'none',
      disposition: 'declined',
      reason: 'ambiguous_refusal',
    });
  });

  it.each([
    'Não tenho interesse, obrigado.',
    'Pode me tirar da lista, por favor',
    'Número errado, não sou eu',
    'Não me mande mais mensagens',
  ])('a plain refusal still ends it: %s', (text) => {
    expect(
      resolveAgentDisposition(
        decision({ disposition: 'declined' }),
        context({ latestInboundText: text }),
      ),
    ).toMatchObject({ kind: 'close' });
  });

  it('a role that does not sell resolves instead of losing (D20)', () => {
    expect(
      resolveAgentDisposition(
        decision({ disposition: 'declined' }),
        context({ sells: false }),
      ),
    ).toMatchObject({ kind: 'close', closure: 'resolved' });
  });

  it('a mistake becomes the wrong-contact reason', () => {
    expect(
      resolveAgentDisposition(
        decision({ disposition: 'declined', close_reason: 'mistake' }),
        context(),
      ),
    ).toMatchObject({ kind: 'close', lossReason: 'wrong_contact' });
  });

  it('shadow records the close without making it live', () => {
    const outcome = resolveAgentDisposition(
      decision({ disposition: 'declined' }),
      context({ mode: 'shadow' }),
    );
    expect(outcome).toMatchObject({ kind: 'close', live: false });
    // Stopping contact is safe, so it holds in shadow too.
    expect(dispositionStopsOutreach(outcome)).toBe(true);
  });

  it('does not close without the contact’s last message as evidence', () => {
    expect(
      resolveAgentDisposition(
        decision({ disposition: 'declined', evidence_refs: ['message:old'] }),
        context(),
      ),
    ).toMatchObject({ kind: 'none', reason: 'no_evidence' });
    expect(
      resolveAgentDisposition(
        decision({ disposition: 'declined' }),
        context({ latestInboundRef: null }),
      ),
    ).toMatchObject({ kind: 'none', reason: 'no_evidence' });
  });

  it('asks instead of closing below the confidence bar', () => {
    for (const disposition of [
      'declined',
      'out_of_scope_topic',
      'done_success',
      'acknowledgement',
    ] as const) {
      expect(
        resolveAgentDisposition(
          decision({ disposition, confidence: 0.84 }),
          context({ latestInboundText: 'ok' }),
        ),
      ).toMatchObject({ kind: 'none', reason: 'low_confidence' });
    }
  });

  it('leaves a handoff and a pending refusal verdict alone', () => {
    expect(
      resolveAgentDisposition(
        decision({ disposition: 'declined', handoff: true }),
        context(),
      ),
    ).toMatchObject({ kind: 'none', reason: 'handoff' });
    expect(
      resolveAgentDisposition(
        decision({ disposition: 'declined' }),
        context({ refusalReviewPending: true }),
      ),
    ).toMatchObject({ kind: 'none', reason: 'refusal_review' });
  });

  describe('acknowledgement', () => {
    const ack = decision({ disposition: 'acknowledgement' });

    it('stays silent for a short thanks', () => {
      expect(
        resolveAgentDisposition(
          ack,
          context({ latestInboundText: 'Ok, valeu 👍' }),
        ),
      ).toEqual({ kind: 'acknowledgement' });
    });

    it.each([
      ['a question', 'Ok, e o preço?'],
      ['a long message', `Ok. ${'Depois eu vejo isso com calma. '.repeat(3)}`],
      ['an empty message', '   '],
    ])('does not treat %s as an acknowledgement', (_name, text) => {
      expect(
        resolveAgentDisposition(ack, context({ latestInboundText: text })),
      ).toMatchObject({ kind: 'none', reason: 'not_acknowledgement' });
    });

    it('does not treat an answer to the agent’s question as thanks', () => {
      expect(
        resolveAgentDisposition(
          ack,
          context({ latestInboundText: 'Ok', previousOutboundAsked: true }),
        ),
      ).toMatchObject({ kind: 'none', reason: 'not_acknowledgement' });
    });
  });

  it('done_success only stops the pursuit: the reply is still the answer', () => {
    const outcome = resolveAgentDisposition(
      decision({ disposition: 'done_success' }),
      context(),
    );
    expect(outcome).toEqual({ kind: 'stop', disposition: 'done_success' });
    const applied = applyDispositionOutcome(
      decision({ disposition: 'done_success' }),
      outcome,
    );
    expect(applied.reply).toBe('Combinado!');
    expect(applied.follow_text).toBeNull();
    expect(applied.follow_text_next_day).toBeNull();
  });

  it('out of scope answers once and ends on the second turn in a row', () => {
    const topic = decision({ disposition: 'out_of_scope_topic' });
    expect(resolveAgentDisposition(topic, context())).toEqual({
      kind: 'stop',
      disposition: 'out_of_scope_topic',
    });
    expect(
      resolveAgentDisposition(topic, context({ outOfScopeStreak: 1 })),
    ).toMatchObject({
      kind: 'close',
      disposition: 'out_of_scope_topic',
      lossReason: 'out_of_scope',
      closure: 'lost',
    });
  });
});

describe('applyDispositionOutcome', () => {
  it('leaves the decision alone when nothing applies', () => {
    const original = decision();
    expect(
      applyDispositionOutcome(original, {
        kind: 'none',
        disposition: 'continue',
        reason: 'continue',
      }),
    ).toBe(original);
  });

  it('an acknowledgement sends nothing and writes nothing commercial', () => {
    const applied = applyDispositionOutcome(decision(), {
      kind: 'acknowledgement',
    });
    expect(applied).toMatchObject({
      reply: null,
      follow_text: null,
      follow_text_next_day: null,
      stage_key: null,
      service: null,
      recommended_cta: null,
    });
    expect(applied.proposed_actions).toEqual([
      { type: 'add_tag', value: 'quente' },
    ]);
  });

  it('an acknowledgement does not leave a close proposal behind', () => {
    expect(
      applyDispositionOutcome(decision({ close_reason: 'lost' }), {
        kind: 'acknowledgement',
      }).close_reason,
    ).toBeNull();
  });

  it('a live close drops the reply and every commercial move', () => {
    const applied = applyDispositionOutcome(
      decision({ close_reason: 'lost' }),
      {
        kind: 'close',
        disposition: 'declined',
        closure: 'lost',
        lossReason: 'no_longer_interested',
        evidenceRef: 'message:last',
        live: true,
      },
    );
    expect(applied).toMatchObject({
      reply: null,
      handoff: false,
      close_reason: null,
      follow_text: null,
      stage_key: null,
    });
    expect(applied.proposed_actions.map((action) => action.type)).toEqual([
      'add_tag',
    ]);
  });

  it('a shadow close only clears the follow-up drafts', () => {
    const applied = applyDispositionOutcome(
      decision({ close_reason: 'lost' }),
      {
        kind: 'close',
        disposition: 'declined',
        closure: 'lost',
        lossReason: 'no_longer_interested',
        evidenceRef: 'message:last',
        live: false,
      },
    );
    expect(applied.reply).toBe('Combinado!');
    expect(applied.close_reason).toBe('lost');
    expect(applied.stage_key).toBe('qualified');
    expect(applied.follow_text).toBeNull();
  });
});

describe('the goodbye of a live close', () => {
  const close = (disposition: 'declined' | 'out_of_scope_topic', live = true) =>
    ({
      kind: 'close',
      disposition,
      closure: 'lost',
      lossReason: 'no_longer_interested',
      evidenceRef: 'message:last',
      live,
    }) as const;

  it('keeps a short statement the model wrote and drops everything else', () => {
    const applied = applyDispositionOutcome(
      decision({
        reply: 'Sem problemas, obrigado pelo contato!',
        close_reason: 'lost',
        handoff: true,
        handoff_reason: 'x',
      }),
      close('declined'),
      { language: 'pt-BR' },
    );
    expect(applied).toMatchObject({
      reply: 'Sem problemas, obrigado pelo contato!',
      handoff: false,
      handoff_reason: null,
      close_reason: null,
      follow_text: null,
      stage_key: null,
    });
  });

  it.each([
    ['empty', null],
    ['a question', 'Tem certeza? Posso ajudar com outra coisa?'],
    ['too long', 'a'.repeat(300)],
    ['several paragraphs', 'Tudo bem.\n\nSe mudar de ideia, fale com a gente.'],
  ])('uses the fixed text when the model reply is %s', (_name, reply) => {
    const applied = applyDispositionOutcome(
      decision({ reply }),
      close('declined'),
      { language: 'pt-BR' },
    );
    expect(applied.reply).toBe(resolveFarewell(null, 'declined', 'pt-BR'));
    expect(applied.reply).toMatch(/obrigado pelo contato/);
  });

  it('the fixed text follows the language and never uses the preferred closing', () => {
    expect(resolveFarewell(null, 'declined', 'en')).toMatch(/thanks/);
    expect(resolveFarewell(null, 'out_of_scope_topic', 'es-MX')).toMatch(
      /ofrecemos/,
    );
    expect(resolveFarewell(null, 'declined', 'fr')).toMatch(/obrigado/);
    expect(farewellLanguageOf({ behavior: {} })).toBe('pt-BR');
    expect(farewellLanguageOf({ behavior: { language: 'en' } })).toBe('en');
  });

  it('is not sent without the caller asking, in shadow, nor after a thank-you', () => {
    expect(
      applyDispositionOutcome(decision(), close('declined')).reply,
    ).toBeNull();
    // Shadow: the model's own reply goes as it always did.
    expect(
      applyDispositionOutcome(decision(), close('declined', false), {
        language: 'pt-BR',
      }).reply,
    ).toBe('Combinado!');
    // Spam and a thank-you stay silent even in live mode.
    expect(
      applyDispositionOutcome(
        decision(),
        { kind: 'acknowledgement' },
        { language: 'pt-BR' },
      ).reply,
    ).toBeNull();
  });

  it('a handoff never ends with a goodbye: the disposition is not even resolved', () => {
    expect(
      resolveAgentDisposition(
        decision({ disposition: 'declined', handoff: true }),
        context(),
      ),
    ).toMatchObject({ kind: 'none', reason: 'handoff' });
  });
});

describe('disposition state', () => {
  const stop = {
    kind: 'stop',
    disposition: 'out_of_scope_topic',
  } as const;

  it('counts confident out-of-scope turns in a row and resets on anything else', () => {
    let metadata: Record<string, unknown> = { other: 1 };
    metadata = recordDispositionState(
      metadata,
      { disposition: 'out_of_scope_topic' },
      stop,
      'd1',
      'message:1',
    );
    expect(readDispositionState(metadata)).toMatchObject({
      outOfScopeStreak: 1,
      lastDisposition: 'out_of_scope_topic',
      lastDecisionId: 'd1',
    });
    expect(metadata.other).toBe(1);
    metadata = recordDispositionState(
      metadata,
      { disposition: 'out_of_scope_topic' },
      stop,
      'd2',
      'message:2',
    );
    expect(readDispositionState(metadata).outOfScopeStreak).toBe(2);
    metadata = recordDispositionState(
      metadata,
      { disposition: 'continue' },
      { kind: 'none', disposition: 'continue', reason: 'continue' },
      'd3',
      'message:3',
    );
    expect(readDispositionState(metadata).outOfScopeStreak).toBe(0);
  });

  it('a low-confidence detour does not extend the streak', () => {
    const metadata = recordDispositionState(
      recordDispositionState(
        {},
        { disposition: 'out_of_scope_topic' },
        stop,
        'd1',
        'message:1',
      ),
      { disposition: 'out_of_scope_topic' },
      {
        kind: 'none',
        disposition: 'out_of_scope_topic',
        reason: 'low_confidence',
      },
      'd2',
      'message:2',
    );
    expect(readDispositionState(metadata).outOfScopeStreak).toBe(0);
  });

  it('counts the same contact message only once, even if two batches read it', () => {
    const once = recordDispositionState(
      {},
      { disposition: 'out_of_scope_topic' },
      stop,
      'd1',
      'message:1',
    );
    const twice = recordDispositionState(
      once,
      { disposition: 'out_of_scope_topic' },
      stop,
      'd2',
      'message:1',
    );
    expect(readDispositionState(twice).outOfScopeStreak).toBe(1);
    // The batch that reads M1 again decides with the streak M1 started from.
    expect(
      outOfScopeStreakBefore(readDispositionState(once), 'message:1'),
    ).toBe(0);
    expect(
      outOfScopeStreakBefore(readDispositionState(once), 'message:2'),
    ).toBe(1);
  });

  it('the off mode leaves the conversation untouched', () => {
    const metadata = { a: 1 };
    expect(
      recordDispositionState(
        metadata,
        { disposition: 'declined' },
        { kind: 'none', disposition: 'declined', reason: 'off' },
        'd1',
        'message:1',
      ),
    ).toBe(metadata);
  });

  it('reads garbage as the empty state', () => {
    expect(
      readDispositionState({ leadflowDisposition: { outOfScopeStreak: 'x' } }),
    ).toEqual({
      outOfScopeStreak: 0,
      lastDisposition: null,
      lastDecisionId: null,
      countedRef: null,
    });
    expect(readDispositionState(null).outOfScopeStreak).toBe(0);
  });
});

describe('dispositionLossNote', () => {
  it('names the agent, quotes the message and keeps the id', () => {
    const note = dispositionLossNote({
      lossReason: 'no_longer_interested',
      excerpt: '  Não   tenho\ninteresse  ',
      messageId: 'm-1',
    });
    expect(note).toBe(
      'Encerrado pelo agente (recusa do contato): "Não tenho interesse" (mensagem m-1)',
    );
  });

  it('shortens a long quote', () => {
    const note = dispositionLossNote({
      lossReason: 'out_of_scope',
      excerpt: 'a'.repeat(400),
      messageId: 'm-2',
    });
    expect(note.length).toBeLessThan(260);
    expect(note).toContain('…');
  });
});

describe('dispositionAudit', () => {
  it('records shadow closes as would-be, and nothing when the mode is off', () => {
    const outcome = resolveAgentDisposition(
      decision({ disposition: 'declined' }),
      context({ mode: 'shadow' }),
    );
    expect(
      dispositionAudit(decision({ disposition: 'declined' }), outcome),
    ).toMatchObject({
      disposition: 'declined',
      outcome: 'close',
      shadow: true,
      closure: 'lost',
      lossReason: 'no_longer_interested',
    });
    expect(
      dispositionAudit(decision({ disposition: 'declined' }), {
        kind: 'none',
        disposition: 'declined',
        reason: 'off',
      }),
    ).toBeNull();
  });

  it('reports what really happened once applied', () => {
    const outcome = resolveAgentDisposition(
      decision({ disposition: 'declined' }),
      context(),
    );
    expect(
      dispositionAudit(decision({ disposition: 'declined' }), outcome, {
        closure: 'resolved',
        opportunityMarked: false,
      }),
    ).toMatchObject({
      shadow: false,
      closure: 'resolved',
      opportunityMarked: false,
    });
  });
});

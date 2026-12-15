import {
  LEADFLOW_REFUSAL_CATALOG_VERSION,
  recognizeLeadFlowRefusal,
} from './leadflow-refusal.catalog';
import {
  clearLeadFlowOutreachStopped,
  hasLeadFlowOutreachStopped,
  recordLeadFlowOutreachStopped,
  resolveLeadFlowOutreachStop,
  resolveLeadFlowRefusalReview,
} from './leadflow-outreach-stop';

describe('leadflow refusal catalog', () => {
  it('is versioned', () => {
    expect(LEADFLOW_REFUSAL_CATALOG_VERSION).toBe(5);
  });

  it.each([
    ['Não tenho interesse', 'no_longer_interested'],
    ['não tenho interesse, obrigado!', 'no_longer_interested'],
    ['Não tenho interesse — valeu!', 'no_longer_interested'],
    ['Não, obrigado, não preciso.', 'no_longer_interested'],
    ['Bom dia. Não quero. Obrigado!', 'no_longer_interested'],
    ['Não quero', 'no_longer_interested'],
    ['nao quero mais, valeu', 'no_longer_interested'],
    ['Obrigada, não preciso', 'no_longer_interested'],
    ['Não estou interessada.', 'no_longer_interested'],
    ['Sem interesse 🙏', 'no_longer_interested'],
    ['Cliquei sem querer', 'wrong_contact'],
    ['Foi engano, obrigado', 'wrong_contact'],
    ['Foi um engano!', 'wrong_contact'],
    ['Número errado', 'wrong_contact'],
    ['Desculpe, enviei para o número errado.', 'wrong_contact'],
  ])('recognizes %j as %s', (text, kind) => {
    expect(recognizeLeadFlowRefusal(text)).toBe(kind);
  });

  it.each([
    'Não, obrigado',
    'Não quero?',
    'Não. Quero!',
    'Não, quero!',
    'Não — quero!',
    'Não - tenho interesse.',
    'Não, tenho interesse.',
    'Não\nquero!',
    'Não foi engano',
    'Não é número errado',
    'Não cliquei sem querer',
    'Número errado？',
    'Não quero 東京',
    'Oi, bom dia, não tenho interesse, obrigado, desculpe, valeu, boa noite',
    'Não quero esse sabor',
    'Não quero esse, quero o outro',
    'Quero cancelar a consulta',
    'Não preciso de entrada, mas preciso de parcelamento',
    'Não tenho interesse nesse plano, tem outro?',
    'Não quero agora, me chama amanhã',
    'Não tenho interesse no momento',
    'Foi sem querer que cliquei, mas quero saber o preço',
    'O número errado é o do meu marido, o meu é 11 99999-0000',
    'Não',
    'Obrigado',
    'Sim, quero',
    'Quero saber mais',
    '',
  ])('does not match %j', (text) => {
    expect(recognizeLeadFlowRefusal(text)).toBeNull();
  });

  it('ignores null and undefined', () => {
    expect(recognizeLeadFlowRefusal(null)).toBeNull();
    expect(recognizeLeadFlowRefusal(undefined)).toBeNull();
  });
});

describe('leadflow outreach stop marker', () => {
  it('records, reads and lifts the marker', () => {
    const metadata = recordLeadFlowOutreachStopped(
      { other: 1 },
      { at: '2026-12-14T00:00:00.000Z', source: 'handoff', decisionId: 'd-1' },
    );
    expect(hasLeadFlowOutreachStopped({ metadata } as never)).toBe(true);
    expect(metadata.other).toBe(1);
    const cleared = clearLeadFlowOutreachStopped(metadata);
    expect(hasLeadFlowOutreachStopped({ metadata: cleared } as never)).toBe(
      false,
    );
    expect(cleared.other).toBe(1);
  });

  it('is absent on an ordinary conversation', () => {
    expect(hasLeadFlowOutreachStopped({ metadata: {} } as never)).toBe(false);
    expect(hasLeadFlowOutreachStopped(null)).toBe(false);
  });

  it.each([
    [{ handoff: true, closeReason: null }, 'handoff'],
    [{ handoff: false, closeReason: 'lost' }, 'close_proposed'],
    [{ handoff: false, closeReason: null }, null],
  ] as const)('resolves the stop source %j -> %s', (input, expected) => {
    expect(resolveLeadFlowOutreachStop(input)).toBe(expected);
  });

  it.each([
    [{ handoff: false, closeReason: 'lost' }, 'confirmed'],
    [{ handoff: false, closeReason: 'mistake' }, 'confirmed'],
    [{ handoff: false, closeReason: null }, 'released'],
    [{ handoff: false, closeReason: 'whatever' }, 'suspended'],
    [{ handoff: true, closeReason: null }, 'suspended'],
    [{ handoff: true, closeReason: 'lost' }, 'suspended'],
    // A close about something else does not confirm the refusal.
    [{ handoff: false, closeReason: 'archived' }, 'suspended'],
  ] as const)('reviews a refusal %j -> %s', (input, expected) => {
    expect(
      resolveLeadFlowRefusalReview({
        ...input,
        evidenceRefs: ['message:source'],
        sourceMessageId: 'source',
      }),
    ).toBe(expected);
  });

  it.each([[[]], [['message:later']]])(
    'does not confirm a refusal whose message is not cited: %j',
    (evidenceRefs) => {
      expect(
        resolveLeadFlowRefusalReview({
          handoff: false,
          closeReason: 'lost',
          evidenceRefs,
          sourceMessageId: 'source',
        }),
      ).toBe('suspended');
    },
  );
});

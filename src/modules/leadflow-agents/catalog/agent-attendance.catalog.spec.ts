import {
  AgentAttendanceInvalidError,
  attendanceFieldKey,
  normalizeAgentAttendance,
  readAgentAttendance,
  registeredOffers,
  resolveHandoffWhen,
} from './agent-attendance.catalog';

describe('normalizeAgentAttendance', () => {
  it('trims, keys the script and drops unknown handoff situations', () => {
    expect(
      normalizeAgentAttendance({
        successDefinition: '  Pedido confirmado ',
        cta: '',
        essentialInfo: [
          { label: 'Endereço de entrega', onlyIf: ' for entrega ' },
          { label: 'Endereço de entrega' },
          { key: 'sabor', label: 'Sabor' },
          { label: '   ' },
        ],
        handoffWhen: ['complaint', 'complaint', 'invented'],
        responseLength: 'huge',
        extra: 'ignored',
      }),
    ).toEqual({
      version: 1,
      successDefinition: 'Pedido confirmado',
      essentialInfo: [
        {
          key: 'endereco_de_entrega',
          label: 'Endereço de entrega',
          onlyIf: 'for entrega',
        },
        { key: 'endereco_de_entrega_2', label: 'Endereço de entrega' },
        { key: 'sabor', label: 'Sabor' },
      ],
      handoffWhen: ['complaint'],
    });
  });

  it('keeps an explicitly empty handoff list and stores nothing for an empty object', () => {
    expect(normalizeAgentAttendance({ handoffWhen: [] })).toEqual({
      version: 1,
      handoffWhen: [],
    });
    expect(normalizeAgentAttendance({ instructions: '  ' })).toBeUndefined();
    expect(normalizeAgentAttendance(undefined)).toBeUndefined();
  });

  it('refuses text over the limits and malformed shapes', () => {
    expect(() =>
      normalizeAgentAttendance({ instructions: 'x'.repeat(1501) }),
    ).toThrow(AgentAttendanceInvalidError);
    expect(() =>
      normalizeAgentAttendance({
        essentialInfo: Array.from({ length: 11 }, (_, i) => ({
          label: `item ${i}`,
        })),
      }),
    ).toThrow(AgentAttendanceInvalidError);
    expect(() => normalizeAgentAttendance('texto')).toThrow(
      AgentAttendanceInvalidError,
    );
    expect(readAgentAttendance({ instructions: 'x'.repeat(1501) })).toBeNull();
  });

  describe('support transfers (AG9)', () => {
    it('keeps the known sensitive subjects in catalog order and marks the attendance as v2', () => {
      expect(
        normalizeAgentAttendance({
          support: { sensitiveTopics: ['legal', 'refund', 'legal'] },
        }),
      ).toEqual({
        version: 2,
        support: { sensitiveTopics: ['refund', 'legal'] },
      });
    });

    it('keeps an empty list (everything turned off) and drops an empty object', () => {
      expect(
        normalizeAgentAttendance({ support: { sensitiveTopics: [] } }),
      ).toEqual({ version: 2, support: { sensitiveTopics: [] } });
      expect(normalizeAgentAttendance({ support: {} })).toBeUndefined();
    });

    it('refuses an unknown subject and a wrong shape', () => {
      for (const support of [
        'refund',
        [],
        { sensitiveTopics: 'refund' },
        { sensitiveTopics: ['refund', 'payroll'] },
      ])
        expect(() => normalizeAgentAttendance({ support })).toThrow(
          AgentAttendanceInvalidError,
        );
    });

    it('reads a broken stored value as absent instead of throwing', () => {
      expect(
        readAgentAttendance({
          instructions: 'Atenda.',
          support: { sensitiveTopics: ['payroll'] },
        }),
      ).toEqual({ version: 1, instructions: 'Atenda.' });
    });
  });

  describe('scope ("Fora do meu assunto")', () => {
    it('keeps only known subjects, the two modes and a bounded channel text', () => {
      expect(
        normalizeAgentAttendance({
          scope: {
            redirects: {
              sales_interest: {
                mode: 'inform_channel',
                text: '  Fale com o comercial: (11) 90000-0000  ',
              },
              support_request: { mode: 'handoff_team', text: 'ignorado' },
              other: { mode: 'handoff_team' },
              invented: { mode: 'handoff_team' },
            },
            extra: true,
          },
        }),
      ).toEqual({
        version: 2,
        scope: {
          redirects: {
            sales_interest: {
              mode: 'inform_channel',
              text: 'Fale com o comercial: (11) 90000-0000',
            },
            support_request: { mode: 'handoff_team' },
          },
        },
      });
    });

    it('accepts an inform_channel without text so the screen can warn', () => {
      expect(
        normalizeAgentAttendance({
          scope: { redirects: { sales_interest: { mode: 'inform_channel' } } },
        })?.scope,
      ).toEqual({ redirects: { sales_interest: { mode: 'inform_channel' } } });
    });

    it('stores a custom agent’s subjects and drops an empty scope', () => {
      expect(
        normalizeAgentAttendance({
          scope: { handles: ['sales_interest', 'sales_interest', 'other'] },
        })?.scope,
      ).toEqual({ handles: ['sales_interest', 'other'] });
      expect(normalizeAgentAttendance({ scope: {} })).toBeUndefined();
      expect(normalizeAgentAttendance({ scope: null })).toBeUndefined();
    });

    it('refuses an unknown mode or subject, an empty list and a long text', () => {
      const invalid = (scope: unknown) =>
        expect(() => normalizeAgentAttendance({ scope })).toThrow(
          AgentAttendanceInvalidError,
        );
      invalid('texto');
      invalid({ handles: ['invented'] });
      invalid({ handles: ['other'] });
      invalid({ handles: [] });
      invalid({ redirects: { sales_interest: { mode: 'ignore' } } });
      invalid({ redirects: { sales_interest: 'inform_channel' } });
      invalid({
        redirects: {
          sales_interest: { mode: 'inform_channel', text: 'x'.repeat(301) },
        },
      });
    });

    it('keeps the flow when only the scope is broken in stored data', () => {
      expect(
        readAgentAttendance({ instructions: 'ok', scope: { handles: [] } }),
      ).toEqual({ version: 1, instructions: 'ok' });
    });
  });

  describe('resolveHandoffWhen', () => {
    it('always includes asking for a person, complaints and low confidence', () => {
      expect(resolveHandoffWhen('reception', null)).toEqual([
        'human_requested',
        'complaint',
        'low_confidence',
      ]);
      expect(
        resolveHandoffWhen('reception', {
          version: 1,
          handoffWhen: ['script_completed'],
        }),
      ).toEqual([
        'human_requested',
        'complaint',
        'low_confidence',
        'script_completed',
      ]);
    });

    it('follows the role: payment for sales only, never for order taking', () => {
      expect(resolveHandoffWhen('sales', null)).toContain(
        'payment_or_contract',
      );
      expect(resolveHandoffWhen('concierge', null)).not.toContain(
        'payment_or_contract',
      );
      expect(resolveHandoffWhen('concierge', null)).toContain(
        'script_completed',
      );
    });
  });

  it('ignores a stored closure and a disabled filter: both are always on', () => {
    expect(
      normalizeAgentAttendance({
        instructions: 'ok',
        closure: { closeOnRefusal: false },
        inboundFilter: { enabled: false },
      }),
    ).toEqual({ version: 1, instructions: 'ok' });
  });

  it('builds ASCII snake_case keys accepted as CRM targets', () => {
    expect(attendanceFieldKey('Forma de pagamento (troco?)')).toBe(
      'forma_de_pagamento_troco',
    );
    expect(attendanceFieldKey('!!!')).toBe('info');
  });
});

describe('registeredOffers', () => {
  it('reads names from structured offers and plain strings alike', () => {
    expect(
      registeredOffers({
        offers: [
          { name: ' Corte ', price: 'R$ 50' },
          'Barba',
          { title: 'Hidratação' },
          { name: '   ' },
          { description: 'sem nome' },
          42,
        ],
      }),
    ).toEqual(['Corte', 'Barba', 'Hidratação']);
  });

  it('is empty without a list of offers', () => {
    expect(registeredOffers(null)).toEqual([]);
    expect(registeredOffers({ offers: 'Corte' })).toEqual([]);
  });
});

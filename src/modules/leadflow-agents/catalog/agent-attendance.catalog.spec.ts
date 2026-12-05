import {
  AgentAttendanceInvalidError,
  attendanceFieldKey,
  normalizeAgentAttendance,
  readAgentAttendance,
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

  it('builds ASCII snake_case keys accepted as CRM targets', () => {
    expect(attendanceFieldKey('Forma de pagamento (troco?)')).toBe(
      'forma_de_pagamento_troco',
    );
    expect(attendanceFieldKey('!!!')).toBe('info');
  });
});

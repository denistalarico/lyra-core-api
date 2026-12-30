import type { AttendanceFlow } from '../../leadflow-agents/catalog/attendance-flow.catalog';
import { FlowKnownFields } from '../../leadflow-agents/catalog/attendance-flow.rule';
import { factualReplyIsSupported } from '../services/inbox-agent-runtime.service';
import type { AgentDecisionV1 } from './inbox-runtime.contracts';
import {
  applyHandoffMinimum,
  handoffContactData,
  handoffFlowFields,
  askedByText,
  personName,
  readHandoffMinimum,
  recordHandoffMinimum,
  resolveHandoffMinimum,
  textHasContact,
} from './agent-handoff-minimum';

const decision = (extra: Partial<AgentDecisionV1> = {}): AgentDecisionV1 =>
  ({
    reply: 'Vou passar para a equipe.',
    handoff: true,
    handoff_reason: 'agendamento',
    handoff_route_id: 'comercial',
    urgency: 'normal',
    close_reason: null,
    follow_text: 'oi',
    follow_text_next_day: 'oi de novo',
    flow: { node_id: 'passar', transition: 'handoff', branch_id: null },
    proposed_actions: [{ type: 'handoff', value: 'agendamento' }],
    extracted_facts: [],
    ...extra,
  }) as AgentDecisionV1;

const nothing = { name: false, contact: false };
const complete = { name: true, contact: true };

const resolve = (
  item: AgentDecisionV1,
  extra: Partial<Parameters<typeof resolveHandoffMinimum>[1]> = {},
) =>
  resolveHandoffMinimum(item, {
    data: nothing,
    pending: null,
    inboundRef: 'message:1',
    ownershipVersion: 3,
    ...extra,
  });

const pending = {
  reason: 'agendamento',
  routeId: 'comercial',
  inboundRef: 'message:1',
  ownershipVersion: 3,
};

describe('D11: the minimum before transferring', () => {
  it('knows a person from a channel placeholder', () => {
    expect(personName('LeadFlow — Maria')).toBe('Maria');
    for (const value of [
      'Lead do WhatsApp',
      'Lead do Instagram',
      'Contato do Messenger',
      'Nova conversa',
      '@maria.s',
      'maria@exemplo.com',
      '+55 11 98888-7777',
      '',
      null,
    ])
      expect(personName(value)).toBeNull();
  });

  it('finds a phone or an e-mail in what the contact wrote', () => {
    for (const text of [
      'meu número é (11) 98888-7777',
      '11988887777',
      '+55 11 98888 7777',
      'fixo (11) 3333-4444',
      'maria@exemplo.com',
    ])
      expect(textHasContact(text)).toBe(true);
    for (const text of [
      'quero 2 pizzas às 19h',
      'dia 29/12/2026',
      'CEP 01310-100',
      'CPF 123.456.789-09',
    ])
      expect(textHasContact(text)).toBe(false);
  });

  it('counts the WhatsApp number as a phone', () => {
    const data = (channelType: string) =>
      handoffContactData({
        channelType,
        names: ['Maria'],
        contacts: [],
        inboundTexts: ['oi'],
        facts: [],
      });
    expect(data('whatsapp')).toEqual(complete);
    expect(data('instagram')).toEqual({ name: true, contact: false });
  });

  it('accepts what the model registered and what was already stored', () => {
    expect(
      handoffContactData({
        channelType: 'webchat',
        names: ['Nova conversa'],
        contacts: [null],
        inboundTexts: [],
        facts: [
          { key: 'lead_name', value: 'João' },
          { key: 'email', value: 'joao@exemplo.com' },
        ],
      }),
    ).toEqual(complete);
    expect(
      handoffContactData({
        channelType: 'webchat',
        names: [],
        contacts: [],
        inboundTexts: [],
        facts: [],
        stored: complete,
      }),
    ).toEqual(complete);
  });

  it('holds a transfer without the minimum, whatever asked for it', () => {
    expect(resolve(decision())).toEqual({
      kind: 'hold',
      missing: ['name', 'contact'],
    });
    expect(
      resolve(decision(), { data: { name: true, contact: false } }),
    ).toEqual({ kind: 'hold', missing: ['contact'] });
    expect(resolve(decision(), { data: complete })).toEqual({ kind: 'none' });
    expect(resolve(decision({ handoff: false }))).toEqual({ kind: 'none' });
  });

  it('transfers at once on risk or emergency', () => {
    expect(resolve(decision({ urgency: 'urgent' }))).toEqual({ kind: 'none' });
  });

  it('transfers on the next message when nothing was answered', () => {
    const next = { pending, inboundRef: 'message:2' };
    // The contact refused, or asked about something else.
    expect(resolve(decision({ handoff: false }), next)).toEqual({
      kind: 'release',
      reason: 'agendamento',
      routeId: 'comercial',
    });
    expect(
      resolve(decision({ handoff: false }), { ...next, data: complete }),
    ).toMatchObject({ kind: 'release' });
    // The same message again (a retry) is not an answer.
    expect(resolve(decision({ handoff: false }), { pending })).toEqual({
      kind: 'none',
    });
    // A person took the conversation in between: the wait is over.
    expect(
      resolve(decision({ handoff: false }), { ...next, ownershipVersion: 5 }),
    ).toEqual({ kind: 'none' });
    // The contact gave the service up: nothing to transfer.
    expect(
      resolve(decision({ handoff: false, close_reason: 'lost' }), next),
    ).toEqual({ kind: 'none' });
    expect(
      resolve(decision({ handoff: false }), {
        ...next,
        disposition: { kind: 'stop', disposition: 'declined' },
      }),
    ).toEqual({ kind: 'none' });
  });

  it('asks for what is still missing while the contact keeps answering', () => {
    const next = {
      pending: { ...pending, missing: ['name', 'contact'] as const },
      inboundRef: 'message:2',
      data: { name: true, contact: false },
    } as Parameters<typeof resolve>[1];
    expect(resolve(decision({ handoff: false }), next)).toEqual({
      kind: 'hold',
      missing: ['contact'],
    });
    // A transfer asked again with nothing new goes through.
    expect(resolve(decision(), { ...next, data: nothing })).toMatchObject({
      kind: 'release',
    });
  });

  it('keeps a reception on its flow until the data is there', () => {
    const field = { key: 'need', label: 'Dúvida principal' };
    expect(resolve(decision(), { data: complete, required: [field] })).toEqual({
      kind: 'hold',
      missing: ['field:need'],
      field,
    });
    const asked = {
      pending: { ...pending, missing: ['name', 'contact'] as const },
      inboundRef: 'message:2',
      required: [],
    } as Parameters<typeof resolve>[1];
    // The model is still collecting: its reply stands, the wait goes on.
    expect(resolve(decision({ handoff: false }), asked)).toEqual({
      kind: 'waiting',
      missing: ['name', 'contact'],
    });
    // Asking for the transfer again with nothing new: the contact will not say.
    expect(resolve(decision(), asked)).toMatchObject({ kind: 'release' });
    expect(
      resolve(decision({ handoff: false }), { ...asked, data: complete }),
    ).toMatchObject({ kind: 'release' });
  });

  it('asks instead of transferring, and keeps the flow where it was', () => {
    const held = applyHandoffMinimum(
      decision(),
      { kind: 'hold', missing: ['contact'] },
      'pt-BR',
    );
    expect(held).toMatchObject({
      handoff: false,
      handoff_reason: null,
      handoff_route_id: null,
      flow: null,
      follow_text: null,
      proposed_actions: [],
    });
    expect(held.reply).toContain('telefone ou e-mail');
    expect(askedByText(held.reply as string)).toEqual(['contact']);
  });

  it('carries the reason and the route to the released transfer', () => {
    const released = applyHandoffMinimum(
      decision({
        handoff: false,
        handoff_reason: null,
        handoff_route_id: null,
        proposed_actions: [],
      }),
      { kind: 'release', reason: 'agendamento', routeId: 'comercial' },
      'pt-BR',
    );
    expect(released).toMatchObject({
      handoff: true,
      handoff_reason: 'agendamento',
      handoff_route_id: 'comercial',
      flow: null,
      proposed_actions: [{ type: 'handoff', value: 'agendamento' }],
    });
    // When the model transfers by itself, its words stand.
    expect(
      applyHandoffMinimum(
        decision(),
        { kind: 'release', reason: 'x', routeId: null },
        'pt',
      ),
    ).toMatchObject({
      reply: 'Vou passar para a equipe.',
      handoff_reason: 'agendamento',
    });
  });

  it('remembers the question and forgets it once transferred', () => {
    const held = recordHandoffMinimum(
      { other: 1 },
      {
        data: { name: true, contact: false },
        outcome: { kind: 'hold', missing: ['contact'] },
        original: { handoff_reason: 'agendamento', handoff_route_id: null },
        inboundRef: 'message:1',
        ownershipVersion: 3,
      },
    );
    expect(readHandoffMinimum(held)).toEqual({
      have: { name: true, contact: false },
      pending: { ...pending, routeId: null, missing: ['contact'] },
    });
    const released = recordHandoffMinimum(held, {
      data: nothing,
      outcome: { kind: 'release', reason: 'agendamento', routeId: null },
      original: { handoff_reason: null },
      inboundRef: 'message:2',
      ownershipVersion: 3,
    });
    expect(readHandoffMinimum(released)).toEqual({
      have: { name: true, contact: false },
      pending: null,
    });
  });

  it('writes questions the autonomy policy lets out', () => {
    for (const language of ['pt', 'en', 'es'])
      for (const missing of [
        ['name'],
        ['contact'],
        ['name', 'contact'],
      ] as const) {
        const { reply } = applyHandoffMinimum(
          decision(),
          { kind: 'hold', missing: [...missing] },
          language,
        );
        expect(factualReplyIsSupported(reply as string, '')).toBe(true);
      }
  });

  it('asks for a flow field by its label', () => {
    const field = { key: 'need', label: 'Dúvida principal' };
    const { reply } = applyHandoffMinimum(
      decision(),
      { kind: 'hold', missing: ['field:need'], field },
      'pt',
    );
    expect(reply).toContain('Dúvida principal');
    expect(askedByText(reply as string, [field])).toEqual(['field:need']);
    expect(factualReplyIsSupported(reply as string, '')).toBe(true);
  });
});

describe('D11: the flow fields a reception still owes', () => {
  const flow = {
    version: 1,
    entryNodeId: 'greet',
    nodes: [
      { id: 'greet', type: 'greeting', title: 'Abertura', next: 'details' },
      {
        id: 'details',
        type: 'collect_info',
        title: 'Entender',
        next: 'call',
        collects: [
          { key: 'lead_name', label: 'Nome' },
          { key: 'need', label: 'Dúvida principal' },
        ],
      },
      { id: 'call', type: 'handoff', title: 'Chamar' },
    ],
  } as unknown as AttendanceFlow;
  const owed = (facts: AgentDecisionV1['extracted_facts']) =>
    handoffFlowFields({
      flow,
      state: null,
      known: new FlowKnownFields(),
      facts,
    });

  it('looks ahead to the transfer and counts what this decision gives', () => {
    expect(owed([])).toEqual([{ key: 'need', label: 'Dúvida principal' }]);
    expect(
      owed([
        {
          field_key: 'need',
          value: 'preço e entrega',
          evidence_refs: ['message:1'],
          confidence: 0.9,
          requires_confirmation: false,
        },
      ] as AgentDecisionV1['extracted_facts']),
    ).toEqual([]);
  });
});

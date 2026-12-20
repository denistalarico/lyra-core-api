import { normalizeAgentAttendance } from './agent-attendance.catalog';
import {
  ATTENDANCE_FLOW_MODELS,
  attendanceStepCatalog,
  type AttendanceFlow,
} from './attendance-flow.catalog';
import { newAgentAttendanceFlow } from './attendance-flow.default';
import {
  flowOfferViolation,
  legalFlowMoves,
  normalizeOfferName,
  type KnownFlowFields,
} from './attendance-flow.graph';
import { FlowKnownFields } from './attendance-flow.rule';
import { verifyAttendanceFlow } from './attendance-flow.verify';
import { LeadFlowAgentType } from '../enums/leadflow-agent-type.enum';

/** AG8 · "Pedidos e reservas": models by Business Mode and items from the cadastro. */

const NEW_MODELS: Array<[string, string]> = [
  ['restaurants_food.pizzaria', 'restaurants_food'],
  ['restaurants_food.lanchonete', 'restaurants_food'],
  ['events_tourism.hospedagem', 'events_tourism'],
  ['events_tourism.passeios_eventos', 'events_tourism'],
];

const flowOf = (key: string): AttendanceFlow =>
  structuredClone(
    ATTENDANCE_FLOW_MODELS.find((item) => item.key === key)!.flow,
  );

function known(values: Record<string, string>): KnownFlowFields {
  const fields = new FlowKnownFields();
  for (const [key, value] of Object.entries(values))
    fields.setValue(key, value);
  return fields;
}

describe('AG8 flow models', () => {
  it.each(NEW_MODELS)(
    '%s is a valid, complete flow with no verification error',
    (key, mode) => {
      const flow = flowOf(key);
      const saved = normalizeAgentAttendance(
        { mode: 'flow', flow },
        { businessMode: mode, requireCompleteFlow: true },
      );
      expect(saved?.flow).toEqual(flow);
      const result = verifyAttendanceFlow(flow, mode);
      expect(result.errors).toEqual([]);
      expect(result.paths.every((path) => path.endsIn !== null)).toBe(true);
    },
  );

  it('keeps the existing restaurant models', () => {
    const keys = ATTENDANCE_FLOW_MODELS.map((model) => model.key);
    for (const key of [
      'restaurants_food.order_and_reservation',
      'restaurants_food.order_only',
      'restaurants_food.reservation_only',
    ])
      expect(keys).toContain(key);
  });

  it('offers each Business Mode only its own models', () => {
    const labels = (mode: string | null) =>
      attendanceStepCatalog(mode).models.map((model) => model.key);
    expect(labels('restaurants_food')).toEqual(
      expect.arrayContaining([
        'restaurants_food.pizzaria',
        'restaurants_food.lanchonete',
      ]),
    );
    expect(labels('restaurants_food')).not.toContain(
      'events_tourism.hospedagem',
    );
    expect(labels('events_tourism').sort()).toEqual([
      'events_tourism.hospedagem',
      'events_tourism.passeios_eventos',
    ]);
    expect(labels('clinics_esthetics')).toEqual([]);
  });

  it('refuses a model template outside its Business Mode', () => {
    const flow = flowOf('events_tourism.hospedagem');
    expect(() =>
      normalizeAgentAttendance(
        { mode: 'flow', flow },
        { businessMode: 'restaurants_food' },
      ),
    ).toThrow(/not offered for this Business Mode/);
  });
});

describe('AG8 pizzaria', () => {
  const flow = flowOf('restaurants_food.pizzaria');
  const at = (nodeId: string) => ({
    nodeId,
    branchId: null,
    visited: [],
    turnsInNode: 1,
  });

  it('asks the address and the payment only on delivery (server rules)', () => {
    const address = flow.nodes.find((node) => node.id === 'order_address')!;
    const payment = flow.nodes.find((node) => node.id === 'order_payment')!;
    for (const node of [address, payment])
      expect(node.rule).toEqual({
        field: 'fulfillmentType',
        operator: 'is',
        value: 'delivery',
      });
    // The change stays judged by the model: the payment method is free text.
    expect(
      payment.collects?.find((collect) => collect.key === 'changeFor')?.onlyIf,
    ).toBe('for dinheiro');
  });

  it('goes from the fulfillment straight to the summary on pickup', () => {
    const nodes = (values: Record<string, string>) =>
      legalFlowMoves(flow, at('order_fulfillment'), known(values)).map(
        (move) => move.nodeId,
      );
    // Pickup: the delivery steps can be passed over, so the summary is in reach.
    expect(nodes({ fulfillmentType: 'pickup' })).toContain('order_summary');
    // Delivery: the address applies, so nothing past it is in reach yet.
    const delivery = nodes({ fulfillmentType: 'delivery' });
    expect(delivery).toContain('order_address');
    expect(delivery).not.toContain('order_payment');
    expect(delivery).not.toContain('order_summary');
  });

  it('never states a total, a deadline or a fee it does not have', () => {
    const summary = flow.nodes.find((node) => node.id === 'order_summary')!;
    expect(summary.instruction).toMatch(/Não informe total/);
  });
});

describe('AG8 lanchonete', () => {
  it('branches into order or question before anything is collected', () => {
    const flow = flowOf('restaurants_food.lanchonete');
    const need = flow.nodes.find((node) => node.id === 'need')!;
    expect(need.branches?.map((branch) => branch.id)).toEqual([
      'order',
      'question',
    ]);
  });
});

describe('AG8 hospedagem and passeios', () => {
  it.each(['events_tourism.hospedagem', 'events_tourism.passeios_eventos'])(
    '%s takes the item from the cadastro and never promises a vacancy',
    (key) => {
      const flow = flowOf(key);
      const fromOffers = flow.nodes
        .flatMap((node) => node.collects ?? [])
        .filter((collect) => collect.source === 'offers');
      expect(fromOffers.map((collect) => collect.key)).toEqual([
        key === 'events_tourism.hospedagem'
          ? 'accommodationType'
          : 'experienceType',
      ]);
      const text = flow.nodes
        .filter(
          (node) =>
            node.type === 'collect_info' || node.type === 'confirm_summary',
        )
        .map((node) => node.instruction ?? '')
        .join(' ');
      // Nothing in the instructions affirms a booking or a vacancy.
      expect(text).not.toMatch(
        /\b(reservado|confirmado|garantid[oa])\b(?<!nunca [^.]*)/i,
      );
      const summary = flow.nodes.find(
        (node) => node.type === 'confirm_summary',
      )!;
      expect(summary.instruction).toMatch(/equipe confirma/);
      expect(summary.instruction).toMatch(/Nunca diga que está reservado/);
      expect(flow.nodes.at(-1)?.type).toBe('handoff');
    },
  );

  it('keeps `source` through a save and refuses an unknown one', () => {
    const flow = flowOf('events_tourism.hospedagem');
    const saved = normalizeAgentAttendance(
      { mode: 'flow', flow },
      { businessMode: 'events_tourism' },
    );
    expect(
      saved?.flow?.nodes
        .flatMap((node) => node.collects ?? [])
        .find((collect) => collect.key === 'accommodationType')?.source,
    ).toBe('offers');
    const broken = structuredClone(flow);
    broken.nodes.find((node) => node.id === 'stay_room')!.collects![0] = {
      key: 'accommodationType',
      label: 'Tipo de acomodação',
      source: 'catalog',
    } as never;
    expect(() =>
      normalizeAgentAttendance(
        { mode: 'flow', flow: broken },
        { businessMode: 'events_tourism' },
      ),
    ).toThrow(/unknown source/);
  });
});

describe('AG8 always in flow', () => {
  it('a new "Pedidos e reservas" agent is born on the model of its Business Mode', () => {
    const stay = newAgentAttendanceFlow(
      LeadFlowAgentType.Concierge,
      'events_tourism',
    );
    expect(stay.nodes.some((node) => node.id === 'stay_room')).toBe(true);
    const food = newAgentAttendanceFlow(
      LeadFlowAgentType.Concierge,
      'restaurants_food',
    );
    expect(food.nodes.some((node) => node.id === 'order_items')).toBe(true);
  });

  it('uses the general flow where the mode has no model', () => {
    const flow = newAgentAttendanceFlow(
      LeadFlowAgentType.Concierge,
      'clinics_esthetics',
    );
    expect(flow.nodes.map((node) => node.id)).toEqual([
      'greet',
      'offer',
      'details',
      'summary',
      'call',
    ]);
  });

  it('does not change what other roles get in events_tourism', () => {
    const flow = newAgentAttendanceFlow(
      LeadFlowAgentType.Support,
      'events_tourism',
    );
    expect(flow.nodes.some((node) => node.id === 'stay_room')).toBe(false);
  });
});

describe('flowOfferViolation', () => {
  const flow = flowOf('events_tourism.hospedagem');
  const offers = ['Suíte Master', 'Quarto Standard'];
  const fact = (field_key: string, value: unknown) => ({ field_key, value });

  it('accepts an item of the list, ignoring case, accents and spacing', () => {
    expect(
      flowOfferViolation(
        flow,
        [fact('accommodationType', ' suite   MASTER ')],
        offers,
      ),
    ).toBeNull();
    expect(normalizeOfferName('Suíte  Master')).toBe('suite master');
  });

  it('refuses an item the company did not register, and returns the list', () => {
    expect(
      flowOfferViolation(flow, [fact('accommodationType', 'Chalé')], offers),
    ).toEqual({ fieldKey: 'accommodationType', allowedOffers: offers });
  });

  it('accepts nothing when no item is registered', () => {
    expect(
      flowOfferViolation(flow, [fact('accommodationType', 'Suíte Master')], []),
    ).toEqual({ fieldKey: 'accommodationType', allowedOffers: [] });
  });

  it('lets a null value and other fields through', () => {
    expect(
      flowOfferViolation(
        flow,
        [fact('accommodationType', null), fact('partySize', '2')],
        [],
      ),
    ).toBeNull();
  });

  it('does nothing in a flow with no field from the cadastro', () => {
    expect(
      flowOfferViolation(
        flowOf('restaurants_food.pizzaria'),
        [fact('orderItems', 'qualquer coisa')],
        [],
      ),
    ).toBeNull();
  });
});

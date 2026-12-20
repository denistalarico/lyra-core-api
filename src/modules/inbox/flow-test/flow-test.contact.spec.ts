import { ATTENDANCE_FLOW_MODELS } from '../../leadflow-agents/catalog/attendance-flow.catalog';
import { attendanceFlowPaths } from '../../leadflow-agents/catalog/attendance-flow.verify';
import {
  catalogFieldsOf,
  contactMessageAt,
  pathAssumptions,
  requiredPathFields,
  sampleAnswer,
} from './flow-test.contact';

const MODE = 'restaurants_food';
const flow = ATTENDANCE_FLOW_MODELS.find(
  (item) => item.key === 'restaurants_food.order_and_reservation',
)!.flow;
const catalog = catalogFieldsOf(MODE);
const paths = attendanceFlowPaths(flow);
const orderPath = paths.find((path) => path.label === 'Pedido')!;
const node = (id: string) => flow.nodes.find((item) => item.id === id)!;

describe('flow test scripted contact', () => {
  it('answers by field type, and a select with the option the path needs', () => {
    expect(
      sampleAnswer({ key: 'x', label: 'Nome do cliente' }, undefined).text,
    ).toBe('Maria Souza');
    expect(
      sampleAnswer({ key: 'x', label: 'Endereço' }, undefined).text,
    ).toMatch(/Rua/);
    expect(
      sampleAnswer({ key: 'x', label: 'Forma de pagamento' }, undefined).text,
    ).toBe('Pix');
    expect(
      sampleAnswer({ key: 'qtd', label: 'Quantas' }, { type: 'number' }).value,
    ).toBe('2');
    // Date and time asked together are answered together; the items get an item.
    expect(
      sampleAnswer(
        { key: 'requestedSchedule', label: 'Data e horário desejados' },
        undefined,
      ).text,
    ).toBe('amanhã às 19h');
    expect(
      sampleAnswer({ key: 'orderItems', label: 'Itens do pedido' }, undefined)
        .text,
    ).toMatch(/pizza/);
    expect(
      sampleAnswer(
        { key: 'itemNotes', label: 'Observações dos itens' },
        undefined,
      ).text,
    ).toBe('Sem observações.');
    expect(sampleAnswer({ key: 'x', label: 'Estranho' }, undefined).text).toBe(
      'Exemplo de Estranho',
    );
    const select = {
      type: 'select' as const,
      options: [
        { value: 'delivery', label: 'Entrega' },
        { value: 'pickup', label: 'Retirada' },
      ],
    };
    expect(sampleAnswer({ key: 'f', label: 'F' }, select, 'pickup')).toEqual({
      text: 'Retirada',
      value: 'pickup',
    });
    expect(sampleAnswer({ key: 'f', label: 'F' }, select)).toEqual({
      text: 'Entrega',
      value: 'delivery',
    });
  });

  it('makes every conditional step on the path hold, and demands what they ask', () => {
    const assumed = pathAssumptions(flow, orderPath, catalog);
    expect(assumed).toEqual({ fulfillmentType: 'delivery' });
    const required = requiredPathFields(flow, orderPath, assumed);
    // The delivery address is asked only because the rule holds.
    expect(required).toContain('deliveryAddress');
    // With the opposite value the address is not demanded.
    expect(
      requiredPathFields(flow, orderPath, { fulfillmentType: 'pickup' }),
    ).not.toContain('deliveryAddress');
    // Without any value the rule is undecided: left to the model, not demanded.
    expect(requiredPathFields(flow, orderPath, {})).not.toContain(
      'deliveryAddress',
    );
  });

  it('picks the branch the path takes and says it plainly', () => {
    const options = {
      catalog,
      assumed: {},
      known: new Set<string>(),
      required: new Set<string>(),
    };
    expect(contactMessageAt(flow, orderPath, node('need'), options)).toBe(
      'Escolho a opção "Pedido": o contato quer fazer um pedido (entrega, retirada ou consumo no local).',
    );
    const reservation = paths.find((path) => path.label === 'Reserva')!;
    expect(
      contactMessageAt(flow, reservation, node('need'), options),
    ).toContain('"Reserva"');
  });

  it('answers a collect step with its required fields only, and not twice', () => {
    const assumed = pathAssumptions(flow, orderPath, catalog);
    const required = new Set(requiredPathFields(flow, orderPath, assumed));
    const options = { catalog, assumed, known: new Set<string>(), required };
    const message = contactMessageAt(
      flow,
      orderPath,
      node('order_fulfillment'),
      options,
    ) as string;
    expect(message).toMatch(/Entrega/);
    const known = new Set(required);
    expect(
      contactMessageAt(flow, orderPath, node('order_fulfillment'), {
        ...options,
        known,
      }),
    ).toBe('Pode seguir.');
  });

  it('says nothing at the end of the flow', () => {
    const options = {
      catalog,
      assumed: {},
      known: new Set<string>(),
      required: new Set<string>(),
    };
    expect(
      contactMessageAt(flow, orderPath, node('order_handoff'), options),
    ).toBeNull();
    expect(contactMessageAt(flow, orderPath, node('bye'), options)).toBeNull();
  });
});

describe('flow test contact in a flow with items from the cadastro', () => {
  const stayFlow = ATTENDANCE_FLOW_MODELS.find(
    (item) => item.key === 'events_tourism.hospedagem',
  )!.flow;
  const stayPath = attendanceFlowPaths(stayFlow)[0];
  const room = stayFlow.nodes.find((item) => item.id === 'stay_room')!;
  const options = {
    catalog: catalogFieldsOf('events_tourism'),
    assumed: {},
    known: new Set<string>(),
    required: new Set(['accommodationType']),
  };

  it('answers with a registered item, so the test never trips on the list', () => {
    expect(
      contactMessageAt(stayFlow, stayPath, room, {
        ...options,
        offers: ['Suíte Master', 'Quarto Standard'],
      }),
    ).toBe('Tipo de acomodação: Suíte Master.');
  });

  it('with nothing registered it gives a sample, and the agent must call a person', () => {
    expect(contactMessageAt(stayFlow, stayPath, room, options)).toMatch(
      /Tipo de acomodação: /,
    );
  });
});

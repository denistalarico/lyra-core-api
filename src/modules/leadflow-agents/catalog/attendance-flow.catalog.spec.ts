import { legalFlowMoves } from './attendance-flow.graph';
import { getCatalogConversationPlaybook } from '../../leadflow-settings/catalog/business-mode-templates.catalog';
import { LeadFlowBusinessMode } from '../../leadflow-settings/enums/leadflow-business-mode.enum';
import {
  activeAttendanceFlow,
  normalizeAgentAttendance,
  normalizeAttendanceFlow,
  readAgentAttendance,
} from './agent-attendance.catalog';
import {
  ATTENDANCE_FLOW_MODELS,
  ATTENDANCE_STEP_TEMPLATES,
  ATTENDANCE_STEP_TYPES,
  attendanceStepCatalog,
  type AttendanceFlow,
} from './attendance-flow.catalog';
import { attendanceFlowWarnings } from './attendance-flow.graph';

const model = ATTENDANCE_FLOW_MODELS.find(
  (item) => item.key === 'restaurants_food.order_and_reservation',
)!;

function clone(flow: AttendanceFlow = model.flow): AttendanceFlow {
  return JSON.parse(JSON.stringify(flow)) as AttendanceFlow;
}

function invalid(flow: unknown, message: RegExp, businessMode?: string) {
  expect(() => normalizeAttendanceFlow(flow, { businessMode })).toThrow(
    message,
  );
}

describe('attendance flow catalog', () => {
  it('has the 12 closed step types, each with a sentence of ours', () => {
    expect(Object.keys(ATTENDANCE_STEP_TYPES)).toHaveLength(12);
    for (const spec of Object.values(ATTENDANCE_STEP_TYPES)) {
      expect(spec.prompt.length).toBeGreaterThan(20);
      expect(spec.icon).toBeTruthy();
      expect(spec.color).toBeTruthy();
    }
    expect(ATTENDANCE_STEP_TYPES.handoff.terminal).toBe(true);
    expect(ATTENDANCE_STEP_TYPES.end.terminal).toBe(true);
    expect(ATTENDANCE_STEP_TYPES.check_history.available).toBe(true);
  });

  it('collects only canonical keys of the Business Mode playbook', () => {
    for (const template of ATTENDANCE_STEP_TEMPLATES) {
      const modes = template.modes ?? Object.values(LeadFlowBusinessMode);
      for (const mode of modes) {
        const keys = new Set(
          getCatalogConversationPlaybook(mode)?.qualificationFields.map(
            (rule) => rule.key,
          ),
        );
        for (const collect of template.collects ?? [])
          expect([mode, template.templateKey, keys.has(collect.key)]).toEqual([
            mode,
            template.templateKey,
            true,
          ]);
      }
    }
  });

  it('ships flow models that pass their own validator', () => {
    for (const item of ATTENDANCE_FLOW_MODELS) {
      const normalized = normalizeAttendanceFlow(item.flow, {
        businessMode: item.modes[0],
      });
      expect(normalized.nodes).toHaveLength(item.flow.nodes.length);
      expect(attendanceFlowWarnings(normalized)).toEqual([]);
    }
  });

  it('serves the catalog by Business Mode without leaking other modes', () => {
    const restaurants = attendanceStepCatalog('restaurants_food');
    expect(restaurants.types).toHaveLength(12);
    expect(restaurants.templates.some((t) => t.group === 'business')).toBe(
      true,
    );
    expect(restaurants.models.map((item) => item.label)).toEqual([
      'Pedido e reserva',
      'Só pedido',
      'Só reserva',
      'Pizzaria',
      'Lanchonete',
    ]);
    const other = attendanceStepCatalog('real_estate');
    expect(other.templates.every((t) => t.group === 'general')).toBe(true);
    expect(other.models).toEqual([]);
  });

  it('exposes required and optional qualification fields with the keys used by the playbook', () => {
    const catalog = attendanceStepCatalog('agency_services');
    expect(catalog.qualificationFields).toEqual(
      expect.arrayContaining([
        {
          key: 'service_interest',
          label: 'Serviço ou projeto de interesse',
          required: true,
        },
        { key: 'niche', label: 'Nicho do lead', required: false },
      ]),
    );
    expect(catalog.fields).toContainEqual(
      expect.objectContaining({
        key: 'projectType',
        label: 'Serviço ou projeto de interesse',
      }),
    );
    expect(attendanceStepCatalog(null).qualificationFields).toEqual([]);
  });
});

describe('normalizeAttendanceFlow', () => {
  it('accepts the pizzeria model and drops unknown keys', () => {
    const flow = clone() as unknown as Record<string, unknown>;
    flow.extra = 'x';
    (flow.nodes as Array<Record<string, unknown>>)[0].hack = true;
    const result = normalizeAttendanceFlow(flow, {
      businessMode: 'restaurants_food',
    });
    expect(result).not.toHaveProperty('extra');
    expect(result.nodes[0]).not.toHaveProperty('hack');
    expect(result.entryNodeId).toBe('greet');
  });

  it('refuses structure that is not a tree', () => {
    const merged = clone();
    merged.nodes.find((n) => n.id === 'info')!.next = 'order_summary';
    invalid(merged, /more than one parent/);

    const loop = clone();
    loop.nodes.find((n) => n.id === 'info')!.next = 'greet';
    invalid(loop, /loop back/);

    const orphan = clone();
    orphan.nodes.push({ id: 'lonely', type: 'end', title: 'Sozinho' });
    invalid(orphan, /reachable/);

    const missing = clone();
    missing.nodes.find((n) => n.id === 'greet')!.next = 'nowhere';
    invalid(missing, /missing step/);
  });

  it('enforces counts, depth and branch shape', () => {
    const big = clone();
    for (let i = 0; i < 20; i += 1)
      big.nodes.push({ id: `x${i}`, type: 'end', title: 'x' });
    invalid(big, /at most 24/);

    const oneBranch = clone();
    oneBranch.nodes.find((n) => n.id === 'need')!.branches!.length = 1;
    invalid(oneBranch, /needs 2 to 4 branches/);

    const deep: AttendanceFlow = {
      version: 1,
      entryNodeId: 'b1',
      nodes: [
        {
          id: 'b1',
          type: 'branch',
          title: 'Um',
          branches: [
            { id: 'a', label: 'A', when: 'a', to: 'b2' },
            { id: 'b', label: 'B', when: 'b', to: 'e1' },
          ],
        },
        {
          id: 'b2',
          type: 'branch',
          title: 'Dois',
          branches: [
            { id: 'c', label: 'C', when: 'c', to: 'b3' },
            { id: 'd', label: 'D', when: 'd', to: 'e2' },
          ],
        },
        {
          id: 'b3',
          type: 'branch',
          title: 'Três',
          branches: [
            { id: 'e', label: 'E', when: 'e', to: 'e3' },
            { id: 'f', label: 'F', when: 'f', to: 'e4' },
          ],
        },
        ...['e1', 'e2', 'e3', 'e4'].map((id) => ({
          id,
          type: 'end' as const,
          title: id,
        })),
      ],
    };
    invalid(deep, /nest at most 2/);
  });

  it('keeps the type rules: no collects on branch/handoff, no next on end', () => {
    const collectsOnHandoff = clone();
    collectsOnHandoff.nodes.find((n) => n.id === 'order_handoff')!.collects = [
      { key: 'x', label: 'X' },
    ];
    invalid(collectsOnHandoff, /does not collect/);

    const nextOnEnd = clone();
    nextOnEnd.nodes.find((n) => n.id === 'bye')!.next = 'greet';
    invalid(nextOnEnd, /no next/);

    const unknownType = clone() as unknown as {
      nodes: Array<Record<string, unknown>>;
    };
    unknownType.nodes[0].type = 'teleport';
    invalid(unknownType, /unknown type/);
  });

  it('lets a history step be asked or passed over in the same reply', () => {
    const flow = normalizeAttendanceFlow(
      {
        version: 1,
        entryNodeId: 'greet',
        nodes: [
          { id: 'greet', type: 'greeting', title: 'Abertura', next: 'usual' },
          {
            id: 'usual',
            type: 'check_history',
            templateKey: 'general.check_history',
            title: 'O de sempre',
            next: 'bye',
          },
          { id: 'bye', type: 'end', title: 'Encerrar' },
        ],
      },
      { businessMode: 'restaurants_food' },
    );
    const from = { nodeId: 'greet', visited: [], turnsInNode: 1 };
    expect(
      legalFlowMoves(flow, from)
        .filter((move) => move.transition !== 'handoff')
        .map((move) => move.nodeId),
    ).toEqual(['usual', 'bye', 'greet']);
  });

  it('refuses repeated field keys and over-limit text', () => {
    const repeated = clone();
    repeated.nodes
      .find((n) => n.id === 'order_custom')!
      .collects!.push({ key: 'orderItems', label: 'Itens de novo' });
    invalid(repeated, /repeats in the flow/);

    const long = clone();
    long.nodes[0].title = 'a'.repeat(61);
    invalid(long, /at most 60/);

    const badKey = clone();
    badKey.nodes.find((n) => n.id === 'order_items')!.collects![0].key =
      'business_context.hack';
    invalid(badKey, /invalid/);
  });

  it('checks the template against its type and Business Mode', () => {
    const wrongType = clone();
    wrongType.nodes.find((n) => n.id === 'greet')!.templateKey = 'general.end';
    invalid(wrongType, /unknown template/);
    invalid(clone(), /not offered for this Business Mode/, 'real_estate');
    expect(() =>
      normalizeAttendanceFlow(clone(), { businessMode: 'restaurants_food' }),
    ).not.toThrow();
  });
});

describe('attendance mode and flow in the agent attendance', () => {
  it('keeps v1 agents byte-identical', () => {
    const v1 = normalizeAgentAttendance({
      successDefinition: 'Pedido confirmado',
      essentialInfo: [{ label: 'Sabor' }],
    });
    expect(v1).toMatchObject({ version: 1 });
    expect(v1).not.toHaveProperty('mode');
    expect(v1).not.toHaveProperty('flow');
  });

  it('stores flow and mode together and activates only mode flow', () => {
    const stored = normalizeAgentAttendance(
      {
        instructions: 'Entrega 40–50 min.',
        essentialInfo: [{ label: 'Sabor' }],
        mode: 'flow',
        flow: model.flow,
      },
      { businessMode: 'restaurants_food' },
    )!;
    expect(stored.version).toBe(2);
    expect(stored.essentialInfo).toHaveLength(1);
    expect(activeAttendanceFlow(stored)?.entryNodeId).toBe('greet');
    const text = normalizeAgentAttendance({ mode: 'text', flow: model.flow })!;
    expect(text.flow).toBeDefined();
    expect(activeAttendanceFlow(text)).toBeNull();
  });

  it('refuses mode flow without a flow and an unknown mode', () => {
    expect(() => normalizeAgentAttendance({ mode: 'flow' })).toThrow(
      /needs a valid flow/,
    );
    expect(() =>
      normalizeAgentAttendance({ mode: 'magic', flow: model.flow }),
    ).toThrow(/text or flow/);
    expect(() =>
      normalizeAgentAttendance({ mode: 'flow', flow: { nodes: [] } }),
    ).toThrow(/at least one step/);
  });

  it('a broken stored flow costs only the flow when the runtime reads it', () => {
    const read = readAgentAttendance({
      version: 2,
      mode: 'flow',
      instructions: 'Regra geral',
      flow: { version: 1, entryNodeId: 'x', nodes: [{ id: 'x', type: 'zzz' }] },
    });
    expect(read).toMatchObject({ instructions: 'Regra geral' });
    expect(read?.mode).toBeUndefined();
    expect(read?.flow).toBeUndefined();
  });
});

describe('structured conditions', () => {
  const rule = (field: string, operator: string, value?: string) => ({
    field,
    operator,
    ...(value === undefined ? {} : { value }),
  });
  const withRule = (
    mutate: (nodes: Array<Record<string, any>>) => void,
  ): AttendanceFlow => {
    const flow = clone();
    mutate(flow.nodes as unknown as Array<Record<string, any>>);
    return flow;
  };
  const node = (flow: AttendanceFlow, id: string) =>
    flow.nodes.find((item) => item.id === id)!;

  it('ships the pizzeria address as a rule on the delivery', () => {
    const flow = normalizeAttendanceFlow(clone(), {
      businessMode: 'restaurants_food',
    });
    const address = node(flow, 'order_address');
    expect(address.rule).toEqual(rule('fulfillmentType', 'is', 'delivery'));
    expect(address.onlyIf).toBe('fulfillmentType for "delivery"');
    expect(address.collects?.[0].rule).toEqual(address.rule);
    // The change stays a sentence the model judges ("for dinheiro").
    expect(node(flow, 'order_payment').collects?.[1]).toEqual({
      key: 'changeFor',
      label: 'Troco para',
      onlyIf: 'for dinheiro',
    });
  });

  it('keeps the rule, and the rule wins over the free text it replaces', () => {
    const flow = normalizeAttendanceFlow(
      withRule((nodes) => {
        const address = nodes.find((item) => item.id === 'order_address')!;
        address.onlyIf = 'for a pedido de quarta';
        address.rule = rule('fulfillmentType', 'is_not', 'pickup');
      }),
      { businessMode: 'restaurants_food' },
    );
    expect(node(flow, 'order_address').onlyIf).toBe(
      'fulfillmentType não for "pickup"',
    );
  });

  it('keeps free-text conditions valid without a rule', () => {
    const flow = normalizeAttendanceFlow(
      withRule((nodes) => {
        const address = nodes.find((item) => item.id === 'order_address')!;
        delete address.rule;
        address.onlyIf = 'for entrega';
      }),
      { businessMode: 'restaurants_food' },
    );
    expect(node(flow, 'order_address').onlyIf).toBe('for entrega');
    expect(node(flow, 'order_address')).not.toHaveProperty('rule');
  });

  it('refuses a rule on a field that does not exist or an option that does not', () => {
    const point = (field: string, value = 'delivery') =>
      withRule((nodes) => {
        nodes.find((item) => item.id === 'order_address')!.rule = rule(
          field,
          'is',
          value,
        );
      });
    invalid(point('semCampo'), /unknown field semCampo/, 'restaurants_food');
    invalid(
      point('fulfillmentType', 'drone'),
      /not an option of fulfillmentType/,
      'restaurants_food',
    );
    // A field only this flow collects is fine, with any text.
    expect(() =>
      normalizeAttendanceFlow(point('paymentMethod', 'dinheiro'), {
        businessMode: 'restaurants_food',
      }),
    ).not.toThrow();
  });

  it('refuses malformed rules', () => {
    const set = (value: unknown) =>
      withRule((nodes) => {
        nodes.find((item) => item.id === 'order_address')!.rule = value;
      });
    invalid(set('x'), /rule must be an object/);
    invalid(set(rule('fulfillmentType', 'maybe', 'a')), /unknown operator/);
    invalid(set(rule('fulfillmentType', 'is')), /needs a value/);
    invalid(set(rule('fulfillment type', 'is', 'a')), /valid field key/);
    invalid(set(rule('fulfillmentType', 'is', 'a"b')), /quotes/);
    invalid(set(rule('fulfillmentType', 'is', 'x'.repeat(61))), /at most 60/);
    invalid(
      withRule((nodes) => {
        nodes.find((item) => item.id === 'order_address')!.collects![0].rule =
          rule('deliveryAddress', 'filled');
      }),
      /cannot depend on itself/,
    );
  });

  it('drops the value of "preenchido" and checks existence only when the mode is known', () => {
    const flow = withRule((nodes) => {
      nodes.find((item) => item.id === 'order_address')!.rule = rule(
        'orderItems',
        'filled',
        'ignored',
      );
    });
    expect(node(normalizeAttendanceFlow(flow), 'order_address').rule).toEqual({
      field: 'orderItems',
      operator: 'filled',
    });
    // Reading a stored flow (no mode) must never lose it over the catalog.
    const stored = withRule((nodes) => {
      nodes.find((item) => item.id === 'order_address')!.rule = rule(
        'campoDeOutroModo',
        'is',
        'x',
      );
    });
    expect(() => normalizeAttendanceFlow(stored)).not.toThrow();
    expect(
      readAgentAttendance({ version: 2, mode: 'flow', flow: stored })?.mode,
    ).toBe('flow');
  });

  it('lets a branch be chosen by data, and writes its sentence into when', () => {
    const flow = normalizeAttendanceFlow(
      withRule((nodes) => {
        const need = nodes.find((item) => item.id === 'need')!;
        need.branches[0].when = '';
        need.branches[0].rule = rule('requestType', 'is', 'order');
      }),
      { businessMode: 'restaurants_food' },
    );
    const branch = node(flow, 'need').branches![0];
    expect(branch.rule).toEqual(rule('requestType', 'is', 'order'));
    expect(branch.when).toBe('requestType for "order"');
    // The other ramos stay by intent, judged by the model.
    expect(node(flow, 'need').branches![1]).not.toHaveProperty('rule');
  });

  it('serves the fields with their options and the operators to the editor', () => {
    const catalog = attendanceStepCatalog('restaurants_food');
    expect(catalog.fields).toContainEqual(
      expect.objectContaining({
        key: 'fulfillmentType',
        type: 'select',
        options: expect.arrayContaining([
          { value: 'delivery', label: 'Entrega' },
        ]),
      }),
    );
    expect(catalog.ruleOperators.map((item) => item.key)).toEqual([
      'is',
      'is_not',
      'filled',
    ]);
    expect(catalog.limits.ruleValue).toBe(60);
  });
});

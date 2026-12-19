import {
  ATTENDANCE_FLOW_LIMITS,
  ATTENDANCE_FLOW_MODELS,
  type AttendanceFlowState,
} from './attendance-flow.catalog';
import { FlowKnownFields } from './attendance-flow.rule';
import {
  activeFlowNodes,
  attendanceFlowWarnings,
  conditionalFlowMoves,
  legalFlowMoves,
  nextFlowState,
  requiredFlowFields,
  resolveFlowState,
  validateFlowDecision,
  type FlowDecision,
} from './attendance-flow.graph';

const flow = ATTENDANCE_FLOW_MODELS.find(
  (item) => item.key === 'restaurants_food.order_and_reservation',
)!.flow;

function at(nodeId: string, turnsInNode = 1): AttendanceFlowState {
  return { nodeId, branchId: null, visited: [], turnsInNode };
}

function move(
  nodeId: string,
  transition: FlowDecision['transition'],
  branchId: string | null = null,
): FlowDecision {
  return { node_id: nodeId, transition, branch_id: branchId };
}

const ok = (
  state: AttendanceFlowState | null,
  decision: FlowDecision | null,
  handoff = false,
  known: ReadonlySet<string> = new Set(),
) => validateFlowDecision(flow, state, decision, handoff, known);

describe('attendance flow graph', () => {
  describe('legal moves', () => {
    it('starts at the entry and may merge the greeting with the next step', () => {
      const moves = legalFlowMoves(flow, null);
      expect(moves).toContainEqual({ transition: 'advance', nodeId: 'greet' });
      expect(moves).toContainEqual({ transition: 'advance', nodeId: 'need' });
      expect(moves.some((m) => m.transition === 'stay')).toBe(false);
      expect(moves).toContainEqual({ transition: 'handoff', nodeId: 'greet' });
      // Nothing deeper than the greeting's own chain.
      expect(moves.some((m) => m.nodeId === 'order_items')).toBe(false);
    });

    it('offers each branch from a branch step and nothing else ahead', () => {
      const moves = legalFlowMoves(flow, at('need'));
      expect(moves.filter((m) => m.transition === 'branch')).toEqual([
        { transition: 'branch', nodeId: 'order_items', branchId: 'order' },
        {
          transition: 'branch',
          nodeId: 'res_details',
          branchId: 'reservation',
        },
        { transition: 'branch', nodeId: 'info', branchId: 'question' },
      ]);
      expect(moves.some((m) => m.transition === 'advance')).toBe(false);
    });

    it('skips a conditional step and one whose fields are already known', () => {
      const fromFulfillment = legalFlowMoves(flow, at('order_fulfillment'));
      expect(fromFulfillment.map((m) => m.nodeId)).toEqual(
        expect.arrayContaining(['order_address', 'order_payment']),
      );
      const known = new Set(['paymentMethod']);
      const skipping = legalFlowMoves(flow, at('order_fulfillment'), known);
      expect(skipping.map((m) => m.nodeId)).toContain('order_summary');
      expect(
        legalFlowMoves(flow, at('order_fulfillment')).map((m) => m.nodeId),
      ).not.toContain('order_summary');
    });

    it('reaching a terminal step uses the terminal transition', () => {
      const toHandoff = legalFlowMoves(flow, at('order_summary'));
      expect(toHandoff).toContainEqual({
        transition: 'handoff',
        nodeId: 'order_handoff',
      });
      const toEnd = legalFlowMoves(flow, at('info'));
      expect(toEnd).toContainEqual({ transition: 'end', nodeId: 'bye' });
    });

    it('lets the contact change their mind to another ramo mid-way', () => {
      const moves = legalFlowMoves(flow, at('order_payment'));
      expect(moves).toContainEqual({
        transition: 'branch',
        nodeId: 'res_details',
        branchId: 'reservation',
      });
      expect(moves).toContainEqual({
        transition: 'branch',
        nodeId: 'info',
        branchId: 'question',
      });
      // Not back into the ramo the conversation is already in.
      expect(moves.some((move) => move.branchId === 'order')).toBe(false);
      expect(
        ok(at('order_payment'), move('res_details', 'branch', 'reservation')),
      ).toBeNull();
      const switched = nextFlowState(
        flow,
        {
          ...at('order_payment'),
          branchId: 'order',
          visited: ['greet', 'need'],
        },
        move('res_details', 'branch', 'reservation'),
      );
      expect(switched).toMatchObject({
        nodeId: 'res_details',
        branchId: 'reservation',
        turnsInNode: 1,
      });
      expect(switched.visited).toEqual(['greet', 'need', 'order_payment']);
    });

    it('lets a finished conversation stay or restart from the entry', () => {
      const moves = legalFlowMoves(flow, at('bye'));
      expect(moves).toContainEqual({ transition: 'stay', nodeId: 'bye' });
      expect(moves).toContainEqual({ transition: 'advance', nodeId: 'greet' });
    });
  });

  describe('conditional moves', () => {
    it('lists only jumps the server accepts with the fields, and refuses without', () => {
      const states = [null, ...flow.nodes.map((node) => at(node.id))];
      let checked = 0;
      for (const state of states)
        for (const { move: jump, requires } of conditionalFlowMoves(
          flow,
          state,
        )) {
          const decision = move(
            jump.nodeId,
            jump.transition,
            jump.branchId ?? null,
          );
          const handoff = jump.transition === 'handoff';
          const keys = requires
            .filter((collect) => !collect.onlyIf)
            .map((collect) => collect.key);
          expect(ok(state, decision, handoff, new Set(keys))).toBeNull();
          for (const missing of keys)
            expect(
              ok(
                state,
                decision,
                handoff,
                new Set(keys.filter((key) => key !== missing)),
              ),
            ).not.toBeNull();
          checked += 1;
        }
      expect(checked).toBeGreaterThan(5);
    });

    it('leaves out what is already legal or already answered', () => {
      const known = new Set(['orderItems', 'fulfillmentType', 'paymentMethod']);
      // The address stays: it is unknown and the model judges if it applies.
      expect(
        conditionalFlowMoves(flow, at('order_items'), known).map(
          (item) => item.move.nodeId,
        ),
      ).toEqual(['order_address', 'order_summary']);
      // No jump past a branch that is not chosen yet.
      expect(conditionalFlowMoves(flow, null)).toEqual([]);
    });
  });

  describe('validateFlowDecision', () => {
    it('accepts the pizzeria turns: order, reservation and a doubt', () => {
      expect(ok(null, move('need', 'advance'))).toBeNull();
      expect(ok(at('need'), move('order_items', 'branch', 'order'))).toBeNull();
      expect(
        ok(at('need'), move('res_details', 'branch', 'reservation')),
      ).toBeNull();
      expect(ok(at('need'), move('info', 'branch', 'question'))).toBeNull();
      expect(ok(at('order_items'), move('order_items', 'stay'))).toBeNull();
    });

    it('rejects a jump to a step the flow does not have or cannot reach', () => {
      expect(ok(at('need'), move('nope', 'advance'))).toMatchObject({
        code: 'decision_flow_invalid_node',
      });
      expect(
        ok(at('order_items'), move('order_payment', 'advance')),
      ).toMatchObject({ code: 'decision_flow_invalid_node' });
      expect(ok(null, move('order_items', 'advance'))).toMatchObject({
        code: 'decision_flow_invalid_node',
      });
      expect(ok(null, null)).toMatchObject({
        code: 'decision_flow_invalid_node',
      });
    });

    it('rejects a transition the step cannot make', () => {
      expect(ok(at('need'), move('need', 'advance'))).toMatchObject({
        code: 'decision_flow_invalid_transition',
      });
      // Back into the ramo it is already in is not a change of mind.
      expect(
        ok(at('order_items'), move('order_items', 'branch', 'order')),
      ).toMatchObject({ code: 'decision_flow_invalid_branch' });
      expect(ok(null, move('greet', 'stay'))).toMatchObject({
        code: 'decision_flow_invalid_transition',
      });
    });

    it('rejects a branch without a valid ramo or with the wrong target', () => {
      expect(ok(at('need'), move('order_items', 'branch'))).toMatchObject({
        code: 'decision_flow_invalid_branch',
      });
      expect(
        ok(at('need'), move('order_items', 'branch', 'zzz')),
      ).toMatchObject({ code: 'decision_flow_invalid_branch' });
      expect(
        ok(at('need'), move('res_details', 'branch', 'order')),
      ).toMatchObject({ code: 'decision_flow_invalid_node' });
    });

    it('ties handoff to the handoff transition in both directions', () => {
      expect(
        ok(at('order_items'), move('order_items', 'handoff'), true),
      ).toBeNull();
      expect(
        ok(at('order_items'), move('order_items', 'handoff'), false),
      ).toMatchObject({
        code: 'decision_flow_invalid_transition',
      });
      expect(
        ok(at('order_items'), move('order_items', 'stay'), true),
      ).toMatchObject({
        code: 'decision_flow_invalid_transition',
      });
      expect(
        ok(at('order_summary'), move('order_handoff', 'handoff'), true),
      ).toBeNull();
      // Going into the handoff step with the plain advance label is refused.
      expect(
        ok(at('order_summary'), move('order_handoff', 'advance'), false),
      ).toMatchObject({ code: 'decision_flow_invalid_transition' });
    });

    it('makes the agent move on after the turns a step is allowed', () => {
      const last = ATTENDANCE_FLOW_LIMITS.maxTurnsInNode;
      expect(
        ok(at('order_items', last - 1), move('order_items', 'stay')),
      ).toBeNull();
      expect(
        ok(at('order_items', last), move('order_items', 'stay')),
      ).toMatchObject({
        code: 'decision_flow_stuck',
      });
      expect(
        ok(at('order_items', last), move('order_items', 'handoff'), true),
      ).toBeNull();
      // A finished conversation answering "ok" is not stuck.
      expect(ok(at('bye', last + 3), move('bye', 'stay'))).toBeNull();
    });
  });

  describe('nextFlowState', () => {
    it('counts turns in a step and resets them on arrival', () => {
      const stayed = nextFlowState(
        flow,
        at('order_items', 2),
        move('order_items', 'stay'),
      );
      expect(stayed.turnsInNode).toBe(3);
      const moved = nextFlowState(
        flow,
        { ...at('order_items', 3), visited: ['greet', 'need'] },
        move('order_custom', 'advance'),
      );
      expect(moved).toEqual({
        nodeId: 'order_custom',
        branchId: null,
        visited: ['greet', 'need', 'order_items'],
        turnsInNode: 1,
      });
    });

    it('records the branch taken and the steps it passed over', () => {
      const first = nextFlowState(flow, null, move('need', 'advance'));
      expect(first).toMatchObject({ nodeId: 'need', visited: ['greet'] });
      const branched = nextFlowState(
        flow,
        first,
        move('order_items', 'branch', 'order'),
      );
      expect(branched).toMatchObject({
        nodeId: 'order_items',
        branchId: 'order',
        visited: ['greet', 'need'],
      });
      const skipped = nextFlowState(
        flow,
        at('order_fulfillment'),
        move('order_payment', 'advance'),
        new Set(),
      );
      expect(skipped.visited).toEqual(['order_fulfillment', 'order_address']);
    });

    it('restarts a finished conversation from the entry with a clean path', () => {
      const restarted = nextFlowState(
        flow,
        {
          nodeId: 'bye',
          branchId: 'question',
          visited: ['greet', 'need', 'info'],
          turnsInNode: 1,
        },
        move('need', 'advance'),
      );
      expect(restarted).toEqual({
        nodeId: 'need',
        branchId: null,
        visited: ['greet'],
        turnsInNode: 1,
      });
    });
  });

  it('reads stored state and drops what no longer exists', () => {
    expect(resolveFlowState(flow, null)).toBeNull();
    expect(resolveFlowState(flow, { nodeId: 'removed' })).toBeNull();
    expect(
      resolveFlowState(flow, {
        nodeId: 'need',
        visited: ['greet', 'removed', 7],
        turnsInNode: 'x',
      }),
    ).toEqual({
      nodeId: 'need',
      branchId: null,
      visited: ['greet'],
      turnsInNode: 1,
    });
  });

  describe('active path', () => {
    it('asks only for what the branch the contact took needs', () => {
      expect(requiredFlowFields(flow, null)).toEqual([]);
      expect(requiredFlowFields(flow, at('need'))).toEqual([]);
      expect(requiredFlowFields(flow, at('order_items'))).toEqual([
        'orderItems',
        'itemNotes',
        'fulfillmentType',
        'paymentMethod',
      ]);
      expect(requiredFlowFields(flow, at('res_details'))).toEqual([
        'requestedSchedule',
        'partySize',
        'reservationNotes',
      ]);
      expect(
        activeFlowNodes(flow, at('res_notes')).map((node) => node.id),
      ).toEqual([
        'greet',
        'need',
        'res_details',
        'res_notes',
        'res_summary',
        'res_handoff',
      ]);
    });
  });

  it('warns about steps without instruction and open leaves', () => {
    const open = {
      ...flow,
      nodes: flow.nodes.map((node) =>
        node.id === 'info'
          ? { ...node, instruction: undefined, next: null }
          : node,
      ),
    };
    expect(attendanceFlowWarnings(open)).toEqual([
      { code: 'node_without_instruction', nodeId: 'info' },
      { code: 'leaf_without_end', nodeId: 'info' },
    ]);
  });

  describe('structured conditions', () => {
    const known = (values: Record<string, string>) => {
      const fields = new FlowKnownFields();
      for (const [key, value] of Object.entries(values))
        fields.setValue(key, value);
      return fields;
    };
    const nodeIds = (moves: Array<{ nodeId: string }>) =>
      moves.map((item) => item.nodeId);
    const order = {
      orderItems: 'pizza',
      itemNotes: 'sem cebola',
    };

    it('does not let the address be passed over on a delivery, and does on a pickup', () => {
      const delivery = known({ ...order, fulfillmentType: 'delivery' });
      const pickup = known({ ...order, fulfillmentType: 'pickup' });
      const fromFulfillment = at('order_fulfillment');
      expect(nodeIds(legalFlowMoves(flow, fromFulfillment, delivery))).toEqual(
        expect.arrayContaining(['order_address']),
      );
      expect(
        nodeIds(legalFlowMoves(flow, fromFulfillment, delivery)),
      ).not.toContain('order_payment');
      expect(nodeIds(legalFlowMoves(flow, fromFulfillment, pickup))).toEqual(
        expect.arrayContaining(['order_address', 'order_payment']),
      );
      const jump = move('order_payment', 'advance');
      expect(ok(fromFulfillment, jump, false, delivery)?.code).toBe(
        'decision_flow_invalid_node',
      );
      expect(ok(fromFulfillment, jump, false, pickup)).toBeNull();
      // Delivering with the address registered in this very decision is fine.
      expect(
        ok(
          fromFulfillment,
          jump,
          false,
          known({
            ...order,
            fulfillmentType: 'delivery',
            deliveryAddress: 'Rua A, 10',
          }),
        ),
      ).toBeNull();
    });

    it('compares the value without caring for case or accents', () => {
      const lenient = known({ ...order, fulfillmentType: ' DELIVERY ' });
      expect(
        nodeIds(legalFlowMoves(flow, at('order_fulfillment'), lenient)),
      ).not.toContain('order_payment');
    });

    it('requires a field with a rule only while the rule holds', () => {
      const tip = {
        version: 1,
        entryNodeId: 'hi',
        nodes: [
          { id: 'hi', type: 'greeting', title: 'Oi', next: 'pay' },
          {
            id: 'pay',
            type: 'collect_info',
            title: 'Pagamento',
            collects: [
              { key: 'paymentMethod', label: 'Forma' },
              {
                key: 'changeFor',
                label: 'Troco',
                onlyIf: 'paymentMethod for "cash"',
                rule: {
                  field: 'paymentMethod',
                  operator: 'is',
                  value: 'cash',
                },
              },
            ],
            next: 'bye',
          },
          { id: 'bye', type: 'end', title: 'Fim' },
        ],
      } as unknown as typeof flow;
      const reach = (values: Record<string, string>) =>
        validateFlowDecision(
          tip,
          at('hi'),
          move('bye', 'end'),
          false,
          known(values),
        );
      // Card: nothing else to ask. Cash: the change is required, then it passes.
      expect(reach({ paymentMethod: 'card' })).toBeNull();
      expect(reach({ paymentMethod: 'cash' })).not.toBeNull();
      expect(reach({ paymentMethod: 'cash', changeFor: '50' })).toBeNull();
    });

    it('behaves as before while the value is not known (plain set, no values)', () => {
      const keysOnly = new Set(['orderItems', 'itemNotes', 'fulfillmentType']);
      expect(
        nodeIds(legalFlowMoves(flow, at('order_fulfillment'), keysOnly)),
      ).toEqual(expect.arrayContaining(['order_address', 'order_payment']));
      expect(nodeIds(legalFlowMoves(flow, at('order_fulfillment')))).toEqual(
        expect.arrayContaining(['order_address', 'order_payment']),
      );
    });

    describe('branch by data', () => {
      const byData = {
        version: 1,
        entryNodeId: 'ask',
        nodes: [
          {
            id: 'ask',
            type: 'collect_info',
            title: 'Tipo',
            collects: [{ key: 'fulfillmentType', label: 'Tipo' }],
            next: 'split',
          },
          {
            id: 'split',
            type: 'branch',
            title: 'Tipo?',
            branches: [
              {
                id: 'deliver',
                label: 'Entrega',
                when: 'fulfillmentType for "delivery"',
                rule: {
                  field: 'fulfillmentType',
                  operator: 'is',
                  value: 'delivery',
                },
                to: 'addr',
              },
              {
                id: 'other',
                label: 'Outro',
                when: 'fulfillmentType não for "delivery"',
                rule: {
                  field: 'fulfillmentType',
                  operator: 'is_not',
                  value: 'delivery',
                },
                to: 'bye',
              },
              {
                id: 'doubt',
                label: 'Dúvida',
                when: 'o contato só quer tirar uma dúvida',
                to: 'bye2',
              },
            ],
          },
          {
            id: 'addr',
            type: 'collect_info',
            title: 'Endereço',
            collects: [{ key: 'deliveryAddress', label: 'Endereço' }],
            next: 'hand',
          },
          { id: 'hand', type: 'handoff', title: 'Equipe' },
          { id: 'bye', type: 'end', title: 'Fim' },
          { id: 'bye2', type: 'end', title: 'Fim 2' },
        ],
      } as unknown as typeof flow;
      const branchIds = (values: Record<string, string>) =>
        legalFlowMoves(byData, at('split'), known(values))
          .filter((item) => item.branchId)
          .map((item) => item.branchId);

      it('offers a data ramo only while its rule holds; the intent ramo always', () => {
        expect(branchIds({ fulfillmentType: 'delivery' })).toEqual([
          'deliver',
          'doubt',
        ]);
        expect(branchIds({ fulfillmentType: 'pickup' })).toEqual([
          'other',
          'doubt',
        ]);
        // Nothing is known: only the ramo the model judges.
        expect(branchIds({})).toEqual(['doubt']);
      });

      it('refuses the ramo the data refutes', () => {
        const refuse = (
          id: string,
          to: string,
          values: Record<string, string>,
        ) =>
          validateFlowDecision(
            byData,
            at('split'),
            move(to, 'branch', id),
            false,
            known(values),
          );
        // Only the ramos that lead to an end are left: no "branch" transition.
        expect(
          refuse('deliver', 'addr', { fulfillmentType: 'pickup' }),
        ).toMatchObject({ code: 'decision_flow_invalid_transition' });
        expect(
          refuse('deliver', 'addr', { fulfillmentType: 'delivery' }),
        ).toBeNull();
        // Wrong ramo for a transition that exists.
        expect(
          validateFlowDecision(
            byData,
            at('split'),
            move('addr', 'branch', 'other'),
            false,
            known({ fulfillmentType: 'delivery' }),
          ),
        ).toMatchObject({ code: 'decision_flow_invalid_branch' });
      });

      it('lists a ramo whose field is unknown as a jump that requires it, and drops a refuted one', () => {
        const jumps = conditionalFlowMoves(byData, at('split'), known({}));
        expect(
          jumps.map((item) => [item.move.branchId, item.requires[0]?.key]),
        ).toEqual(
          expect.arrayContaining([
            ['deliver', 'fulfillmentType'],
            ['other', 'fulfillmentType'],
          ]),
        );
        const refuted = conditionalFlowMoves(
          byData,
          at('split'),
          known({ fulfillmentType: 'pickup' }),
        );
        expect(refuted.map((item) => item.move.branchId)).not.toContain(
          'deliver',
        );
      });

      it('takes a data ramo when this decision registers the field', () => {
        expect(
          validateFlowDecision(
            byData,
            at('split'),
            move('addr', 'branch', 'deliver'),
            false,
            known({ fulfillmentType: 'delivery' }),
          ),
        ).toBeNull();
      });
    });
  });
});

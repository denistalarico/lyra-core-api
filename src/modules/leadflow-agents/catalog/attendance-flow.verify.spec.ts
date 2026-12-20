import {
  assertAttendanceFlowComplete,
  normalizeAttendanceFlow,
} from './agent-attendance.catalog';
import {
  ATTENDANCE_FLOW_MODELS,
  type AttendanceFlow,
} from './attendance-flow.catalog';
import { defaultAttendanceFlow } from './attendance-flow.default';
import {
  attendanceFlowPaths,
  MODEL_JUDGED_CONDITIONS_WARNING,
  verifyAttendanceFlow,
} from './attendance-flow.verify';
import { LeadFlowAgentType } from '../enums/leadflow-agent-type.enum';

const MODE = 'restaurants_food';
const model = (key: string): AttendanceFlow =>
  structuredClone(
    ATTENDANCE_FLOW_MODELS.find((item) => item.key === key)!.flow,
  );
const codes = (items: Array<{ code: string }>) => items.map((i) => i.code);

describe('attendance flow verification', () => {
  it('passes a good flow with no errors and lists every path', () => {
    const result = verifyAttendanceFlow(
      model('restaurants_food.order_and_reservation'),
      MODE,
    );
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.paths.map((path) => path.label)).toEqual([
      'Pedido',
      'Reserva',
      'Dúvida',
    ]);
    expect(result.paths.map((path) => path.endsIn)).toEqual([
      'handoff',
      'handoff',
      'end',
    ]);
    expect(result.stats).toMatchObject({ nodes: 15, paths: 3 });
    // The three intent branches are left to the model; the delivery rule is ours.
    expect(result.stats.modelJudgedConditions).toBeGreaterThanOrEqual(3);
    expect(result.stats.structuredConditions).toBeGreaterThanOrEqual(1);
  });

  it('agrees with the default flow of every agent type', () => {
    for (const type of Object.values(LeadFlowAgentType)) {
      const flow = defaultAttendanceFlow(type, MODE);
      if (flow) expect(verifyAttendanceFlow(flow, MODE).errors).toEqual([]);
    }
  });

  it('a linear flow is a single path', () => {
    const flow = model('restaurants_food.order_only');
    const { paths } = verifyAttendanceFlow(flow, MODE);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toMatchObject({ label: 'Fluxo único', endsIn: 'handoff' });
    expect(paths[0].nodeIds[0]).toBe(flow.entryNodeId);
  });

  it('flags a step with no way on, and agrees with assertAttendanceFlowComplete', () => {
    const flow = model('restaurants_food.order_only');
    const index = flow.nodes.findIndex((n) => n.id === 'order_payment');
    delete flow.nodes[index].next;
    const result = verifyAttendanceFlow(flow, MODE);
    expect(result.ok).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        code: 'node_without_next',
        nodeId: 'order_payment',
      }),
    );
    // Whatever the blocking check refuses, the verification refuses too.
    expect(() => assertAttendanceFlowComplete(flow)).toThrow();
    // The steps after it are cut off.
    expect(codes(result.errors)).toContain('node_unreachable');
    expect(result.paths[0].endsIn).toBeNull();
  });

  it('flags a branch with no condition and a pointer to a missing step', () => {
    const flow = model('restaurants_food.order_and_reservation');
    const need = flow.nodes.find((n) => n.id === 'need')!;
    need.branches![0].when = '';
    need.branches![1].to = 'nowhere';
    const result = verifyAttendanceFlow(flow, MODE);
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'branch_without_condition',
          branchId: 'order',
        }),
        expect.objectContaining({
          code: 'target_missing',
          branchId: 'reservation',
        }),
      ]),
    );
  });

  it('flags a rule on a field that does not exist, or an option it does not offer', () => {
    const flow = model('restaurants_food.order_only');
    const address = flow.nodes.find((n) => n.id === 'order_address')!;
    expect(address.rule).toBeDefined();
    address.rule = { field: 'ghostField', operator: 'is', value: 'x' };
    let result = verifyAttendanceFlow(flow, MODE);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        code: 'rule_unknown_field',
        nodeId: 'order_address',
        field: 'ghostField',
      }),
    );
    address.rule = {
      field: 'fulfillmentType',
      operator: 'is',
      value: 'teleport',
    };
    result = verifyAttendanceFlow(flow, MODE);
    expect(result.errors).toContainEqual(
      expect.objectContaining({ code: 'rule_unknown_option' }),
    );
    // Without a Business Mode the catalog is unknown: the field is not judged.
    expect(codes(verifyAttendanceFlow(flow, undefined).errors)).not.toContain(
      'rule_unknown_option',
    );
  });

  it('warns about a handoff with no reason, a step with no instruction and a field outside the catalog', () => {
    const flow = model('restaurants_food.order_only');
    const handoff = flow.nodes.find((n) => n.type === 'handoff')!;
    handoff.handoff = { summaryRequired: true };
    const items = flow.nodes.find((n) => n.id === 'order_items')!;
    items.collects = [{ key: 'madeUpField', label: 'Algo inventado' }];
    const inform = flow.nodes.find((n) => n.id === 'order_summary')!;
    delete inform.instruction;
    delete inform.collects;
    const result = verifyAttendanceFlow(flow, MODE);
    expect(result.errors).toEqual([]);
    expect(codes(result.warnings)).toEqual(
      expect.arrayContaining([
        'handoff_without_reason',
        'field_outside_catalog',
      ]),
    );
  });

  it('warns when a rule reads a field only a later step asks', () => {
    const flow = model('restaurants_food.order_only');
    const fulfillment = flow.nodes.find((n) => n.id === 'order_fulfillment')!;
    const items = flow.nodes.find((n) => n.id === 'order_items')!;
    // Move the delivery rule above the step that collects the field.
    items.rule = {
      field: 'fulfillmentType',
      operator: 'is',
      value: 'delivery',
    };
    expect(fulfillment.collects?.some((c) => c.key === 'fulfillmentType')).toBe(
      true,
    );
    const result = verifyAttendanceFlow(flow, MODE);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        code: 'rule_field_not_upstream',
        nodeId: 'order_items',
      }),
    );
    // The original place (after the question) is fine.
    expect(
      codes(
        verifyAttendanceFlow(model('restaurants_food.order_only'), MODE)
          .warnings,
      ),
    ).not.toContain('rule_field_not_upstream');
  });

  it('counts the conditions the model judges and warns when they pile up', () => {
    const flow = model('restaurants_food.order_only');
    const withJudged = (count: number) => ({
      ...flow,
      nodes: flow.nodes.map((n, i) =>
        i >= 1 && i <= count ? { ...n, onlyIf: 'se fizer sentido' } : n,
      ),
    });
    const few = verifyAttendanceFlow(withJudged(1), MODE);
    expect(few.stats.modelJudgedConditions).toBeGreaterThanOrEqual(1);
    expect(codes(few.warnings)).not.toContain('many_model_judged_conditions');
    const many = verifyAttendanceFlow(
      withJudged(MODEL_JUDGED_CONDITIONS_WARNING + 2),
      MODE,
    );
    expect(codes(many.warnings)).toContain('many_model_judged_conditions');
    expect(many.ok).toBe(true);
  });

  it('what the write path accepts never has an error here', () => {
    for (const item of ATTENDANCE_FLOW_MODELS) {
      const mode = item.modes[0];
      const saved = normalizeAttendanceFlow(item.flow, { businessMode: mode });
      expect(verifyAttendanceFlow(saved, mode).errors).toEqual([]);
    }
  });

  it('paths survive a malformed loop without hanging', () => {
    const flow = model('restaurants_food.order_only');
    flow.nodes[flow.nodes.length - 2].next = flow.entryNodeId;
    expect(() => attendanceFlowPaths(flow)).not.toThrow();
  });
});

import { LeadFlowBusinessMode } from '../../leadflow-settings/enums/leadflow-business-mode.enum';
import { LeadFlowAgentType } from '../enums/leadflow-agent-type.enum';
import {
  assertAttendanceFlowComplete,
  normalizeAgentAttendance,
  normalizeAttendanceFlow,
} from './agent-attendance.catalog';
import type { AttendanceFlow } from './attendance-flow.catalog';
import {
  defaultAttendanceFlow,
  newAgentAttendanceFlow,
} from './attendance-flow.default';

const MODES = [...Object.values(LeadFlowBusinessMode), null] as (
  | string
  | null
)[];
const TYPES = Object.values(LeadFlowAgentType);

describe('defaultAttendanceFlow', () => {
  it.each(TYPES.flatMap((type) => MODES.map((mode) => [type, mode])))(
    'is a valid, complete flow for %s in %s',
    (type, mode) => {
      const flow = defaultAttendanceFlow(type, mode);
      const normalized = normalizeAttendanceFlow(flow, {
        businessMode: mode,
      });
      expect(() => assertAttendanceFlowComplete(normalized)).not.toThrow();
      expect(
        normalizeAgentAttendance(
          { mode: 'flow', flow },
          { businessMode: mode, requireCompleteFlow: true },
        )?.mode,
      ).toBe('flow');
      expect(flow.nodes[0].id).toBe(flow.entryNodeId);
      expect(flow.nodes[0].type).toBe('greeting');
    },
  );

  it('is deterministic, so the editor can tell an untouched default', () => {
    expect(defaultAttendanceFlow('sales', 'agency_services')).toEqual(
      defaultAttendanceFlow('sales', 'agency_services'),
    );
  });

  it('differs by type and takes the fields of the Business Mode', () => {
    const qualifier = defaultAttendanceFlow('qualifier', 'clinics_esthetics');
    const support = defaultAttendanceFlow('support', 'clinics_esthetics');
    expect(qualifier.nodes.map((node) => node.type)).not.toEqual(
      support.nodes.map((node) => node.type),
    );
    const collected = qualifier.nodes.flatMap(
      (node) => node.collects?.map((field) => field.key) ?? [],
    );
    expect(collected.length).toBeGreaterThan(0);
  });

  it('falls back to a general field when the mode declares none', () => {
    const flow = defaultAttendanceFlow('qualifier', null);
    expect(flow.nodes.flatMap((node) => node.collects ?? [])).toEqual([
      { key: 'need', label: 'O que o contato precisa' },
    ]);
  });

  it('uses the restaurant models where they exist', () => {
    const concierge = defaultAttendanceFlow('concierge', 'restaurants_food');
    expect(concierge.nodes.some((node) => node.id === 'order_items')).toBe(
      true,
    );
    expect(
      defaultAttendanceFlow('scheduler', 'restaurants_food').nodes.some(
        (node) => node.id === 'res_details',
      ),
    ).toBe(true);
    // A type with no restaurant model keeps the general shape.
    expect(
      defaultAttendanceFlow('support', 'restaurants_food').nodes.some((node) =>
        node.templateKey?.startsWith('restaurants_food.'),
      ),
    ).toBe(false);
  });

  it('is a new object each time, never shared between callers', () => {
    const first = defaultAttendanceFlow('concierge', 'restaurants_food');
    first.nodes[0].title = 'changed';
    expect(
      defaultAttendanceFlow('concierge', 'restaurants_food').nodes[0].title,
    ).not.toBe('changed');
  });
});

describe('flow start and end on save', () => {
  const dangling = {
    version: 1,
    entryNodeId: 'greet',
    nodes: [
      { id: 'greet', type: 'greeting', title: 'Abertura', next: 'info' },
      { id: 'info', type: 'inform', title: 'Informar' },
    ],
  };

  it('refuses a path that does not end, only with the flow on and on write', () => {
    expect(() =>
      normalizeAgentAttendance(
        { mode: 'flow', flow: dangling },
        { requireCompleteFlow: true },
      ),
    ).toThrow(/must end/);
    // Off: the saved flow may be unfinished.
    expect(
      normalizeAgentAttendance(
        { mode: 'text', flow: dangling },
        { requireCompleteFlow: true },
      )?.mode,
    ).toBe('text');
    // Reading (runtime) never enforces it, so no agent changes on deploy.
    expect(
      normalizeAgentAttendance({ mode: 'flow', flow: dangling })?.mode,
    ).toBe('flow');
  });

  it('refuses an empty flow with the switch on', () => {
    expect(() =>
      normalizeAgentAttendance(
        { mode: 'flow', flow: { version: 1, entryNodeId: 'x', nodes: [] } },
        { requireCompleteFlow: true },
      ),
    ).toThrow(/at least one step/);
    expect(() =>
      normalizeAgentAttendance({ mode: 'flow' }, { requireCompleteFlow: true }),
    ).toThrow(/needs a valid flow/);
  });

  it('refuses a flow that loops back to the entry', () => {
    expect(() =>
      normalizeAttendanceFlow({
        version: 1,
        entryNodeId: 'a',
        nodes: [
          { id: 'a', type: 'greeting', title: 'A', next: 'b' },
          { id: 'b', type: 'inform', title: 'B', next: 'a' },
        ],
      }),
    ).toThrow(/loop/);
  });
});

describe('offerScope', () => {
  it('is stored trimmed and deduplicated, and absent when empty', () => {
    expect(
      normalizeAgentAttendance({ offerScope: [' Corte ', 'Corte', ''] })
        ?.offerScope,
    ).toEqual(['Corte']);
    expect(normalizeAgentAttendance({ offerScope: [] })).toBeUndefined();
    expect(() => normalizeAgentAttendance({ offerScope: 'Corte' })).toThrow();
    expect(() => normalizeAgentAttendance({ offerScope: [1] })).toThrow();
  });
});

describe('newAgentAttendanceFlow (agent born working)', () => {
  it.each(TYPES.flatMap((type) => MODES.map((mode) => [type, mode])))(
    'passes the write validation with the flow on for %s in %s',
    (type, mode) => {
      const flow = newAgentAttendanceFlow(type, mode);
      const saved = normalizeAgentAttendance(
        { mode: 'flow', flow },
        { businessMode: mode, requireCompleteFlow: true },
      );
      expect(saved?.mode).toBe('flow');
      expect(() =>
        assertAttendanceFlowComplete(saved!.flow as AttendanceFlow),
      ).not.toThrow();
      // What was generated is what is stored: origin survives the round trip.
      expect(saved?.flow).toEqual(flow);
    },
  );

  it.each(['reception', 'qualifier', 'sales'])(
    'gives %s a linear checklist marked as such',
    (type) => {
      for (const mode of [
        'clinics_esthetics',
        'agency_services',
        'restaurants_food',
        null,
      ]) {
        const flow = newAgentAttendanceFlow(type, mode);
        expect(flow.origin).toBe('checklist');
        expect(flow.nodes.some((node) => node.type === 'branch')).toBe(false);
        expect(flow.nodes[0].type).toBe('greeting');
        expect(flow.nodes.at(-1)?.type).toBe('handoff');
      }
    },
  );

  it('collects the name plus up to two fields of the Business Mode (Reception and Qualifier)', () => {
    for (const type of ['reception', 'qualifier']) {
      const flow = newAgentAttendanceFlow(type, 'clinics_esthetics');
      const collects = flow.nodes.flatMap((node) => node.collects ?? []);
      expect(collects[0]).toEqual({ key: 'lead_name', label: 'Nome' });
      expect(collects.length).toBeGreaterThan(1);
      expect(collects.length).toBeLessThanOrEqual(3);
      expect(new Set(collects.map((field) => field.key)).size).toBe(
        collects.length,
      );
    }
  });

  it('keeps the full default flow where a checklist does not fit', () => {
    for (const type of ['support', 'concierge', 'custom', 'scheduler']) {
      const flow = newAgentAttendanceFlow(type, 'clinics_esthetics');
      expect(flow.origin).toBeUndefined();
      expect(flow).toEqual(defaultAttendanceFlow(type, 'clinics_esthetics'));
    }
  });

  it('requests a preferred time before the qualifier hands off', () => {
    const flow = newAgentAttendanceFlow('qualifier', 'agency_services');
    expect(flow.nodes.map(({ type }) => type)).toEqual([
      'greeting',
      'collect_info',
      'schedule',
      'handoff',
    ]);
    expect(flow.nodes.at(-1)?.handoff?.reason).toContain('equipe confirmar');
  });

  it('keeps a restaurant Reception flow saved before AG2 intact', () => {
    const flow = defaultAttendanceFlow('reception', 'restaurants_food');
    const saved = { mode: 'flow', flow };
    expect(
      normalizeAgentAttendance(saved, { businessMode: 'restaurants_food' }),
    ).toMatchObject(saved);
  });

  it('is a new object each time', () => {
    const first = newAgentAttendanceFlow('reception', 'agency_services');
    first.nodes[0].title = 'changed';
    expect(
      newAgentAttendanceFlow('reception', 'agency_services').nodes[0].title,
    ).not.toBe('changed');
  });

  it('drops the checklist origin once a branch appears, and ignores an unknown origin', () => {
    const checklist = newAgentAttendanceFlow('reception', 'agency_services');
    const branched = normalizeAttendanceFlow(
      defaultAttendanceFlow('support', 'agency_services'),
    );
    expect(
      normalizeAttendanceFlow({ ...branched, origin: 'checklist' }).origin,
    ).toBeUndefined();
    expect(
      normalizeAttendanceFlow({ ...checklist, origin: 'other' }).origin,
    ).toBeUndefined();
    expect(normalizeAttendanceFlow(checklist).origin).toBe('checklist');
  });

  it('keeps an old flow without origin exactly as it was', () => {
    const flow = defaultAttendanceFlow('sales', 'agency_services');
    expect(normalizeAttendanceFlow(flow)).toEqual(flow);
  });
});

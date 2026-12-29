import { compileAttendanceFlowBlock } from '../../inbox/runtime/agent-prompt-profile';
import { normalizeAttendanceFlow } from './agent-attendance.catalog';
import {
  allFlowCollects,
  conditionalFlowMoves,
  legalFlowMoves,
  requiredFlowFields,
} from './attendance-flow.graph';
import { verifyAttendanceFlow } from './attendance-flow.verify';

const raw = (alternative: unknown = { label: 'E-mail', key: 'email' }) => ({
  version: 1,
  entryNodeId: 'open',
  nodes: [
    { id: 'open', type: 'inform', title: 'Abrir', next: 'data' },
    {
      id: 'data',
      type: 'collect_info',
      title: 'Contato',
      next: 'pass',
      collects: [{ key: 'phone', label: 'Telefone', alternative }],
    },
    {
      id: 'pass',
      type: 'handoff',
      title: 'Passar',
      handoff: { reason: 'Pedido' },
    },
  ],
});
const flow = normalizeAttendanceFlow(raw());
const at = { nodeId: 'open', visited: [], turnsInNode: 1 };

describe('D12: "ou, se não der"', () => {
  it('keeps the alternative and makes a key from its label', () => {
    expect(flow.nodes[1].collects).toEqual([
      {
        key: 'phone',
        label: 'Telefone',
        alternative: { key: 'email', label: 'E-mail' },
      },
    ]);
    expect(
      normalizeAttendanceFlow(raw({ label: 'Rede social' })).nodes[1]
        .collects?.[0].alternative,
    ).toEqual({ key: 'rede_social', label: 'Rede social' });
    expect(
      normalizeAttendanceFlow(raw({ label: '' })).nodes[1].collects?.[0],
    ).not.toHaveProperty('alternative');
  });

  it('refuses an alternative that is the field itself or repeats', () => {
    expect(() =>
      normalizeAttendanceFlow(raw({ label: 'Telefone', key: 'phone' })),
    ).toThrow('another field');
  });

  it('lets either of the two fill the step', () => {
    const passes = (known: string[]) =>
      legalFlowMoves(flow, at, new Set(known)).some(
        (move) => move.nodeId === 'pass',
      );
    expect(passes(['phone'])).toBe(true);
    expect(passes(['email'])).toBe(true);
    expect(passes([])).toBe(false);
    expect(
      conditionalFlowMoves(flow, at).find((item) => item.move.nodeId === 'pass')
        ?.requires,
    ).toMatchObject([{ key: 'phone' }]);
  });

  it('makes the alternative extractable and requires only the field', () => {
    expect(allFlowCollects(flow).map((item) => item.key)).toEqual([
      'phone',
      'email',
    ]);
    expect(requiredFlowFields(flow, at)).toEqual(['phone']);
    expect(verifyAttendanceFlow(flow).ok).toBe(true);
  });

  it('tells the model to ask the first and fall back to the other', () => {
    const block = compileAttendanceFlowBlock(flow, at).join('\n');
    expect(block).toContain(
      'Telefone [phone] (ou, se não der: E-mail [email])',
    );
    expect(block).toContain('Um dos dois basta.');
  });
});

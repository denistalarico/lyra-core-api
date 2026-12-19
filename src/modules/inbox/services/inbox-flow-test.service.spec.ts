import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import type { RequestContext } from '../../../common/context/request-context.interface';
import {
  ATTENDANCE_FLOW_MODELS,
  type AttendanceFlow,
} from '../../leadflow-agents/catalog/attendance-flow.catalog';
import { FLOW_TEST_LIMITS } from '../flow-test/flow-test.limits';
import { InboxFlowTestService } from './inbox-flow-test.service';

const baseFlow = (): AttendanceFlow =>
  structuredClone(
    ATTENDANCE_FLOW_MODELS.find(
      (item) => item.key === 'restaurants_food.order_and_reservation',
    )!.flow,
  );

const ctx = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  userId: 'user-1',
} as RequestContext;
const AGENT = 'agent-1';

type State = {
  nodeId: string;
  branchId: string | null;
  visited: string[];
  turnsInNode: number;
  knownFields: string[];
  knownValues: Record<string, string>;
};

/**
 * A stand-in for the agent's side: it walks the real flow one step per reply
 * (choosing a branch by the label the contact names) and registers the fields
 * of the step the contact has just answered. `behave` bends it for the tests.
 */
function fakeAgent(
  flow: AttendanceFlow,
  behave: {
    stayAt?: string;
    forget?: string;
    handoffEarlyAt?: string;
    wrongBranch?: string;
  } = {},
) {
  return jest.fn(
    (
      _ctx: RequestContext,
      _agentId: string,
      dto: {
        messages: Array<{ from: string; text: string }>;
        flowState?: State;
      },
      options: { flowTest?: { scope: string } },
    ) => {
      expect(options.flowTest?.scope).toMatch(/^path-/);
      const previous = dto.flowState;
      const lastLead = dto.messages[dto.messages.length - 1].text;
      const byId = (id: string) => flow.nodes.find((n) => n.id === id)!;
      let nodeId: string;
      let branchId: string | null = null;
      if (!previous) nodeId = flow.entryNodeId;
      else {
        const here = byId(previous.nodeId);
        if (behave.stayAt === here.id) nodeId = here.id;
        else if (here.type === 'branch') {
          const branch =
            here.branches!.find((b) => b.label === behave.wrongBranch) ??
            here.branches!.find((b) => lastLead.includes(`"${b.label}"`)) ??
            here.branches![0];
          nodeId = branch.to;
          branchId = branch.id;
        } else nodeId = here.next as string;
      }
      const known = new Set(previous?.knownFields ?? []);
      if (previous)
        for (const collect of byId(previous.nodeId).collects ?? [])
          if (collect.key !== behave.forget) known.add(collect.key);
      const node = byId(nodeId);
      const state: State = {
        nodeId,
        branchId,
        visited: previous ? [...previous.visited, previous.nodeId] : [],
        turnsInNode: nodeId === previous?.nodeId ? previous.turnsInNode + 1 : 1,
        knownFields: [...known],
        knownValues: {},
      };
      return Promise.resolve({
        flow: { state },
        scope: { redirected: [] },
        disposition: { outOfScopeStreak: 0 },
        decision: {
          reply: `Resposta em ${nodeId}`,
          handoff: node.type === 'handoff' || behave.handoffEarlyAt === nodeId,
          flow: {
            node_id: nodeId,
            transition: node.type === 'handoff' ? 'handoff' : 'advance',
          },
        },
        attempts: [{ attempt: 0, outcome: 'valid' }],
        usage: { estimatedCostUsd: 0.01 },
      });
    },
  );
}

function build(
  flow: AttendanceFlow,
  simulate: jest.Mock,
  quota: {
    messages?: number;
    runs?: number;
    calls?: number;
    usd?: string;
  } = {},
  mode: 'flow' | 'text' = 'flow',
) {
  const agent = {
    id: AGENT,
    name: 'Lia',
    type: 'sales',
    businessModeKey: 'restaurants_food',
    behaviorConfig: {},
    metadata: {},
  };
  const attendance = { version: 2, mode, flow };
  const dataSource = {
    query: jest.fn((sql: string) => {
      if (sql.includes('count(DISTINCT'))
        return Promise.resolve([{ total: quota.runs ?? 0 }]);
      if (sql.includes('COALESCE(sum('))
        return Promise.resolve([
          { calls: quota.calls ?? 0, usd: quota.usd ?? '0' },
        ]);
      return Promise.resolve([{ total: quota.messages ?? 0 }]);
    }),
  };
  const subject = jest.fn().mockResolvedValue({
    agent,
    settings: {
      businessModeKey: 'restaurants_food',
      companyContextPublishedHash: 'h',
      businessModeTemplateId: null,
    },
    contract: {
      agentIdentity: { name: 'Lia', type: 'sales' },
      behavior: { attendance },
      safetyRules: [],
    },
  });
  const service = new InboxFlowTestService(
    dataSource as never,
    { getSimulationSubject: subject } as never,
    { simulate } as never,
  );
  return { service, dataSource, subject };
}

async function finished(service: InboxFlowTestService, runId: string) {
  for (let i = 0; i < 200; i += 1) {
    const run = service.getRun(ctx, AGENT, runId);
    if (run.status === 'done') return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('run did not finish');
}

async function runAll(service: InboxFlowTestService) {
  const started = await service.startRun(ctx, AGENT);
  if (started.status === 'blocked') throw new Error('blocked');
  return finished(service, started.run.id);
}

describe('InboxFlowTestService', () => {
  describe('overview', () => {
    it('verifies for free and reports the allowances', async () => {
      const simulate = jest.fn();
      const { service } = build(baseFlow(), simulate, {
        messages: 10,
        runs: 1,
        calls: 7,
        usd: '0.35',
      });
      const result = await service.overview(ctx, AGENT);
      expect(result.verification?.ok).toBe(true);
      expect(result.verification?.paths).toHaveLength(3);
      expect(result.quota.messages).toEqual({
        used: 10,
        limit: FLOW_TEST_LIMITS.messagesPerAgentPerDay,
        remaining: FLOW_TEST_LIMITS.messagesPerAgentPerDay - 10,
      });
      expect(result.quota.runs.remaining).toBe(
        FLOW_TEST_LIMITS.runsPerAgentPerDay - 1,
      );
      expect(result.quota.workspace.usd).toEqual({
        used: 0.35,
        limit: FLOW_TEST_LIMITS.usdPerTenantPerDay,
      });
      expect(simulate).not.toHaveBeenCalled();
    });
  });

  describe('message (chat)', () => {
    it('simulates as a flow test and returns what is left', async () => {
      const simulate = jest
        .fn()
        .mockResolvedValue({ decision: { reply: 'Oi' } });
      const { service } = build(baseFlow(), simulate);
      const result = await service.message(ctx, AGENT, {
        messages: [{ from: 'lead', text: 'Oi' }],
      });
      expect(simulate).toHaveBeenCalledWith(ctx, AGENT, expect.anything(), {
        flowTest: { scope: 'msg' },
      });
      expect(result.quota.messages.limit).toBe(
        FLOW_TEST_LIMITS.messagesPerAgentPerDay,
      );
    });

    it('refuses with 429 once the agent used its messages of the day', async () => {
      const simulate = jest.fn();
      const { service } = build(baseFlow(), simulate, {
        messages: FLOW_TEST_LIMITS.messagesPerAgentPerDay,
      });
      const error = await service
        .message(ctx, AGENT, { messages: [{ from: 'lead', text: 'Oi' }] })
        .catch((e) => e as HttpException);
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(429);
      expect((error as HttpException).getResponse()).toMatchObject({
        code: 'flow_test_messages_exhausted',
      });
      expect(simulate).not.toHaveBeenCalled();
    });

    it('turns the workspace ceiling into a 429, not a provider failure', async () => {
      const simulate = jest.fn().mockRejectedValue(
        new ServiceUnavailableException({
          message: 'x',
          code: 'provider_call_limit_exhausted',
        }),
      );
      const { service } = build(baseFlow(), simulate);
      const error = await service
        .message(ctx, AGENT, { messages: [{ from: 'lead', text: 'Oi' }] })
        .catch((e) => e as HttpException);
      expect((error as HttpException).getStatus()).toBe(429);
      expect((error as HttpException).getResponse()).toMatchObject({
        code: 'flow_test_workspace_exhausted',
      });
    });
  });

  describe('all paths', () => {
    it('walks every path to its end and reports each one', async () => {
      const flow = baseFlow();
      const simulate = fakeAgent(flow);
      const { service } = build(flow, simulate);
      const run = await runAll(service);
      expect(run.paths.map((p) => [p.label, p.status, p.reached])).toEqual([
        ['Pedido', 'passed', 'handoff'],
        ['Reserva', 'passed', 'handoff'],
        ['Dúvida', 'passed', 'end'],
      ]);
      expect(run.summary).toEqual({ passed: 3, failed: 0 });
      expect(run.limited).toBe(false);
      expect(run.calls).toBe(simulate.mock.calls.length);
      expect(run.costUsd).toBeCloseTo(simulate.mock.calls.length * 0.01, 6);
      const order = run.paths[0];
      expect(order.trace[0].lead).toBe('Olá, tudo bem?');
      expect(order.trace.map((t) => t.nodeId).slice(-1)).toEqual([
        'order_handoff',
      ]);
      // The script gave the delivery data the path needs.
      expect(order.trace.map((t) => t.lead).join(' ')).toContain('Entrega');
      // The scripted contact is not a model: tests never ask the provider for it.
      for (const call of simulate.mock.calls) {
        expect(call[2]).toMatchObject({
          dispositionMode: 'off',
          inboundMode: 'off',
        });
      }
    });

    it('does not repeat a run of an unchanged flow, and runs again after an edit', async () => {
      const flow = baseFlow();
      const simulate = fakeAgent(flow);
      const { service } = build(flow, simulate);
      const first = await runAll(service);
      const calls = simulate.mock.calls.length;
      const again = await service.startRun(ctx, AGENT);
      expect(again).toMatchObject({
        status: 'done',
        run: { id: first.id, cached: true },
      });
      expect(simulate.mock.calls.length).toBe(calls);

      const edited = baseFlow();
      edited.nodes.find((n) => n.id === 'info')!.instruction = 'Outra.';
      const { service: other } = build(edited, fakeAgent(edited));
      const hashA = (first as { flowHash: string }).flowHash;
      const hashB = (await runAll(other)).flowHash;
      expect(hashB).not.toBe(hashA);
    });

    it('answers a second start with the run already going', async () => {
      const flow = baseFlow();
      const simulate = fakeAgent(flow);
      const { service } = build(flow, simulate);
      const a = await service.startRun(ctx, AGENT);
      const b = await service.startRun(ctx, AGENT);
      expect(b).toMatchObject({
        status: 'running',
        run: { id: (a as { run: { id: string } }).run.id },
      });
      await finished(service, (a as { run: { id: string } }).run.id);
    });

    it('reports a step it could not get past', async () => {
      const flow = baseFlow();
      const { service } = build(
        flow,
        fakeAgent(flow, { stayAt: 'order_items' }),
      );
      const order = (await runAll(service)).paths[0];
      expect(order.status).toBe('failed');
      expect(order.problems).toContainEqual({
        code: 'stuck',
        nodeId: 'order_items',
      });
      expect(order.reached).toBeNull();
    });

    it('reports the fields the agent never registered', async () => {
      const flow = baseFlow();
      const { service } = build(
        flow,
        fakeAgent(flow, { forget: 'deliveryAddress' }),
      );
      const order = (await runAll(service)).paths[0];
      expect(order.status).toBe('failed');
      expect(order.reached).toBe('handoff');
      expect(order.missingFields).toEqual(['deliveryAddress']);
      expect(order.problems).toContainEqual({
        code: 'missing_fields',
        fields: ['deliveryAddress'],
      });
    });

    it('reports a handoff in the middle and a path the agent left', async () => {
      const flow = baseFlow();
      const early = build(
        flow,
        fakeAgent(flow, { handoffEarlyAt: 'order_custom' }),
      );
      const order = (await runAll(early.service)).paths[0];
      expect(order.problems).toContainEqual({
        code: 'early_handoff',
        nodeId: 'order_custom',
      });
      // The agent picks the question branch while the script asked for the order.
      const wrong = build(flow, fakeAgent(flow, { wrongBranch: 'Dúvida' }));
      const run = await runAll(wrong.service);
      expect(run.paths[0].problems[0]).toMatchObject({ code: 'diverged' });
    });

    it('reports a decision the server rejected twice, and a flow that is not running', async () => {
      const flow = baseFlow();
      const rejected = build(
        flow,
        jest.fn().mockResolvedValue({
          flow: { state: null },
          scope: { redirected: [] },
          disposition: { outOfScopeStreak: 0 },
          decision: null,
          attempts: [
            {
              attempt: 0,
              outcome: 'rejected',
              reason: 'decision_flow_invalid_node',
            },
            {
              attempt: 1,
              outcome: 'rejected',
              reason: 'decision_flow_invalid_node',
            },
          ],
          usage: null,
        }),
      );
      const run = await runAll(rejected.service);
      expect(run.paths[0].problems).toEqual([
        { code: 'decision_rejected', detail: 'decision_flow_invalid_node' },
      ]);
      expect(run.calls).toBe(2 * run.paths.length);
    });

    it('stops at the workspace ceiling, marks the run limited and does not cache it', async () => {
      const flow = baseFlow();
      const simulate = jest.fn().mockRejectedValue(
        new ServiceUnavailableException({
          message: 'x',
          code: 'provider_budget_exhausted',
        }),
      );
      const { service } = build(flow, simulate);
      const run = await runAll(service);
      expect(run.limited).toBe(true);
      expect(run.paths.every((p) => p.status === 'failed')).toBe(true);
      expect(run.paths[0].problems[0].code).toBe('quota_exhausted');
      const again = await service.startRun(ctx, AGENT);
      expect(again.status).toBe('running');
      await finished(service, (again as { run: { id: string } }).run.id);
    });

    it('refuses with 429 after the agent ran its tests of the day', async () => {
      const simulate = jest.fn();
      const { service } = build(baseFlow(), simulate, {
        runs: FLOW_TEST_LIMITS.runsPerAgentPerDay,
      });
      const error = await service
        .startRun(ctx, AGENT)
        .catch((e) => e as HttpException);
      expect((error as HttpException).getStatus()).toBe(429);
      expect((error as HttpException).getResponse()).toMatchObject({
        code: 'flow_test_runs_exhausted',
      });
      expect(simulate).not.toHaveBeenCalled();
    });

    it('spends nothing on a flow with errors', async () => {
      const flow = baseFlow();
      // `info` becomes a dead end (the stored flow still reads: no orphan step).
      delete flow.nodes.find((n) => n.id === 'info')!.next;
      flow.nodes = flow.nodes.filter((n) => n.id !== 'bye');
      const simulate = jest.fn();
      const { service } = build(flow, simulate);
      const result = await service.startRun(ctx, AGENT);
      expect(result.status).toBe('blocked');
      expect(
        (result as { verification: { errors: Array<{ code: string }> } })
          .verification.errors[0].code,
      ).toBe('node_without_next');
      expect(simulate).not.toHaveBeenCalled();
    });

    it('asks for the Fluxo mode, and keeps a run to its own agent and workspace', async () => {
      const flow = baseFlow();
      const off = build(flow, jest.fn(), {}, 'text');
      await expect(off.service.startRun(ctx, AGENT)).rejects.toThrow(
        /modo Fluxo/,
      );
      const { service } = build(flow, fakeAgent(flow));
      const run = await runAll(service);
      expect(() =>
        service.getRun(
          { ...ctx, tenantId: 'tenant-2' } as RequestContext,
          AGENT,
          run.id,
        ),
      ).toThrow('Teste não encontrado.');
      expect(() => service.getRun(ctx, 'agent-2', run.id)).toThrow(
        'Teste não encontrado.',
      );
    });
  });
});

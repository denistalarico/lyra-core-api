import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import {
  attendanceFlowPaths,
  verifyAttendanceFlow,
  type FlowPath,
} from '../../leadflow-agents/catalog/attendance-flow.verify';
import {
  registeredOffers,
  scopeCompanyContext,
} from '../../leadflow-agents/catalog/agent-attendance.catalog';
import type { AttendanceFlow } from '../../leadflow-agents/catalog/attendance-flow.catalog';
import { flowNodeById } from '../../leadflow-agents/catalog/attendance-flow.graph';
import { LeadFlowAgentService } from '../../leadflow-agents/services/leadflow-agent.service';
import type { SimulateAgentDecisionDto } from '../dto/simulate-agent-decision.dto';
import {
  catalogFieldsOf,
  contactMessageAt,
  OPENING_MESSAGE,
  pathAssumptions,
  requiredPathFields,
} from '../flow-test/flow-test.contact';
import {
  FLOW_TEST_KEY_PREFIX,
  FLOW_TEST_LIMITS,
} from '../flow-test/flow-test.limits';
import { agentPromptProfileFrom } from '../runtime/agent-prompt-profile';
import { InboxAgentSimulationService } from './inbox-agent-simulation.service';

export type FlowTestProblemCode =
  | 'decision_rejected'
  | 'flow_inactive'
  | 'diverged'
  | 'early_handoff'
  | 'stuck'
  | 'turn_limit'
  | 'missing_fields'
  | 'quota_exhausted'
  | 'provider_error';

export type FlowTestProblem = {
  code: FlowTestProblemCode;
  nodeId?: string;
  fields?: string[];
  detail?: string;
};

export type FlowTestTurn = {
  turn: number;
  lead: string;
  reply: string | null;
  nodeId: string | null;
  transition: string | null;
  knownFields: string[];
};

export type FlowTestPathResult = {
  pathId: string;
  label: string;
  status: 'pending' | 'running' | 'passed' | 'failed';
  reached: 'handoff' | 'end' | null;
  turns: number;
  problems: FlowTestProblem[];
  /** Fields the path needs that the agent never registered. */
  missingFields: string[];
  trace: FlowTestTurn[];
};

export type FlowTestRun = {
  id: string;
  agentId: string;
  status: 'running' | 'done';
  startedAt: string;
  finishedAt: string | null;
  flowHash: string;
  /** True when this is an earlier run of the very same agent and flow. */
  cached: boolean;
  /** A platform ceiling stopped some path: run again tomorrow. */
  limited: boolean;
  calls: number;
  costUsd: number;
  summary: { passed: number; failed: number } | null;
  paths: FlowTestPathResult[];
};

/** The slice of a simulation response the scripted contact reads. */
type Turn = {
  flow?: {
    state: {
      nodeId: string;
      branchId?: string | null;
      visited: string[];
      turnsInNode: number;
      knownFields: string[];
      knownValues: Record<string, string>;
    } | null;
  };
  scope: { redirected: string[] };
  disposition: { outOfScopeStreak: number };
  decision: {
    reply: string | null;
    handoff: boolean;
    flow?: { transition: string } | null;
  } | null;
  attempts: Array<{ outcome: string; reason?: string }>;
  usage: { estimatedCostUsd?: number } | null;
};

const TENANT_LIMIT_CODES = new Set([
  'provider_call_limit_exhausted',
  'provider_budget_exhausted',
]);
const MAX_KEPT_RUNS = 30;

function tooMany(message: string, code: string) {
  return new HttpException({ message, code }, HttpStatus.TOO_MANY_REQUESTS);
}

/**
 * "Testar fluxo": the free static check, a chat that simulates the agent side
 * of one message at a time, and "todos os caminhos" — a scripted contact walks
 * every path of the flow against the agent's real decision. The model is only
 * called for the agent; the contact is a script. Every call is a simulation: no
 * message, conversation or handoff exists, and the ledger rows carry the
 * `flow_test:` key, so the cost is the platform's and never reaches the live
 * budget (`flow-test.limits.ts`). Quotas are read from that same ledger.
 */
@Injectable()
export class InboxFlowTestService {
  private readonly runs = new Map<string, FlowTestRun>();
  /** Who a run belongs to (`tenant:workspace:agent`), kept apart from its view. */
  private readonly owners = new Map<string, string>();
  private readonly activeRuns = new Map<string, string>();
  private readonly cache = new Map<string, { at: number; runId: string }>();

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly agents: LeadFlowAgentService,
    private readonly simulation: InboxAgentSimulationService,
  ) {}

  /** "Antes de ativar": the static verification and what is left of today's quotas. */
  async overview(ctx: RequestContext, agentId: string) {
    const subject = await this.subject(ctx, agentId);
    return {
      flow: {
        present: Boolean(subject.flow),
        mode: subject.mode,
      },
      verification: subject.flow
        ? verifyAttendanceFlow(subject.flow, subject.businessMode)
        : null,
      quota: await this.quota(ctx, agentId),
    };
  }

  /** One chat message of "Testar fluxo": a simulation counted as a flow test. */
  async message(
    ctx: RequestContext,
    agentId: string,
    dto: SimulateAgentDecisionDto,
  ) {
    await this.subject(ctx, agentId);
    const before = await this.quota(ctx, agentId);
    if (before.messages.remaining <= 0)
      throw tooMany(
        `Limite de ${before.messages.limit} mensagens de teste por dia para este agente. Tente amanhã.`,
        'flow_test_messages_exhausted',
      );
    try {
      const result = await this.simulation.simulate(ctx, agentId, dto, {
        flowTest: { scope: 'msg' },
      });
      return { ...result, quota: await this.quota(ctx, agentId) };
    } catch (error) {
      throw this.asQuotaError(error);
    }
  }

  /**
   * Starts "testar todos os caminhos" and returns at once: the run takes longer
   * than a request may. An unchanged agent and flow answer from the last run;
   * a flow with errors is not run at all (nothing to spend on a broken flow).
   */
  async startRun(ctx: RequestContext, agentId: string) {
    const subject = await this.subject(ctx, agentId);
    if (!subject.flow)
      throw new BadRequestException(
        'Este agente não tem um fluxo de atendimento.',
      );
    const verification = verifyAttendanceFlow(
      subject.flow,
      subject.businessMode,
    );
    if (!verification.ok) return { status: 'blocked' as const, verification };
    if (subject.mode !== 'flow')
      throw new BadRequestException(
        'Ligue o modo Fluxo do agente para testar os caminhos.',
      );

    const owner = `${ctx.tenantId}:${ctx.workspaceId}:${agentId}`;
    const running = this.activeRuns.get(owner);
    if (running && this.runs.has(running))
      return { status: 'running' as const, run: this.view(running) };

    const flowHash = createHash('sha256')
      .update(
        JSON.stringify({
          flow: subject.flow,
          businessMode: subject.businessMode,
          type: subject.agent.type,
          contract: subject.contract,
          companyContext: subject.settings?.companyContextPublishedHash ?? null,
          template: subject.settings?.businessModeTemplateId ?? null,
        }),
      )
      .digest('hex')
      .slice(0, 32);
    const cached = this.cache.get(`${owner}:${flowHash}`);
    if (
      cached &&
      Date.now() - cached.at < FLOW_TEST_LIMITS.cacheTtlMs &&
      this.runs.has(cached.runId)
    )
      return {
        status: 'done' as const,
        run: { ...this.view(cached.runId), cached: true },
      };

    const quota = await this.quota(ctx, agentId);
    if (quota.runs.remaining <= 0)
      throw tooMany(
        `Limite de ${quota.runs.limit} testes de todos os caminhos por dia para este agente. Tente amanhã.`,
        'flow_test_runs_exhausted',
      );

    const paths = attendanceFlowPaths(subject.flow);
    const run: FlowTestRun = {
      id: randomUUID().replace(/-/g, '').slice(0, 16),
      agentId,
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      flowHash,
      cached: false,
      limited: false,
      calls: 0,
      costUsd: 0,
      summary: null,
      paths: paths.map((path) => ({
        pathId: path.id,
        label: path.label,
        status: 'pending',
        reached: null,
        turns: 0,
        problems: [],
        missingFields: [],
        trace: [],
      })),
    };
    this.remember(run, owner);
    this.activeRuns.set(owner, run.id);
    void this.execute(
      ctx,
      run,
      subject.flow,
      paths,
      subject.businessMode,
      subject.offers,
    )
      .catch(() => {
        run.limited = true;
      })
      .finally(() => {
        // A path an unexpected error left half done did not pass.
        for (const item of run.paths)
          if (item.status === 'pending' || item.status === 'running') {
            item.status = 'failed';
            item.problems.push({ code: 'provider_error', detail: 'aborted' });
          }
        run.status = 'done';
        run.finishedAt = new Date().toISOString();
        run.summary = {
          passed: run.paths.filter((item) => item.status === 'passed').length,
          failed: run.paths.filter((item) => item.status !== 'passed').length,
        };
        this.activeRuns.delete(owner);
        // A run a ceiling cut short says nothing about the flow: not reusable.
        const reusable =
          !run.limited &&
          run.paths.every(
            (item) =>
              !item.problems.some(
                (problem) => problem.code === 'provider_error',
              ),
          );
        if (reusable)
          this.cache.set(`${owner}:${flowHash}`, {
            at: Date.now(),
            runId: run.id,
          });
      });
    return { status: 'running' as const, run: this.view(run.id) };
  }

  getRun(ctx: RequestContext, agentId: string, runId: string) {
    if (
      !this.runs.has(runId) ||
      this.owners.get(runId) !== `${ctx.tenantId}:${ctx.workspaceId}:${agentId}`
    )
      throw new NotFoundException('Teste não encontrado.');
    return this.view(runId);
  }

  /** What is left of today's allowances (read from the ledger). */
  async quota(ctx: RequestContext, agentId: string) {
    const [messages, runs, tenant] = await Promise.all([
      this.count(
        `SELECT count(*)::int AS total FROM inbox_provider_usage_ledger
          WHERE tenant_id = $1 AND workspace_id = $2
            AND created_at >= date_trunc('day', now())
            AND split_part(idempotency_key, ':', 1) = 'flow_test'
            AND split_part(idempotency_key, ':', 2) = $3
            AND split_part(idempotency_key, ':', 3) = 'msg'
            AND idempotency_key NOT LIKE '%:repair'`,
        [ctx.tenantId, ctx.workspaceId, agentId],
      ),
      this.count(
        `SELECT count(DISTINCT split_part(idempotency_key, ':', 3))::int AS total
           FROM inbox_provider_usage_ledger
          WHERE tenant_id = $1 AND workspace_id = $2
            AND created_at >= date_trunc('day', now())
            AND split_part(idempotency_key, ':', 1) = 'flow_test'
            AND split_part(idempotency_key, ':', 2) = $3
            AND split_part(idempotency_key, ':', 3) LIKE 'path-%'`,
        [ctx.tenantId, ctx.workspaceId, agentId],
      ),
      this.dataSource.query<Array<{ calls: number; usd: string }>>(
        `SELECT count(*)::int AS calls,
                COALESCE(sum(COALESCE(estimated_cost_usd, reserved_cost_usd)), 0)::text AS usd
           FROM inbox_provider_usage_ledger
          WHERE tenant_id = $1 AND workspace_id = $2
            AND created_at >= date_trunc('day', now())
            AND left(idempotency_key, ${FLOW_TEST_KEY_PREFIX.length}) = '${FLOW_TEST_KEY_PREFIX}'`,
        [ctx.tenantId, ctx.workspaceId],
      ),
    ]);
    const limited = (used: number, limit: number) => ({
      used,
      limit,
      remaining: Math.max(limit - used, 0),
    });
    return {
      messages: limited(messages, FLOW_TEST_LIMITS.messagesPerAgentPerDay),
      runs: limited(runs, FLOW_TEST_LIMITS.runsPerAgentPerDay),
      workspace: {
        calls: limited(
          Number(tenant[0]?.calls ?? 0),
          FLOW_TEST_LIMITS.callsPerTenantPerDay,
        ),
        usd: {
          used: Number(tenant[0]?.usd ?? 0),
          limit: FLOW_TEST_LIMITS.usdPerTenantPerDay,
        },
      },
    };
  }

  private async count(sql: string, params: unknown[]): Promise<number> {
    const rows: Array<{ total: number }> = await this.dataSource.query(
      sql,
      params,
    );
    return Number(rows[0]?.total ?? 0);
  }

  private async subject(ctx: RequestContext, agentId: string) {
    if (!ctx.workspaceId)
      throw new BadRequestException('Workspace context is required.');
    const { agent, settings, contract } =
      await this.agents.getSimulationSubject(ctx, agentId);
    const attendance = agentPromptProfileFrom({
      snapshot: contract,
      agent,
    }).attendance;
    return {
      agent,
      settings,
      contract,
      flow: attendance?.flow ?? null,
      mode: attendance?.mode ?? 'text',
      // What the agent can be told to pick from (the contact answers with one).
      offers: registeredOffers(
        scopeCompanyContext(
          settings?.companyContextPublished ?? {},
          attendance,
        ),
      ),
      businessMode: settings?.businessModeKey ?? agent.businessModeKey ?? null,
    };
  }

  private asQuotaError(error: unknown): unknown {
    const code = (
      error instanceof HttpException
        ? (error.getResponse() as { code?: string })
        : null
    )?.code;
    return code && TENANT_LIMIT_CODES.has(code)
      ? tooMany(
          'O limite diário de testes deste workspace foi atingido. Tente amanhã.',
          'flow_test_workspace_exhausted',
        )
      : error;
  }

  private remember(run: FlowTestRun, owner: string) {
    this.runs.set(run.id, run);
    this.owners.set(run.id, owner);
    for (const [id, item] of this.runs) {
      if (this.runs.size <= MAX_KEPT_RUNS) break;
      if (item.status === 'done') {
        this.runs.delete(id);
        this.owners.delete(id);
      }
    }
  }

  private view(runId: string): FlowTestRun {
    return this.runs.get(runId) as FlowTestRun;
  }

  private async execute(
    ctx: RequestContext,
    run: FlowTestRun,
    flow: AttendanceFlow,
    paths: FlowPath[],
    businessMode: string | null,
    offers: string[],
  ) {
    const queue = paths.map((path, index) => ({ path, index }));
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift())
        await this.runPath(
          ctx,
          run,
          flow,
          next.path,
          run.paths[next.index],
          businessMode,
          offers,
        );
    };
    await Promise.all(
      Array.from(
        { length: Math.min(FLOW_TEST_LIMITS.parallelPaths, paths.length) },
        worker,
      ),
    );
  }

  /** One path: the scripted contact answers until the agent reaches the last step. */
  private async runPath(
    ctx: RequestContext,
    run: FlowTestRun,
    flow: AttendanceFlow,
    path: FlowPath,
    result: FlowTestPathResult,
    businessMode: string | null,
    offers: string[],
  ) {
    result.status = 'running';
    const catalog = catalogFieldsOf(businessMode);
    const assumed = pathAssumptions(flow, path, catalog);
    const required = requiredPathFields(flow, path, assumed);
    const lastId = path.nodeIds[path.nodeIds.length - 1];
    const messages: SimulateAgentDecisionDto['messages'] = [];
    let flowState: SimulateAgentDecisionDto['flowState'];
    let scopeRedirected: string[] = [];
    let outOfScopeStreak = 0;
    let lead: string | null = OPENING_MESSAGE;
    let known: string[] = [];
    let sameNode = 0;
    let lastNode: string | null = null;
    const fail = (problem: FlowTestProblem) => result.problems.push(problem);

    for (
      let turn = 1;
      lead && turn <= FLOW_TEST_LIMITS.maxTurnsPerPath;
      turn += 1
    ) {
      messages.push({ from: 'lead', text: lead });
      let answer: Turn;
      try {
        answer = (await this.simulation.simulate(
          ctx,
          run.agentId,
          {
            messages,
            leadName: 'Maria Souza',
            // The demanding case: no phone given by the channel.
            channelType: 'webchat',
            flowState,
            scopeRedirected,
            outOfScopeStreak,
            // The test is about the flow: no close or message filter of its own.
            dispositionMode: 'off',
            inboundMode: 'off',
            inboundScreening: false,
          },
          { flowTest: { scope: `path-${run.id}` } },
        )) as unknown as Turn;
      } catch (error) {
        const code = (
          error instanceof HttpException
            ? (error.getResponse() as { code?: string })
            : null
        )?.code;
        if (code && TENANT_LIMIT_CODES.has(code)) {
          run.limited = true;
          fail({ code: 'quota_exhausted', detail: code });
        } else
          fail({
            code: 'provider_error',
            detail: code ?? (error instanceof Error ? error.message : 'error'),
          });
        break;
      }
      result.turns = turn;
      run.calls += answer.attempts.filter(
        (attempt) => attempt.outcome !== 'forced_handoff',
      ).length;
      run.costUsd =
        Math.round(
          (run.costUsd + (answer.usage?.estimatedCostUsd ?? 0)) * 1e6,
        ) / 1e6;

      const state = answer.flow?.state ?? null;
      const trace: FlowTestTurn = {
        turn,
        lead,
        reply: answer.decision?.reply ?? null,
        nodeId: state?.nodeId ?? null,
        transition: answer.decision?.flow?.transition ?? null,
        knownFields: state?.knownFields ?? known,
      };
      result.trace.push(trace);
      if (!answer.decision) {
        fail({
          code: 'decision_rejected',
          detail: answer.attempts.find((item) => item.reason)?.reason,
        });
        break;
      }
      if (!answer.flow || !state) {
        fail({ code: 'flow_inactive' });
        break;
      }
      known = state.knownFields;
      flowState = state;
      scopeRedirected = answer.scope.redirected;
      outOfScopeStreak = answer.disposition.outOfScopeStreak;
      messages.push({
        from: 'agent',
        text: answer.decision.reply?.trim() || '(sem resposta)',
      });

      if (state.nodeId === lastId) {
        result.reached = path.endsIn;
        break;
      }
      if (!path.nodeIds.includes(state.nodeId)) {
        fail({ code: 'diverged', nodeId: state.nodeId });
        break;
      }
      if (answer.decision.handoff) {
        fail({ code: 'early_handoff', nodeId: state.nodeId });
        break;
      }
      sameNode = state.nodeId === lastNode ? sameNode + 1 : 1;
      lastNode = state.nodeId;
      if (sameNode >= 3) {
        fail({ code: 'stuck', nodeId: state.nodeId });
        break;
      }
      lead = contactMessageAt(
        flow,
        path,
        flowNodeById(flow, state.nodeId) as NonNullable<
          ReturnType<typeof flowNodeById>
        >,
        {
          catalog,
          assumed,
          known: new Set(known),
          required: new Set(required),
          offers,
          repeat: sameNode - 1,
        },
      );
      if (!lead) break;
    }

    if (!result.reached && !result.problems.length)
      fail({ code: 'turn_limit', nodeId: lastNode ?? undefined });
    if (result.reached) {
      result.missingFields = required.filter((key) => !known.includes(key));
      if (result.missingFields.length)
        fail({ code: 'missing_fields', fields: result.missingFields });
    }
    result.status =
      result.reached && !result.problems.length ? 'passed' : 'failed';
  }
}

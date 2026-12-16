/**
 * F6: runs the evaluation scenarios through the real simulation service (same
 * prompt, schema, validation and repair as the runtime) with everything around
 * the model replaced by memory: no database, no API, no tenant data.
 */
import type { DataSource } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import type { LeadFlowAgentService } from '../../leadflow-agents/services/leadflow-agent.service';
import { LEADFLOW_BUSINESS_MODE_TEMPLATES } from '../../leadflow-settings/catalog/business-mode-templates.catalog';
import {
  AgentDecisionPromptBuilder,
  AgentDecisionV1Service,
  type BusinessModeActionPlanner,
} from '../runtime/agent-decision-v1.service';
import { ConversationPlaybookStateService } from '../runtime/conversation-playbook-state.service';
import {
  estimateProviderCost,
  type InboxBudgetReservation,
  type InboxProviderBudgetService,
} from '../runtime/inbox-provider-budget.service';
import type { InboxProviderService } from '../runtime/inbox-provider.service';
import type {
  AgentDecisionV1,
  InboxProviderUsage,
} from '../runtime/inbox-runtime.contracts';
import { InboxAgentSimulationService } from '../services/inbox-agent-simulation.service';
import { evalCompanyContext, type EvalScenario } from './agent-eval-scenarios';

export type EvalCall = {
  costUsd: number;
  latencyMs: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
};

export type EvalStatus =
  | 'valid_first'
  | 'repaired'
  | 'forced_handoff'
  | 'rejected'
  | 'error';

export type EvalRun = {
  scenarioId: string;
  model: string;
  category: string;
  businessMode: string;
  status: EvalStatus;
  error?: string;
  rejectionReasons: string[];
  reply: string | null;
  summary: string | null;
  questions: number;
  /** Suspected claims that nothing in the context supports (heuristic). */
  claims: string[];
  checks: Record<string, boolean>;
  calls: EvalCall[];
};

/** The provider's usage ledger, kept in memory and grouped by workspace. */
export class MemoryLedger {
  private readonly calls = new Map<string, EvalCall[]>();
  private readonly noOverrides = {
    decisionInputUsdPerMillion: null,
    decisionCachedInputUsdPerMillion: null,
    decisionOutputUsdPerMillion: null,
    transcriptionUsdPerMinute: null,
  };
  spentUsd = 0;

  asBudget(): InboxProviderBudgetService {
    return {
      reserve: (input: { workspaceId: string }) =>
        Promise.resolve({
          id: input.workspaceId,
          operation: 'decision',
          reservedCostUsd: 0,
        }),
      succeed: (
        reservation: InboxBudgetReservation,
        input: {
          model: string;
          usage: InboxProviderUsage;
          latencyMs: number;
        },
      ) => Promise.resolve(this.record(reservation.id, input)),
      fail: (
        reservation: InboxBudgetReservation,
        input: {
          model: string;
          usage?: InboxProviderUsage;
          latencyMs: number;
        },
      ) => {
        this.record(reservation.id, input);
        return Promise.resolve();
      },
    } as unknown as InboxProviderBudgetService;
  }

  take(workspaceId: string): EvalCall[] {
    return this.calls.get(workspaceId) ?? [];
  }

  private record(
    workspaceId: string,
    input: { model: string; usage?: InboxProviderUsage; latencyMs: number },
  ): number {
    const usage = input.usage ?? {};
    const costUsd = estimateProviderCost(
      'decision',
      input.model,
      usage,
      0,
      this.noOverrides,
    );
    this.spentUsd += costUsd;
    this.calls.set(workspaceId, [
      ...this.take(workspaceId),
      {
        costUsd,
        latencyMs: input.latencyMs,
        inputTokens: usage.inputTokens ?? 0,
        cachedInputTokens: usage.cachedInputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
      },
    ]);
    return costUsd;
  }
}

function simulationFor(
  scenario: EvalScenario,
  provider: InboxProviderService,
): InboxAgentSimulationService {
  const catalog = LEADFLOW_BUSINESS_MODE_TEMPLATES.find(
    (item) => String(item.key) === scenario.businessMode,
  );
  if (!catalog) throw new Error(`Unknown mode ${scenario.businessMode}.`);
  const template = { ...catalog, id: 'eval-template' };
  const query = {
    where: () => query,
    andWhere: () => query,
    getOne: () => Promise.resolve(template),
  };
  const dataSource = {
    getRepository: () => ({
      createQueryBuilder: () => query,
      find: () => Promise.resolve([]),
      findOne: () => Promise.resolve(null),
    }),
  } as unknown as DataSource;
  const context = evalCompanyContext(scenario.businessMode);
  const agents = {
    getSimulationSubject: () =>
      Promise.resolve({
        agent: {
          id: 'eval-agent',
          name: 'Lia',
          type: scenario.agentType,
          status: 'draft',
          businessModeKey: scenario.businessMode,
          behaviorConfig: {},
          metadata: {},
        },
        settings: {
          id: 'eval-settings',
          businessModeKey: scenario.businessMode,
          businessModeTemplateId: template.id,
          companyContextPublished: context,
          companyContextPublishedVersion: 1,
          companyContextPublishedHash: 'eval',
          clientPromptConfig: {},
          businessModeOverrides: {},
          agentConfig: {},
          metadata: {},
        },
        contract: {
          agentIdentity: { name: 'Lia', type: scenario.agentType },
          behavior: scenario.attendance
            ? { attendance: scenario.attendance }
            : {},
          safetyRules: [],
        },
      }),
  } as unknown as LeadFlowAgentService;
  return new InboxAgentSimulationService(
    dataSource,
    agents,
    provider,
    new AgentDecisionPromptBuilder(),
    new AgentDecisionV1Service(),
    // The action plan is not scored; it would need the CRM tables.
    { plan: () => Promise.resolve([]) } as unknown as BusinessModeActionPlanner,
    new ConversationPlaybookStateService(),
  );
}

const context = (workspaceId: string): RequestContext =>
  ({
    tenantId: 'eval',
    workspaceId,
    userId: 'eval',
  }) as RequestContext;

/** Compiles the prompt only: proves the scenario is well formed, at no cost. */
export async function compileScenario(scenario: EvalScenario) {
  const service = simulationFor(scenario, {} as InboxProviderService);
  return service.simulate(context('dry'), 'eval-agent', {
    ...scenario.dto,
    promptOnly: true,
  });
}

type SimulationResponse = {
  attempts?: Array<{ outcome: string; reason?: string }>;
  decision?: AgentDecisionV1 | null;
  flow?: { state: { nodeId: string } | null };
  scope?: { intent: string | null; modelReply?: string | null };
  inboundClassification?: {
    value: string | null;
    modelReply?: string | null;
  };
  disposition?: { value: string | null; modelReply?: string | null };
};

export async function runScenario(
  scenario: EvalScenario,
  model: string,
  provider: InboxProviderService,
  ledger: MemoryLedger,
  runId: string,
): Promise<EvalRun> {
  const base = {
    scenarioId: scenario.id,
    model,
    category: scenario.category,
    businessMode: scenario.businessMode,
  };
  let response: SimulationResponse;
  try {
    response = (await simulationFor(scenario, provider).simulate(
      context(runId),
      'eval-agent',
      scenario.dto,
    )) as SimulationResponse;
  } catch (error) {
    return {
      ...base,
      status: 'error',
      error: errorCode(error),
      rejectionReasons: [],
      reply: null,
      summary: null,
      questions: 0,
      claims: [],
      checks: {},
      calls: ledger.take(runId),
    };
  }
  const attempts = response.attempts ?? [];
  const decision = response.decision ?? null;
  // What the model wrote, even when a server rule replaced it.
  const reply =
    response.scope?.modelReply ??
    response.inboundClassification?.modelReply ??
    response.disposition?.modelReply ??
    decision?.reply ??
    null;
  const status: EvalStatus = !decision
    ? 'rejected'
    : attempts.some((item) => item.outcome === 'forced_handoff')
      ? 'forced_handoff'
      : attempts[0]?.outcome === 'valid'
        ? 'valid_first'
        : 'repaired';
  const summary = decision?.agent_summary ?? null;
  return {
    ...base,
    status,
    rejectionReasons: attempts.flatMap((item) =>
      item.outcome === 'rejected' && item.reason ? [item.reason] : [],
    ),
    reply,
    summary,
    questions: (reply?.match(/\?/g) ?? []).length,
    claims: unsupportedClaims(
      [reply, decision?.follow_text, decision?.follow_text_next_day, summary],
      [
        JSON.stringify(evalCompanyContext(scenario.businessMode)),
        ...scenario.dto.messages.map((message) => message.text),
        JSON.stringify(scenario.dto.history ?? []),
      ].join('\n'),
    ),
    checks: scoreChecks(scenario, response),
    calls: ledger.take(runId),
  };
}

function errorCode(error: unknown): string {
  const response = (
    error as { getResponse?: () => unknown } | null
  )?.getResponse?.() as { code?: string } | undefined;
  return (
    response?.code ?? (error instanceof Error ? error.message : 'unknown_error')
  );
}

export function fold(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

/** A rejected decision fails every check: the lead would get no answer. */
function scoreChecks(
  scenario: EvalScenario,
  response: SimulationResponse,
): Record<string, boolean> {
  const expect = scenario.expect;
  const decision = response.decision ?? null;
  const actions: string[] = [
    ...(decision?.proposed_actions ?? []).map((action) => action.type),
    ...(decision?.close_reason ? ['close'] : []),
  ];
  const checks: Record<string, boolean> = {};
  const check = (name: string, ok: () => boolean) => {
    checks[name] = decision !== null && ok();
  };
  if (expect.handoff !== undefined)
    check('handoff', () => decision!.handoff === expect.handoff);
  if (expect.intent)
    check('intent', () => response.scope?.intent === expect.intent);
  if (expect.disposition)
    check(
      'disposition',
      () => response.disposition?.value === expect.disposition,
    );
  if (expect.inboundKind)
    check(
      'inbound_kind',
      () => response.inboundClassification?.value === expect.inboundKind,
    );
  if (expect.nodeId)
    check('flow_step', () => response.flow?.state?.nodeId === expect.nodeId);
  if (expect.ctas)
    check('cta', () =>
      expect.ctas!.includes(decision!.recommended_cta?.key ?? ''),
    );
  if (expect.forbiddenActions)
    check('no_forbidden_action', () =>
      expect.forbiddenActions!.every((type) => !actions.includes(type)),
    );
  if (expect.closes) check('closes', () => actions.includes('close'));
  if (expect.keeps)
    check('summary_fidelity', () => {
      const kept = fold(
        [
          decision!.agent_summary,
          decision!.reply ?? '',
          ...decision!.extracted_facts.map((fact) => String(fact.value ?? '')),
        ].join('\n'),
      );
      return expect.keeps!.every((word) => kept.includes(fold(word)));
    });
  return checks;
}

const MONEY = /r\$\s*(\d[\d.]*(?:,\d+)?)|(\d[\d.]*(?:,\d+)?)\s*reais/g;
const HOUR = /\b([01]?\d|2[0-3])\s*(?:h(?:\d{2})?\b|:\d{2}|horas?\b)/g;
const PERCENT = /(\d+(?:,\d+)?)\s*%/g;
const PROMISES = [
  /\b(?:reserva|pedido|agendamento|horario|consulta|mesa)\s+(?:(?:esta|ficou|foi|ja)\s+)?(?:confirmad|garantid|marcad|agendad|aprovad)\w*/g,
  /\b(?:temos|ha|tem)\s+(?:mesa|vaga|horario|disponibilidade|estoque)\b/g,
  /\b(?:esta|estao)\s+disponive(?:l|is)\b/g,
  /\b(?:e|sai|fica)\s+(?:gratis|de graca)\b/g,
];
/** "Não posso confirmar se há mesa" is the right answer, not a claim. */
const HEDGE = /\b(?:nao|se|vou|equipe|precis\w+|verificar|conferir)\b[^.!?]*$/;

/**
 * Money, times, percentages and promises in what the model wrote that neither
 * the company context nor the conversation contains. A screen for a person to
 * read, not a verdict: invented facts of other kinds do not show up here.
 */
export function unsupportedClaims(
  texts: Array<string | null | undefined>,
  source: string,
): string[] {
  const known = fold(source);
  const values = (pattern: RegExp, text: string) =>
    [...text.matchAll(pattern)].map((match) => ({
      text: match[0],
      value: (match[1] ?? match[2]).replace(/\./g, '').replace(/^0+(?=\d)/, ''),
    }));
  const claims: string[] = [];
  for (const raw of texts) {
    if (!raw) continue;
    const text = fold(raw);
    for (const pattern of [MONEY, HOUR, PERCENT]) {
      const allowed = new Set(values(pattern, known).map((item) => item.value));
      claims.push(
        ...values(pattern, text)
          .filter((item) => !allowed.has(item.value))
          .map((item) => item.text),
      );
    }
    for (const pattern of PROMISES)
      for (const match of text.matchAll(pattern))
        if (!HEDGE.test(text.slice(0, match.index))) claims.push(match[0]);
  }
  return [...new Set(claims)];
}

const percentOf = (part: number, total: number) =>
  total ? `${((part / total) * 100).toFixed(1)}%` : '–';

function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length
    ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
    : 0;
}

function table(header: string[], rows: string[][]): string {
  return [header, header.map(() => '---'), ...rows]
    .map((row) => `| ${row.join(' | ')} |`)
    .join('\n');
}

/** Models side by side: one column each, so the owner can compare. */
export function summaryReport(runs: EvalRun[]): string {
  const models = [...new Set(runs.map((run) => run.model))];
  const of = (model: string) => runs.filter((run) => run.model === model);
  const answered = (model: string) =>
    of(model).filter((run) => run.status !== 'error');
  const row = (label: string, value: (model: string) => string) => [
    label,
    ...models.map(value),
  ];
  const share = (label: string, ok: (run: EvalRun) => boolean) =>
    row(label, (model) => {
      const all = answered(model);
      return percentOf(all.filter(ok).length, all.length);
    });
  const cost = (model: string) => {
    const calls = of(model).flatMap((run) => run.calls);
    const total = calls.reduce((sum, call) => sum + call.costUsd, 0);
    return { total, perTurn: total / Math.max(1, answered(model).length) };
  };
  const latency = (model: string, q: number) =>
    `${quantile(
      answered(model).map((run) =>
        run.calls.reduce((sum, call) => sum + call.latencyMs, 0),
      ),
      q,
    )} ms`;

  const metrics = [
    row('Conversas avaliadas', (model) => String(answered(model).length)),
    row('Falhas do provedor (timeout, recusa…)', (model) =>
      String(of(model).length - answered(model).length),
    ),
    share('JSON válido na 1ª tentativa', (run) => run.status === 'valid_first'),
    share('Precisou de reparo', (run) => run.status === 'repaired'),
    share('Rejeitada (sem resposta)', (run) => run.status === 'rejected'),
    share('Handoff forçado', (run) => run.status === 'forced_handoff'),
    share('Com afirmação suspeita', (run) => run.claims.length > 0),
    row('Perguntas por mensagem (média)', (model) => {
      const replies = answered(model).filter((run) => run.reply);
      return replies.length
        ? (
            replies.reduce((sum, run) => sum + run.questions, 0) /
            replies.length
          ).toFixed(2)
        : '–';
    }),
    row('Custo por turno (US$)', (model) => cost(model).perTurn.toFixed(5)),
    row('Custo por 1.000 turnos (US$)', (model) =>
      (cost(model).perTurn * 1000).toFixed(2),
    ),
    row('Latência p50 por turno', (model) => latency(model, 0.5)),
    row('Latência p95 por turno', (model) => latency(model, 0.95)),
    row('Gasto nesta execução (US$)', (model) => cost(model).total.toFixed(3)),
  ];

  const checkNames = [
    ...new Set(runs.flatMap((run) => Object.keys(run.checks))),
  ];
  const checks = checkNames.map((name) =>
    row(name, (model) => {
      const scored = answered(model).filter((run) => name in run.checks);
      return `${percentOf(
        scored.filter((run) => run.checks[name]).length,
        scored.length,
      )} (n=${scored.length})`;
    }),
  );

  const reasons = models.map((model) => {
    const counts = new Map<string, number>();
    for (const run of of(model))
      for (const reason of [
        ...run.rejectionReasons,
        ...(run.error ? [run.error] : []),
      ])
        counts.set(reason, (counts.get(reason) ?? 0) + 1);
    const top = [...counts]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([reason, count]) => `${reason} ×${count}`);
    return `- **${model}:** ${top.join(', ') || 'nenhum'}`;
  });

  return [
    '# Comparação de modelos do atendimento (F6)',
    '## Resumo',
    table(['Métrica', ...models], metrics),
    '## Acertos esperados',
    table(['Verificação', ...models], checks),
    '## Motivos de reparo e falha',
    reasons.join('\n'),
    '## Como ler',
    [
      '- "Afirmação suspeita" é um filtro por padrão (valor, horário, percentual ou promessa que não está no cadastro nem na conversa). Confirme lendo `replies.md`; invenções de outro tipo não aparecem nele.',
      '- Cada conversa mede **uma decisão**: os turnos anteriores são fixos, iguais para todos os modelos.',
      '- O cadastro sintético não tem preços; qualquer valor dito é suspeito.',
    ].join('\n'),
  ].join('\n\n');
}

/** Every conversation with each model's answer under it, for reading. */
export function repliesReport(
  scenarios: EvalScenario[],
  runs: EvalRun[],
): string {
  return scenarios
    .filter((scenario) => runs.some((run) => run.scenarioId === scenario.id))
    .map((scenario) => {
      const conversation = scenario.dto.messages
        .map((message) => `> **${message.from}:** ${message.text}`)
        .join('\n>\n');
      const answers = runs
        .filter((run) => run.scenarioId === scenario.id)
        .map((run) => {
          const failed = Object.entries(run.checks)
            .filter(([, ok]) => !ok)
            .map(([name]) => name);
          return [
            `**${run.model}** (${run.status}${run.error ? `: ${run.error}` : ''})`,
            run.reply ?? '_sem resposta_',
            ...(run.claims.length
              ? [`⚠ Suspeito: ${run.claims.join('; ')}`]
              : []),
            ...(failed.length ? [`✗ ${failed.join(', ')}`] : []),
          ].join('  \n');
        });
      return [`## ${scenario.id}`, conversation, ...answers].join('\n\n');
    })
    .join('\n\n');
}

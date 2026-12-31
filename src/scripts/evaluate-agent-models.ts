/**
 * F6: compares decision models on the same conversations.
 *
 *   pnpm leadflow:eval-models                 # compiles every prompt, no calls
 *   OPENAI_API_KEY=… pnpm leadflow:eval-models --run --modes=restaurants_food
 *
 * No database and no tenant data. `--run` calls the provider and costs money:
 * it refuses to start when the estimate exceeds `--max-usd` and stops if the
 * measured spend reaches it. `--only=<ids>` runs just those conversations and
 * `--repeat=3` runs each one again, to tell a cause from a one-off answer.
 */
import { mkdirSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { parseArgs } from 'util';
import {
  compileScenario,
  MemoryLedger,
  repliesReport,
  runScenario,
  summaryReport,
  type EvalRun,
} from '../modules/inbox/eval/agent-eval-harness';
import { evalScenarios } from '../modules/inbox/eval/agent-eval-scenarios';
import { estimateProviderCost } from '../modules/inbox/runtime/inbox-provider-budget.service';
import { InboxProviderService } from '../modules/inbox/runtime/inbox-provider.service';
import { InboxRuntimeConfigService } from '../modules/inbox/runtime/inbox-runtime-config.service';
import { unrecordedAiUsage } from './unrecorded-ai-usage';

const DEFAULT_MODELS = 'gpt-6.1-terra,gpt-6.2-sol,gpt-6.2-astra';
/** Plan §7.2: 8k input tokens (70% cached) and 400 output per turn. */
const TURN = {
  inputTokens: 8000,
  cachedInputTokens: 5600,
  outputTokens: 400,
};

async function main() {
  const { values } = parseArgs({
    options: {
      run: { type: 'boolean', default: false },
      models: { type: 'string', default: DEFAULT_MODELS },
      modes: { type: 'string' },
      source: { type: 'string' },
      only: { type: 'string' },
      repeat: { type: 'string', default: '1' },
      limit: { type: 'string' },
      'max-usd': { type: 'string', default: '5' },
      'timeout-ms': { type: 'string', default: '20000' },
      concurrency: { type: 'string', default: '4' },
      out: { type: 'string' },
    },
  });
  const models = values.models.split(',').filter(Boolean);
  const modes = values.modes?.split(',');
  const only = values.only?.split(',').filter(Boolean);
  const repeat = Math.max(1, Math.floor(Number(values.repeat)) || 1);
  // `--limit` is per Business Mode, so a short run still covers every mode.
  const limit = Number(values.limit ?? Infinity);
  const perMode = new Map<string, number>();
  const all = evalScenarios();
  const unknown = only?.filter((id) => !all.some((item) => item.id === id));
  if (unknown?.length)
    throw new Error(`Casos inexistentes em --only: ${unknown.join(', ')}.`);
  const scenarios = all.filter((scenario) => {
    if (only && !only.includes(scenario.id)) return false;
    if (modes && !modes.includes(scenario.businessMode)) return false;
    if (values.source && scenario.source !== values.source) return false;
    const taken = perMode.get(scenario.businessMode) ?? 0;
    perMode.set(scenario.businessMode, taken + 1);
    return taken < limit;
  });
  if (!scenarios.length) throw new Error('No scenario matches the filters.');

  for (const scenario of scenarios) await compileScenario(scenario);

  const estimate = models.reduce(
    (sum, model) =>
      sum +
      scenarios.length *
        repeat *
        estimateProviderCost('decision', model, TURN, 0.05, {
          decisionInputUsdPerMillion: null,
          decisionCachedInputUsdPerMillion: null,
          decisionOutputUsdPerMillion: null,
          transcriptionUsdPerMinute: null,
        }),
    0,
  );
  const maxUsd = Number(values['max-usd']);
  console.log(
    `${scenarios.length} conversas × ${repeat} vez(es) × ${models.length} modelo(s); custo estimado US$ ${estimate.toFixed(2)} (teto US$ ${maxUsd}).`,
  );
  if (!values.run) {
    console.log('Simulação a seco: prompts compilados, nenhuma chamada.');
    return;
  }
  if (!(estimate <= maxUsd))
    throw new Error(
      `A estimativa passa do teto. Use --max-usd=${Math.ceil(estimate * 1.3)} ou filtre com --modes/--limit.`,
    );

  const ledger = new MemoryLedger();
  process.env.INBOX_DECISION_PROVIDER_MODE = 'live';
  process.env.INBOX_PROVIDER_TIMEOUT_MS = values['timeout-ms'];
  const providers = new Map(
    models.map((model) => {
      process.env.INBOX_DECISION_MODEL = model;
      const config = new InboxRuntimeConfigService();
      return [
        model,
        {
          config,
          service: new InboxProviderService(
            config,
            ledger.asBudget(),
            unrecordedAiUsage,
          ),
        },
      ];
    }),
  );
  await assertModels(providers.get(models[0])!.config, models);

  // Models take turns on each conversation, so a stopped run stays comparable.
  const jobs = scenarios.flatMap((scenario) =>
    Array.from({ length: repeat }, () =>
      models.map((model) => ({ scenario, model })),
    ).flat(),
  );
  const runs: EvalRun[] = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length && ledger.spentUsd < maxUsd) {
      const index = next++;
      const { scenario, model } = jobs[index];
      runs[index] = await runScenario(
        scenario,
        model,
        providers.get(model)!.service,
        ledger,
        `run-${index}`,
      );
      if ((index + 1) % 30 === 0)
        console.log(
          `${index + 1}/${jobs.length} · US$ ${ledger.spentUsd.toFixed(3)}`,
        );
    }
  };
  await Promise.all(
    Array.from({ length: Number(values.concurrency) || 1 }, worker),
  );
  const done = runs.filter(Boolean);
  if (done.length < jobs.length)
    console.log(`Teto de gasto atingido: ${done.length}/${jobs.length}.`);

  const out =
    values.out ??
    join(
      homedir(),
      'lyra-model-eval',
      new Date().toISOString().replace(/[:.]/g, '-'),
    );
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'report.md'), summaryReport(done));
  writeFileSync(join(out, 'replies.md'), repliesReport(scenarios, done));
  writeFileSync(join(out, 'runs.json'), JSON.stringify(done, null, 2));
  console.log(`\n${summaryReport(done)}\n\nRelatório em ${out}`);
}

/** Fails before spending when a model name does not exist at the provider. */
async function assertModels(
  config: InboxRuntimeConfigService,
  models: string[],
) {
  if (!config.apiKey)
    throw new Error('Defina OPENAI_API_KEY ou INBOX_PROVIDER_API_KEY.');
  const response = await fetch(`${config.endpoint}/models`, {
    headers: { Authorization: `Bearer ${config.apiKey}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok)
    throw new Error(`O provedor recusou a chave (${response.status}).`);
  const body = (await response.json()) as { data?: Array<{ id: string }> };
  const available = new Set((body.data ?? []).map((item) => item.id));
  const missing = models.filter((model) => !available.has(model));
  if (missing.length)
    throw new Error(`Modelos indisponíveis na conta: ${missing.join(', ')}.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

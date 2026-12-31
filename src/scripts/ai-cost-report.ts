/**
 * AI-ECO-E1 — consolidated AI cost report, read from `ai_operational_costs`.
 *
 *   pnpm ai-costs:report [--from=2026-12-01] [--to=2027-01-01] [--by=product,feature]
 *     [--tenant=UUID] [--client=UUID|own] [--product=] [--feature=] [--provider=]
 *     [--model=] [--class=] [--outcome=] [--confidence=] [--json]
 *
 * AI-ECO-E2: `--by=consumption,fundedBy,billable` splits who consumed, who pays
 * and what a future price could charge.
 *
 * Operator tool: without `--tenant` it spans every tenant. It only reads (the
 * session is read-only), prints identifiers and amounts, never content, and
 * needs AGENCY_DB_* in the environment — it has no default database.
 */
import { parseArgs } from 'util';
import { DataSource } from 'typeorm';
import {
  AI_COST_REPORT_DIMENSIONS,
  AiCostLedgerService,
  type AiCostConfidence,
  type AiCostReportDimension,
  type AiCostReportRow,
} from '../modules/ai-costs/ai-cost-ledger.service';
import type { AiEconomicClass } from '../modules/ai-costs/ai-features';
import type { AiCostOutcome } from '../modules/ai-costs/entities';

async function main() {
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      by: { type: 'string', default: 'product,feature' },
      tenant: { type: 'string' },
      client: { type: 'string' },
      product: { type: 'string' },
      feature: { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      class: { type: 'string' },
      outcome: { type: 'string' },
      confidence: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const by = values.by.split(',').filter(Boolean) as AiCostReportDimension[];
  if (by.some((key) => !AI_COST_REPORT_DIMENSIONS.includes(key)))
    throw new Error(`--by aceita: ${AI_COST_REPORT_DIMENSIONS.join(', ')}.`);
  const date = (name: string, value: string | undefined) => {
    if (value === undefined) return undefined;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) throw new Error(`--${name} inválido.`);
    return parsed;
  };
  const env = (name: string) => {
    const value = process.env[name];
    if (!value) throw new Error(`Defina ${name}; não há banco padrão.`);
    return value;
  };

  const dataSource = new DataSource({
    type: 'postgres',
    host: env('AGENCY_DB_HOST'),
    port: Number(env('AGENCY_DB_PORT')),
    username: env('AGENCY_DB_USERNAME'),
    password: env('AGENCY_DB_PASSWORD'),
    database: env('AGENCY_DB_NAME'),
    extra: { options: '-c default_transaction_read_only=on' },
  });
  await dataSource.initialize();
  try {
    const rows = await new AiCostLedgerService(dataSource).report(
      values.tenant ? { tenantId: values.tenant } : 'platform',
      {
        from: date('from', values.from),
        to: date('to', values.to),
        agencyClientId: values.client === 'own' ? null : values.client,
        product: values.product,
        feature: values.feature,
        provider: values.provider,
        model: values.model,
        economicClass: values.class as AiEconomicClass | undefined,
        outcome: values.outcome as AiCostOutcome | undefined,
        confidence: values.confidence as
          | AiCostConfidence
          | 'unknown'
          | undefined,
      },
      by,
    );
    console.log(values.json ? JSON.stringify(rows, null, 2) : table(by, rows));
  } finally {
    await dataSource.destroy();
  }
}

function table(by: AiCostReportDimension[], rows: AiCostReportRow[]): string {
  const head = [
    ...by,
    'usd',
    'tentativas',
    'operacoes',
    'sem_custo',
    'nao_usd',
  ];
  const body = rows.map((row) => [
    ...by.map((key) => row.keys[key] ?? '-'),
    row.usd ?? '-',
    String(row.attempts),
    String(row.operations),
    String(row.unknownAttempts),
    String(row.nonUsdAttempts),
  ]);
  const widths = head.map((title, i) =>
    Math.max(title.length, ...body.map((line) => line[i].length)),
  );
  return [head, ...body]
    .map((line) => line.map((cell, i) => cell.padEnd(widths[i])).join('  '))
    .join('\n');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

import {
  businessModeFieldSet,
  playbookKeyOf,
  type BusinessModeFieldType,
} from '../../leadflow-settings/catalog/business-mode-fields.catalog';
import type {
  AttendanceFlow,
  AttendanceFlowCollect,
  AttendanceFlowNode,
} from '../../leadflow-agents/catalog/attendance-flow.catalog';
import { flowNodeById } from '../../leadflow-agents/catalog/attendance-flow.graph';
import type { FlowPath } from '../../leadflow-agents/catalog/attendance-flow.verify';
import {
  evaluateFlowRule,
  FlowKnownFields,
  type FlowRule,
} from '../../leadflow-agents/catalog/attendance-flow.rule';

/**
 * The contact of a flow test: a script, not a model. It answers what the flow
 * asks with sample data by field type, so only the agent's side costs anything.
 * Pure functions, so the whole script is testable without a provider.
 */

type CatalogField = {
  type: BusinessModeFieldType;
  options?: Array<{ value: string; label: string }>;
};

/** The Business Mode's fields by the key the flow uses (`key` and `playbookKey`). */
export function catalogFieldsOf(
  businessMode: string | null | undefined,
): Map<string, CatalogField> {
  const found = new Map<string, CatalogField>();
  for (const spec of businessMode
    ? (businessModeFieldSet(businessMode)?.fields ?? [])
    : []) {
    const field = { type: spec.type, options: spec.options };
    found.set(spec.key, field);
    found.set(playbookKeyOf(spec), field);
  }
  return found;
}

/** What a contact says, and the value a rule would read from it. */
export type SampleAnswer = { text: string; value: string };

const BY_NAME: Array<[RegExp, string]> = [
  // Date and time asked together must be answered together.
  [
    /(data|dia|schedule).*(hora|horario)|(hora|horario).*(data|dia)/,
    'amanhã às 19h',
  ],
  [/(^|\b)(nome|name)\b/, 'Maria Souza'],
  [/endere|address|bairro|logradouro/, 'Rua das Flores, 120, Centro'],
  [/troco|change/, 'Não preciso de troco'],
  [/pagamento|payment|pagar/, 'Pix'],
  [/telefone|phone|whats|celular/, '(11) 98888-7777'],
  [/e-?mail/, 'maria@exemplo.com'],
  [/pessoas|party|convidados|quantidade|qtd|quantity/, '2'],
  [/\bhora\b|horario|\btime\b/, 'às 19h'],
  [/\bdata\b|date|\bdia\b/, 'amanhã'],
  [/or[cç]amento|budget/, 'R$ 3 mil por mês'],
  [/observa|\bobs\b|notes?|ocasi/, 'Sem observações.'],
  [/\bitens?\b|produto|pedido|order/, '1 pizza grande de calabresa'],
];

function other(field: CatalogField | undefined, not: string): string {
  const option = field?.options?.find((item) => item.value !== not);
  return option?.value ?? 'outro';
}

/**
 * A sample answer for one field. `preferred` is the value the path needs (a rule
 * on that field); for a select it must be one of its options.
 */
export function sampleAnswer(
  collect: Pick<AttendanceFlowCollect, 'key' | 'label'>,
  field: CatalogField | undefined,
  preferred?: string,
): SampleAnswer {
  if (field?.type === 'select' && field.options?.length) {
    const option =
      field.options.find((item) => item.value === preferred) ??
      field.options[0];
    return { text: option.label, value: option.value };
  }
  if (preferred !== undefined) return { text: preferred, value: preferred };
  if (field?.type === 'boolean') return { text: 'Sim', value: 'true' };
  if (field?.type === 'number') return { text: '2', value: '2' };
  if (field?.type === 'date' || field?.type === 'datetime')
    return { text: 'amanhã às 19h', value: 'amanhã às 19h' };
  const name = `${collect.key} ${collect.label}`
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
  const byName = BY_NAME.find(([pattern]) => pattern.test(name));
  const text = byName ? byName[1] : `Exemplo de ${collect.label}`;
  return { text, value: text };
}

/**
 * The values the contact must give on a path so its conditions hold: the branch
 * the path takes by data, and the "campo é valor" of its steps and fields. A
 * "não é" gets another option. First one wins; branches before steps.
 */
export function pathAssumptions(
  flow: AttendanceFlow,
  path: FlowPath,
  catalog: Map<string, CatalogField>,
): Record<string, string> {
  const wanted: Record<string, string> = {};
  const take = (rule: FlowRule | undefined) => {
    if (!rule || rule.operator === 'filled' || rule.field in wanted) return;
    wanted[rule.field] =
      rule.operator === 'is'
        ? (rule.value ?? '')
        : other(catalog.get(rule.field), rule.value ?? '');
  };
  for (const taken of path.branches)
    take(
      flowNodeById(flow, taken.nodeId)?.branches?.find(
        (branch) => branch.id === taken.branchId,
      )?.rule,
    );
  for (const id of path.nodeIds) {
    const node = flowNodeById(flow, id);
    take(node?.rule);
    for (const collect of node?.collects ?? []) take(collect.rule);
  }
  return wanted;
}

/**
 * Fields the path must end up with. Conditional ones count when the server can
 * tell their rule holds (with the values the script gives); a condition left to
 * the model is not demanded.
 */
export function requiredPathFields(
  flow: AttendanceFlow,
  path: FlowPath,
  assumed: Record<string, string>,
): string[] {
  const known = new FlowKnownFields();
  for (const [key, value] of Object.entries(assumed))
    known.setValue(key, value);
  const keys: string[] = [];
  for (const id of path.nodeIds) {
    const node = flowNodeById(flow, id);
    if (!node || node.type !== 'collect_info') continue;
    if (node.rule ? evaluateFlowRule(node.rule, known) !== true : node.onlyIf)
      continue;
    for (const collect of node.collects ?? []) {
      if (
        collect.rule
          ? evaluateFlowRule(collect.rule, known) !== true
          : collect.onlyIf
      )
        continue;
      if (!keys.includes(collect.key)) keys.push(collect.key);
    }
  }
  return keys;
}

export const OPENING_MESSAGE = 'Olá, tudo bem?';

/**
 * What the contact says when the conversation sits at `node` (the agent has just
 * served it). Null when `node` ends the conversation.
 */
export function contactMessageAt(
  flow: AttendanceFlow,
  path: FlowPath,
  node: AttendanceFlowNode,
  options: {
    catalog: Map<string, CatalogField>;
    assumed: Record<string, string>;
    /** Fields the conversation already has: they are not asked twice. */
    known: ReadonlySet<string>;
    required: ReadonlySet<string>;
    /** The registered offers: a field "do cadastro" is answered with one. */
    offers?: string[];
    /** How many times the contact has already answered at this very step. */
    repeat?: number;
  },
): string | null {
  if (node.type === 'handoff' || node.type === 'end') return null;
  if (node.type === 'branch') {
    const taken = path.branches.find((item) => item.nodeId === node.id);
    const branch = node.branches?.find((item) => item.id === taken?.branchId);
    if (!branch) return 'Pode seguir.';
    if (branch.rule) {
      const collect = flow.nodes
        .flatMap((item) => item.collects ?? [])
        .find((item) => item.key === branch.rule?.field) ?? {
        key: branch.rule.field,
        label: branch.rule.field,
      };
      return sampleAnswer(
        collect,
        options.catalog.get(branch.rule.field),
        options.assumed[branch.rule.field],
      ).text;
    }
    return `Escolho a opção "${branch.label}": ${branch.when}.`;
  }
  if (node.type === 'collect_info') {
    const answers = (node.collects ?? [])
      .filter(
        (collect) =>
          options.required.has(collect.key) && !options.known.has(collect.key),
      )
      .map((collect) => {
        const answer =
          collect.source === 'offers' && options.offers?.length
            ? { text: options.offers[0], value: options.offers[0] }
            : sampleAnswer(
                collect,
                options.catalog.get(collect.key),
                options.assumed[collect.key],
              );
        return `${collect.label}: ${answer.text}`;
      });
    return answers.length ? answers.join('. ') + '.' : 'Pode seguir.';
  }
  if (node.type === 'confirm_summary') return 'Confirmo, está tudo certo.';
  // A vague "à tarde" makes the agent ask again: give a day and an hour.
  if (node.type === 'schedule')
    return options.repeat
      ? 'Amanhã às 19h, por favor. Pode confirmar esse horário?'
      : 'Pode ser amanhã às 19h.';
  if (node.type === 'invite') return 'Aceito, pode ser.';
  if (node.type === 'inform') return 'Entendi, obrigada! Era só isso.';
  if (node.type === 'request_media') return 'Não tenho agora, pode seguir sem.';
  return 'Ok, entendi. Pode continuar.';
}

/**
 * Structured condition of the attendance flow: "campo é / não é valor" or
 * "campo preenchido". It sits next to the free-text conditions (`onlyIf`,
 * branch `when`) and wins over them when present: the server evaluates it with
 * the values the conversation already holds, instead of trusting the model to
 * judge a sentence. No E/OU: one rule per step, field or branch.
 */

export const FLOW_RULE_OPERATORS = ['is', 'is_not', 'filled'] as const;

export type FlowRuleOperator = (typeof FLOW_RULE_OPERATORS)[number];

export type FlowRule = {
  /** Playbook field key (`business_context.<key>`). */
  field: string;
  operator: FlowRuleOperator;
  /** Absent for `filled`. */
  value?: string;
};

/** Labels the UI shows for the operators; the keys are the contract. */
export const FLOW_RULE_OPERATOR_LABELS: Record<FlowRuleOperator, string> = {
  is: 'é',
  is_not: 'não é',
  filled: 'está preenchido',
};

export const FLOW_RULE_VALUE_MAX = 60;

/**
 * Fields the conversation already has. The set holds the keys (what the flow
 * graph has always read); `factValues` adds what each one says, so a rule can be
 * judged. A plain `Set` is a valid value too: without values an `is` rule
 * stays undecided and the model's own judgement is not overridden.
 */
export type KnownFlowFields = ReadonlySet<string> & {
  readonly factValues?: ReadonlyMap<string, string>;
};

/** A known-fields set that also remembers the values. */
export class FlowKnownFields extends Set<string> {
  readonly factValues = new Map<string, string>();

  setValue(key: string, value: unknown): this {
    this.add(key);
    const text = flowFieldValueText(value);
    if (text === null) this.factValues.delete(key);
    else this.factValues.set(key, text);
    return this;
  }
}

export function flowFieldValueText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  return null;
}

function comparable(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
}

/**
 * `true`/`false` when the conversation decides it; `null` while it cannot
 * (the field is not known yet, or its value did not travel). Callers treat
 * `null` as "the model still judges", never as a refusal.
 */
export function evaluateFlowRule(
  rule: FlowRule,
  known: KnownFlowFields,
): boolean | null {
  if (!known.has(rule.field)) return null;
  if (rule.operator === 'filled') return true;
  const current = known.factValues?.get(rule.field);
  if (current === undefined || rule.value === undefined) return null;
  const same = comparable(current) === comparable(rule.value);
  return rule.operator === 'is' ? same : !same;
}

/** The sentence the model reads; it also fills `onlyIf`/`when` for old readers. */
export function flowRuleText(rule: FlowRule): string {
  if (rule.operator === 'filled') return `${rule.field} estiver preenchido`;
  const value = JSON.stringify(rule.value ?? '');
  return rule.operator === 'is'
    ? `${rule.field} for ${value}`
    : `${rule.field} não for ${value}`;
}

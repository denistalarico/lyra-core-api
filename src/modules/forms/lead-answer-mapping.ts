import {
  type BusinessModeFieldSpec,
  businessModeFieldSet,
} from '../leadflow-settings/catalog/business-mode-fields.catalog';

/**
 * Turns the answers of an ad form (custom questions) into the fields the lead's
 * Business Mode already has, in Portuguese and English. A question matches a
 * field by the catalog's own words, or by one of the common facts below. What
 * does not match stays only in the description, which keeps every answer.
 */

export type LeadAnswer = { label: string; value: string };

export type LeadAnswerMapping = {
  businessContext: Record<string, unknown>;
  /** The CRM card's "Urgência". `null` keeps the default. */
  priority: 'low' | 'high' | 'urgent' | null;
};

/** `propertyType` and "Property type?" both become `property_type`. */
export function foldLabel(text: string): string {
  return text
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

type Concept = {
  name: 'timeline' | 'budget' | 'goal' | 'website';
  /** Tested against the folded question. */
  question: RegExp;
  /** The field of each mode that holds this fact; the first one present wins. */
  keys: string[];
};

const CONCEPTS: Concept[] = [
  {
    name: 'timeline',
    question:
      /(^|_)(urgencia|prazo|urgency|timeline|deadline)(_|$)|quando_(voce_)?(pretende|quer|deseja|planeja|gostaria)|when_(do|are|would|will)|how_soon/,
    keys: ['desiredDeadline', 'moveDeadline', 'desiredBy'],
  },
  {
    name: 'budget',
    question:
      /(^|_)(orcamento|budget|investimento)(_|$)|quanto_(voce_)?(pretende|quer|deseja|pode)_investir/,
    keys: ['estimatedBudget', 'investmentRange', 'faixa_de_preco'],
  },
  {
    name: 'goal',
    question: /(^|_)(objetivo|goal|objective)(_|$)/,
    keys: ['mainGoal', 'patientGoal', 'learningGoal', 'projectType'],
  },
  {
    name: 'website',
    question: /(^|_)(instagram|website|site)(_|$)/,
    keys: ['companyWebsite'],
  },
];

function priorityOf(answer: string): LeadAnswerMapping['priority'] {
  const text = foldLabel(answer);
  // "Not right now" must not read as "right now".
  if (
    /sem_(prazo|pressa)|pesquisando|nao_agora|not_(right_)?now|no_rush|not_sure|just_(looking|browsing|researching)/.test(
      text,
    )
  )
    return 'low';
  if (
    /imediat|urgente|urgent|(^|_)(agora|hoje|now|today|asap)(_|$)|immediat|right_away/.test(
      text,
    )
  )
    return 'urgent';
  if (/semana|week|este_mes|this_month|(^|_)(7|10|15)_(dias|days)/.test(text))
    return 'high';
  return null;
}

/** `null` when the answer does not fit the field's type: it is not forced in. */
function valueFor(spec: BusinessModeFieldSpec, answer: string): unknown {
  const text = foldLabel(answer);
  switch (spec.type) {
    case 'boolean':
      if (/^(sim|yes)(_|$)/.test(text)) return 'true';
      return /^(nao|no)(_|$)/.test(text) ? 'false' : null;
    case 'select':
      return (
        spec.options?.find(
          (option) =>
            foldLabel(option.label) === text ||
            foldLabel(option.value) === text,
        )?.value ?? null
      );
    case 'number':
      return /^\d{1,9}$/.test(answer.trim()) ? Number(answer) : null;
    case 'date':
    case 'datetime':
      return null;
    default:
      return answer.slice(0, 500);
  }
}

export function mapLeadAnswers(
  businessMode: string,
  answers: LeadAnswer[],
): LeadAnswerMapping {
  const businessContext: Record<string, unknown> = {};
  let priority: LeadAnswerMapping['priority'] = null;
  const fields = businessModeFieldSet(businessMode)?.fields;
  if (!fields) return { businessContext, priority };

  for (const answer of answers) {
    const question = foldLabel(answer.label);
    const concept = CONCEPTS.find((entry) => entry.question.test(question));
    const spec =
      fields.find((field) =>
        [field.key, field.label, field.cardLabel, ...(field.aliases ?? [])]
          .map(foldLabel)
          .includes(question),
      ) ??
      concept?.keys
        .map((key) => fields.find((field) => field.key === key))
        .find(Boolean);
    if (concept?.name === 'timeline') {
      businessContext.urgency ??= answer.value.slice(0, 500);
      priority ??= priorityOf(answer.value);
    }
    if (!spec) continue;
    const value = valueFor(spec, answer.value);
    if (value !== null) businessContext[spec.key] ??= value;
  }
  return { businessContext, priority };
}

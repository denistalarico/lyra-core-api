/**
 * How one agent attends: what counts as success, the invitation it makes, the
 * ordered list of information it collects (its script), when it calls a person
 * and the business's own instructions. Edited in the agent's "Atendimento" tab
 * and stored in `behaviorConfig.attendance` (jsonb, no migration).
 *
 * Absent fields fall back to the company context (`qualification.*`,
 * `service.handoffRules`), which still reaches the model as company data.
 *
 * Version 2 adds `mode` and `flow` (the visual "Fluxo de atendimento", see
 * `attendance-flow.catalog.ts`), `scope` ("Fora do meu assunto", see
 * `agent-scope.catalog.ts`), `inboundFilter` ("Filtro de mensagens", see
 * `agent-inbound-filter.catalog.ts`) and `support` ("Transferir para uma
 * pessoa", see `agent-support.catalog.ts`). It reads as v1 everywhere else: an agent without
 * them is `mode: 'text'`, and both modes persist so switching never erases the
 * other.
 */
import { LeadFlowAgentType } from '../enums/leadflow-agent-type.enum';
import {
  AGENT_REDIRECT_MODES,
  AGENT_SCOPE_LIMITS,
  isAgentIntent,
  type AgentRedirectMode,
  type AgentScope,
  type AgentScopeRedirect,
} from './agent-scope.catalog';
import {
  INBOUND_FILTER_LIMITS,
  INBOUND_FILTER_SENSITIVITIES,
  type AgentInboundFilter,
  type InboundFilterSensitivity,
} from './agent-inbound-filter.catalog';
import {
  SUPPORT_SENSITIVE_TOPICS,
  isSupportSensitiveTopic,
  type AgentSupportSettings,
} from './agent-support.catalog';
import {
  businessModeFieldSet,
  playbookKeyOf,
} from '../../leadflow-settings/catalog/business-mode-fields.catalog';
import {
  FLOW_RULE_OPERATORS,
  flowRuleText,
  type FlowRule,
} from './attendance-flow.rule';
import {
  ATTENDANCE_FLOW_LIMITS,
  ATTENDANCE_STEP_TYPES,
  findAttendanceStepTemplate,
  isAttendanceStepType,
  type AttendanceFlow,
  type AttendanceFlowBranch,
  type AttendanceFlowCollect,
  type AttendanceFlowNode,
} from './attendance-flow.catalog';

export type AgentAttendanceEssentialInfo = {
  key: string;
  label: string;
  /** Free-text condition ("só se for entrega"); the model decides when it holds. */
  onlyIf?: string;
};

export type AgentResponseLength = 'short' | 'balanced' | 'detailed';

export type AgentAttendanceMode = 'text' | 'flow';

export type AgentAttendance = {
  version: 1 | 2;
  /** Absent = `text`. Only `flow` makes the runtime walk `flow`. */
  mode?: AgentAttendanceMode;
  flow?: AttendanceFlow;
  /** How the subjects outside the agent's role are redirected. */
  scope?: AgentScope;
  /** Marketing/spam filter; absent = on, balanced, no company expressions. */
  inboundFilter?: AgentInboundFilter;
  /** Support only: the sensitive subjects that go to a person (AG9). */
  support?: AgentSupportSettings;
  successDefinition?: string;
  cta?: string;
  essentialInfo?: AgentAttendanceEssentialInfo[];
  handoffWhen?: AgentHandoffWhenKey[];
  handoffWhenText?: string;
  instructions?: string;
  responseLength?: AgentResponseLength;
  /**
   * The company offers (`companyContextPublished.offers`) this agent serves.
   * Absent or empty = all of them. A name that is no longer registered is
   * ignored at read time; when none is left the agent has no offers at all.
   */
  offerScope?: string[];
  /**
   * `false` = the team negotiates: the offers reach the agent without price.
   * Absent = it may quote the registered price.
   */
  sharePrices?: boolean;
};

export const AGENT_ATTENDANCE_LIMITS = {
  successDefinition: 200,
  cta: 120,
  essentialInfo: 10,
  essentialLabel: 80,
  essentialOnlyIf: 120,
  handoffWhenText: 500,
  instructions: 1500,
  offerScope: 100,
  offerScopeText: 300,
} as const;

/**
 * Catalog situations for "chamar uma pessoa". Keys only reach the trusted role
 * layer through this map, so the sentence the model reads is ours.
 */
export const AGENT_HANDOFF_WHEN = {
  human_requested: 'o contato pedir para falar com uma pessoa',
  complaint: 'houver reclamação, insatisfação ou tema sensível',
  script_completed:
    'o roteiro de informações estiver completo: antes, resuma o que foi coletado e peça confirmação ao contato',
  payment_or_contract:
    'o assunto for pagamento, contrato, cobrança ou negociação de condições',
  low_confidence:
    'você não souber responder com segurança a partir do contexto da empresa',
} as const;

export type AgentHandoffWhenKey = keyof typeof AGENT_HANDOFF_WHEN;

/** Always on, whatever the operator saved: asking for a person, a complaint, not knowing. */
const ALWAYS_HANDOFF_WHEN: readonly AgentHandoffWhenKey[] = [
  'human_requested',
  'complaint',
  'low_confidence',
];

/**
 * What each role adds when the operator saved no list. Payment is only here
 * for the roles that negotiate: an order-taking agent collects the payment
 * method as an order field and must not hand off for it.
 */
const ROLE_HANDOFF_WHEN: Partial<
  Record<LeadFlowAgentType, readonly AgentHandoffWhenKey[]>
> = {
  [LeadFlowAgentType.Qualifier]: ['script_completed'],
  [LeadFlowAgentType.Scheduler]: ['script_completed'],
  [LeadFlowAgentType.Sales]: ['payment_or_contract'],
  [LeadFlowAgentType.Concierge]: ['script_completed'],
};

/**
 * The situations that call a person: the always-on ones plus the saved list
 * (older screens) or, without one, what the role does by default. The screen
 * no longer offers the list, so it follows the role when the role changes.
 */
export function resolveHandoffWhen(
  type: string | null | undefined,
  attendance: AgentAttendance | null | undefined,
): AgentHandoffWhenKey[] {
  const roleDefault = ROLE_HANDOFF_WHEN[type as LeadFlowAgentType] ?? [];
  return [
    ...new Set([
      ...ALWAYS_HANDOFF_WHEN,
      ...(attendance?.handoffWhen ?? roleDefault),
    ]),
  ];
}

/** Soft size target per reply when the operator overrides the role's default. */
export const AGENT_RESPONSE_LENGTH_CHARS: Record<AgentResponseLength, number> =
  {
    short: 300,
    balanced: 500,
    detailed: 900,
  };

export class AgentAttendanceInvalidError extends Error {}

/**
 * Validates and normalizes what the API receives. Over-limit text is refused
 * (the UI enforces the same limits), unknown keys are dropped, and an object
 * with nothing left is stored as absent.
 */
export function normalizeAgentAttendance(
  value: unknown,
  options: AttendanceFlowOptions = {},
): AgentAttendance | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value))
    throw new AgentAttendanceInvalidError('Attendance must be an object.');
  const input = value as Record<string, unknown>;
  const result: AgentAttendance = { version: 1 };
  const successDefinition = boundedText(
    input.successDefinition,
    AGENT_ATTENDANCE_LIMITS.successDefinition,
    'successDefinition',
  );
  if (successDefinition) result.successDefinition = successDefinition;
  const cta = boundedText(input.cta, AGENT_ATTENDANCE_LIMITS.cta, 'cta');
  if (cta) result.cta = cta;
  const handoffWhenText = boundedText(
    input.handoffWhenText,
    AGENT_ATTENDANCE_LIMITS.handoffWhenText,
    'handoffWhenText',
  );
  if (handoffWhenText) result.handoffWhenText = handoffWhenText;
  const instructions = boundedText(
    input.instructions,
    AGENT_ATTENDANCE_LIMITS.instructions,
    'instructions',
  );
  if (instructions) result.instructions = instructions;

  if (input.essentialInfo !== undefined) {
    if (!Array.isArray(input.essentialInfo))
      throw new AgentAttendanceInvalidError('essentialInfo must be a list.');
    if (input.essentialInfo.length > AGENT_ATTENDANCE_LIMITS.essentialInfo)
      throw new AgentAttendanceInvalidError(
        `essentialInfo accepts at most ${AGENT_ATTENDANCE_LIMITS.essentialInfo} items.`,
      );
    const items: AgentAttendanceEssentialInfo[] = [];
    for (const raw of input.essentialInfo) {
      const item =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const label = boundedText(
        item.label,
        AGENT_ATTENDANCE_LIMITS.essentialLabel,
        'essentialInfo.label',
      );
      if (!label) continue;
      const key = uniqueKey(
        typeof item.key === 'string' && item.key.trim() ? item.key : label,
        items,
      );
      const onlyIf = boundedText(
        item.onlyIf,
        AGENT_ATTENDANCE_LIMITS.essentialOnlyIf,
        'essentialInfo.onlyIf',
      );
      items.push(onlyIf ? { key, label, onlyIf } : { key, label });
    }
    if (items.length) result.essentialInfo = items;
  }

  if (input.handoffWhen !== undefined) {
    if (!Array.isArray(input.handoffWhen))
      throw new AgentAttendanceInvalidError('handoffWhen must be a list.');
    const keys = [
      ...new Set(
        input.handoffWhen.filter(
          (key): key is AgentHandoffWhenKey =>
            typeof key === 'string' && key in AGENT_HANDOFF_WHEN,
        ),
      ),
    ];
    // An empty list is kept: it means "the operator unchecked everything",
    // which differs from never having chosen.
    result.handoffWhen = keys;
  }

  if (
    input.responseLength === 'short' ||
    input.responseLength === 'balanced' ||
    input.responseLength === 'detailed'
  )
    result.responseLength = input.responseLength;

  if (input.flow !== undefined && input.flow !== null)
    result.flow = normalizeAttendanceFlow(input.flow, options);
  if (input.mode !== undefined && input.mode !== null) {
    if (input.mode !== 'text' && input.mode !== 'flow')
      throw new AgentAttendanceInvalidError('mode must be text or flow.');
    if (input.mode === 'flow' && !result.flow)
      throw new AgentAttendanceInvalidError('mode flow needs a valid flow.');
    result.mode = input.mode;
  }
  if (input.offerScope !== undefined && input.offerScope !== null) {
    if (!Array.isArray(input.offerScope))
      throw new AgentAttendanceInvalidError('offerScope must be a list.');
    const offers = [
      ...new Set(
        input.offerScope.map((item) => {
          if (typeof item !== 'string')
            throw new AgentAttendanceInvalidError(
              'offerScope accepts only text.',
            );
          const offer = item.trim();
          if (offer.length > AGENT_ATTENDANCE_LIMITS.offerScopeText)
            throw new AgentAttendanceInvalidError(
              `offerScope accepts at most ${AGENT_ATTENDANCE_LIMITS.offerScopeText} characters per item.`,
            );
          return offer;
        }),
      ),
    ].filter(Boolean);
    if (offers.length > AGENT_ATTENDANCE_LIMITS.offerScope)
      throw new AgentAttendanceInvalidError(
        `offerScope accepts at most ${AGENT_ATTENDANCE_LIMITS.offerScope} items.`,
      );
    if (offers.length) result.offerScope = offers;
  }
  if (input.sharePrices !== undefined && input.sharePrices !== null) {
    if (typeof input.sharePrices !== 'boolean')
      throw new AgentAttendanceInvalidError('sharePrices must be a boolean.');
    if (!input.sharePrices) result.sharePrices = false;
  }
  if (input.scope !== undefined && input.scope !== null) {
    const scope = normalizeAgentScope(input.scope);
    if (scope) result.scope = scope;
  }
  if (input.inboundFilter !== undefined && input.inboundFilter !== null) {
    const inboundFilter = normalizeAgentInboundFilter(input.inboundFilter);
    if (inboundFilter) result.inboundFilter = inboundFilter;
  }
  if (input.support !== undefined && input.support !== null) {
    const support = normalizeAgentSupportSettings(input.support);
    if (support) result.support = support;
  }
  // The closing rules (refusal, off-topic twice, acknowledgements) and the
  // message filter are always on: a stored `closure` or `inboundFilter.enabled`
  // from an older screen is ignored on purpose.
  if (
    result.flow ||
    result.mode ||
    result.scope ||
    result.inboundFilter ||
    result.support ||
    result.offerScope ||
    result.sharePrices === false
  )
    result.version = 2;
  // Turning the flow on is the only moment it has to be whole: a saved flow
  // that is off, and any flow read back at runtime, stay as they were.
  if (options.requireCompleteFlow && result.mode === 'flow' && result.flow)
    assertAttendanceFlowComplete(result.flow);

  return Object.keys(result).length > 1 ? result : undefined;
}

/**
 * Validates the "Fora do meu assunto" settings: only known subjects, only the
 * two redirect modes, and a bounded text that only `inform_channel` keeps. An
 * object with nothing left is stored as absent.
 */
export function normalizeAgentScope(value: unknown): AgentScope | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new AgentAttendanceInvalidError('scope must be an object.');
  const input = value as Record<string, unknown>;
  const scope: AgentScope = {};
  if (input.handles !== undefined && input.handles !== null) {
    if (!Array.isArray(input.handles))
      throw new AgentAttendanceInvalidError('scope.handles must be a list.');
    const handles = [...new Set(input.handles)];
    if (!handles.every(isAgentIntent))
      throw new AgentAttendanceInvalidError(
        'scope.handles has an unknown subject.',
      );
    if (!handles.some((intent) => intent !== 'other'))
      throw new AgentAttendanceInvalidError(
        'scope.handles needs at least one subject.',
      );
    scope.handles = handles;
  }
  if (input.redirects !== undefined && input.redirects !== null) {
    if (typeof input.redirects !== 'object' || Array.isArray(input.redirects))
      throw new AgentAttendanceInvalidError(
        'scope.redirects must be an object.',
      );
    const redirects: NonNullable<AgentScope['redirects']> = {};
    for (const [intent, raw] of Object.entries(input.redirects)) {
      // `other` is always handled, so it has nothing to redirect.
      if (!isAgentIntent(intent) || intent === 'other') continue;
      const item =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : null;
      if (!item)
        throw new AgentAttendanceInvalidError(
          `scope.redirects.${intent} must be an object.`,
        );
      if (!AGENT_REDIRECT_MODES.includes(item.mode as AgentRedirectMode))
        throw new AgentAttendanceInvalidError(
          `scope.redirects.${intent}.mode is invalid.`,
        );
      const redirect: AgentScopeRedirect = {
        mode: item.mode as AgentRedirectMode,
      };
      const text = boundedText(
        item.text,
        AGENT_SCOPE_LIMITS.channelText,
        `scope.redirects.${intent}.text`,
      );
      if (text && redirect.mode === 'inform_channel') redirect.text = text;
      redirects[intent] = redirect;
    }
    if (Object.keys(redirects).length) scope.redirects = redirects;
  }
  return Object.keys(scope).length ? scope : undefined;
}

/**
 * Validates the support transfer switches: only the known sensitive subjects.
 * An empty list is kept: it means "the operator turned every one off", which
 * differs from never having chosen.
 */
export function normalizeAgentSupportSettings(
  value: unknown,
): AgentSupportSettings | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new AgentAttendanceInvalidError('support must be an object.');
  const input = value as Record<string, unknown>;
  const support: AgentSupportSettings = {};
  if (input.sensitiveTopics !== undefined && input.sensitiveTopics !== null) {
    if (!Array.isArray(input.sensitiveTopics))
      throw new AgentAttendanceInvalidError(
        'support.sensitiveTopics must be a list.',
      );
    if (!input.sensitiveTopics.every(isSupportSensitiveTopic))
      throw new AgentAttendanceInvalidError(
        'support.sensitiveTopics has an unknown subject.',
      );
    const wanted = new Set<string>(input.sensitiveTopics);
    support.sensitiveTopics = SUPPORT_SENSITIVE_TOPICS.filter((topic) =>
      wanted.has(topic),
    );
  }
  return Object.keys(support).length ? support : undefined;
}

/**
 * Validates the "Filtro de mensagens" settings. Only what differs from the
 * default is stored, so an untouched filter is absent.
 */
export function normalizeAgentInboundFilter(
  value: unknown,
): AgentInboundFilter | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new AgentAttendanceInvalidError('inboundFilter must be an object.');
  const input = value as Record<string, unknown>;
  const filter: AgentInboundFilter = {};
  if (input.sensitivity !== undefined && input.sensitivity !== null) {
    const sensitivity = input.sensitivity as InboundFilterSensitivity;
    if (!INBOUND_FILTER_SENSITIVITIES.includes(sensitivity))
      throw new AgentAttendanceInvalidError(
        'inboundFilter.sensitivity is invalid.',
      );
    if (sensitivity !== 'balanced') filter.sensitivity = sensitivity;
  }
  if (input.expressions !== undefined && input.expressions !== null) {
    if (!Array.isArray(input.expressions))
      throw new AgentAttendanceInvalidError(
        'inboundFilter.expressions must be a list.',
      );
    const expressions = [
      ...new Set(
        input.expressions
          .map((item) =>
            boundedText(
              item,
              INBOUND_FILTER_LIMITS.expressionText,
              'inboundFilter.expressions',
            ),
          )
          .filter((item): item is string => Boolean(item)),
      ),
    ];
    if (expressions.length > INBOUND_FILTER_LIMITS.expressions)
      throw new AgentAttendanceInvalidError(
        `inboundFilter.expressions accepts at most ${INBOUND_FILTER_LIMITS.expressions} items.`,
      );
    if (
      expressions.some(
        (item) => item.length < INBOUND_FILTER_LIMITS.expressionMinText,
      )
    )
      throw new AgentAttendanceInvalidError(
        `inboundFilter.expressions needs at least ${INBOUND_FILTER_LIMITS.expressionMinText} characters each.`,
      );
    if (expressions.length) filter.expressions = expressions;
  }
  return Object.keys(filter).length ? filter : undefined;
}

/**
 * Lenient read for the runtime: invalid stored data is ignored, never thrown.
 * A broken flow costs only the flow: the agent keeps its text configuration.
 */
export function readAgentAttendance(value: unknown): AgentAttendance | null {
  try {
    return normalizeAgentAttendance(value) ?? null;
  } catch {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return null;
    const rest = { ...(value as Record<string, unknown>) };
    delete rest.flow;
    delete rest.mode;
    delete rest.scope;
    delete rest.inboundFilter;
    delete rest.support;
    try {
      return normalizeAgentAttendance(rest) ?? null;
    } catch {
      return null;
    }
  }
}

/** The registered offers as plain names, the shape the model and the planner read. */
export function registeredOffers(context: unknown): string[] {
  const offers =
    context && typeof context === 'object' && !Array.isArray(context)
      ? (context as Record<string, unknown>).offers
      : undefined;
  if (!Array.isArray(offers)) return [];
  return offers
    .map(offerName)
    .filter((item): item is string => item !== null)
    .slice(0, 100);
}

/**
 * The name of one registered offer. The agent form stores each offer as an
 * object (`{ name, description, category, price }`); older contexts keep plain
 * strings. Reading only strings left the model with no registered service to
 * pick, so `set_service` was always refused.
 */
export function offerName(item: unknown): string | null {
  const raw =
    typeof item === 'string'
      ? item
      : item && typeof item === 'object' && !Array.isArray(item)
        ? ((item as Record<string, unknown>).name ??
          (item as Record<string, unknown>).label ??
          (item as Record<string, unknown>).title)
        : null;
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  return name || null;
}

/**
 * The company context as this agent sees it. With nothing restricted it is the
 * very same object; with `offerScope`, only the selected offers that are still
 * registered stay (a selection that matches nothing leaves none, the same as a
 * company without offers). With `sharePrices: false` the price never leaves
 * the server, so the model cannot quote it.
 */
export function scopeCompanyContext<T extends Record<string, unknown>>(
  context: T,
  attendance:
    | Pick<AgentAttendance, 'offerScope' | 'sharePrices'>
    | null
    | undefined,
): T {
  const scope = attendance?.offerScope;
  const hidePrices = attendance?.sharePrices === false;
  if (!scope?.length && !hidePrices) return context;
  let offers: unknown[] = Array.isArray(context.offers) ? context.offers : [];
  if (scope?.length)
    offers = offers.filter((item) => {
      const name = offerName(item);
      return name !== null && scope.includes(name);
    });
  if (hidePrices) offers = offers.map(withoutPrice);
  return { ...context, offers };
}

function withoutPrice(offer: unknown): unknown {
  if (!offer || typeof offer !== 'object' || Array.isArray(offer)) return offer;
  const rest = { ...(offer as Record<string, unknown>) };
  delete rest.price;
  delete rest.value;
  return rest;
}

/** The flow the runtime walks, or null when the agent works from text. */
export function activeAttendanceFlow(
  attendance: AgentAttendance | null | undefined,
): AttendanceFlow | null {
  return attendance?.mode === 'flow' && attendance.flow
    ? attendance.flow
    : null;
}

export type AttendanceFlowOptions = {
  /** When known, `templateKey` must belong to this Business Mode. */
  businessMode?: string | null;
  /**
   * Writes only: with the flow on, it must start at the entry step and every
   * path must end in `end` or `handoff`.
   */
  requireCompleteFlow?: boolean;
};

/**
 * "Início e fim": the entry step is the one nothing points to (the tree check
 * in `normalizeAttendanceFlow` already refuses loops), and every path has to
 * stop in a terminal step. A branch always has its targets (checked there).
 */
export function assertAttendanceFlowComplete(flow: AttendanceFlow): void {
  for (const node of flow.nodes) {
    if (ATTENDANCE_STEP_TYPES[node.type].terminal || node.type === 'branch')
      continue;
    if (!node.next)
      throw new AgentAttendanceInvalidError(
        `flow: step ${node.id} has no next step; every path must end in an "end" or "handoff" step.`,
      );
  }
}

const FLOW_ID = /^[a-z][a-z0-9_]*$/;
const FLOW_KEY = /^[A-Za-z][A-Za-z0-9_]*$/;

/** The "ou, se não der" of a field (D12); absent when there is no label. */
function parseAlternative(
  value: unknown,
  ownKey: string,
): { key: string; label: string } | undefined {
  if (value === undefined || value === null) return undefined;
  const fail = (message: string): never => {
    throw new AgentAttendanceInvalidError(
      `flow: field ${ownKey} alternative ${message}`,
    );
  };
  if (typeof value !== 'object' || Array.isArray(value))
    return fail('must be an object.');
  const input = value as Record<string, unknown>;
  const label = boundedText(
    input.label,
    ATTENDANCE_FLOW_LIMITS.collectLabel,
    'flow.collects.alternative.label',
  );
  if (!label) return undefined;
  const key =
    typeof input.key === 'string' && input.key.trim()
      ? input.key.trim()
      : attendanceFieldKey(label);
  if (!FLOW_KEY.test(key) || key.length > 48)
    return fail('has an invalid key.');
  if (key === ownKey) return fail('must be another field.');
  return { key, label };
}

/**
 * Shape of a structured condition. Whether the field and the option exist is
 * checked once the whole flow is read (`assertFlowRulesExist`), since a rule
 * may point at a field a later step collects.
 */
function parseFlowRule(value: unknown, where: string): FlowRule | undefined {
  if (value === undefined || value === null) return undefined;
  const fail = (message: string): never => {
    throw new AgentAttendanceInvalidError(`flow: ${where} rule ${message}`);
  };
  if (typeof value !== 'object' || Array.isArray(value))
    return fail('must be an object.');
  const input = value as Record<string, unknown>;
  const field = typeof input.field === 'string' ? input.field.trim() : '';
  if (!FLOW_KEY.test(field) || field.length > 48)
    fail('needs a valid field key.');
  const operator = FLOW_RULE_OPERATORS.find((item) => item === input.operator);
  if (!operator) return fail('has an unknown operator.');
  if (operator === 'filled') return { field, operator };
  const ruleValue = boundedText(
    input.value,
    ATTENDANCE_FLOW_LIMITS.ruleValue,
    `flow.${where} rule value`,
  );
  if (!ruleValue) return fail('needs a value.');
  if (/["\\]/.test(ruleValue)) return fail('value cannot have quotes.');
  const rule: FlowRule = { field, operator, value: ruleValue };
  if (flowRuleText(rule).length > ATTENDANCE_FLOW_LIMITS.onlyIf)
    fail('is too long.');
  return rule;
}

/**
 * A rule is only as good as its field: it must be one the flow collects or,
 * when the Business Mode is known, one its catalog offers; a `select` field
 * accepts only its own options. Skipped when the mode is not given (the
 * runtime's lenient read must never lose a flow over the catalog).
 */
function assertFlowRulesExist(
  rules: Array<{ rule: FlowRule; where: string }>,
  collectKeys: Set<string>,
  businessMode: string | null | undefined,
) {
  if (businessMode === undefined) return;
  const catalog = new Map(
    (businessMode ? (businessModeFieldSet(businessMode)?.fields ?? []) : [])
      .filter((spec) => spec.agentExtractable)
      .flatMap((spec) => [
        [spec.key, spec] as const,
        [playbookKeyOf(spec), spec] as const,
      ]),
  );
  for (const { rule, where } of rules) {
    if (!collectKeys.has(rule.field) && !catalog.has(rule.field))
      throw new AgentAttendanceInvalidError(
        `flow: ${where} rule points to unknown field ${rule.field}.`,
      );
    const options = catalog.get(rule.field)?.options;
    if (
      rule.operator !== 'filled' &&
      options &&
      !options.some((option) => option.value === rule.value)
    )
      throw new AgentAttendanceInvalidError(
        `flow: ${where} rule value ${rule.value} is not an option of ${rule.field}.`,
      );
  }
}

/**
 * Validates a flow the way the API receives it: over-limit text is refused,
 * unknown keys are dropped. The shape is a tree (each step has one parent,
 * branches never merge) so the runtime can always say where a conversation is
 * and which moves are legal. A leaf that is not `handoff` or `end` is accepted:
 * the runtime treats it as a handoff and the UI warns.
 */
export function normalizeAttendanceFlow(
  value: unknown,
  options: AttendanceFlowOptions = {},
): AttendanceFlow {
  function fail(message: string): never {
    throw new AgentAttendanceInvalidError(`flow: ${message}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return fail('must be an object.');
  const input = value as Record<string, unknown>;
  if (input.version !== undefined && input.version !== 1)
    fail('version must be 1.');
  if (!Array.isArray(input.nodes) || input.nodes.length === 0)
    return fail('needs at least one step.');
  if (input.nodes.length > ATTENDANCE_FLOW_LIMITS.nodes)
    fail(`accepts at most ${ATTENDANCE_FLOW_LIMITS.nodes} steps.`);
  const flowText = (v: unknown, max: number, field: string) =>
    boundedText(v, max, `flow.${field}`);
  const collectKeys = new Set<string>();
  const rules: Array<{ rule: FlowRule; where: string }> = [];
  const nodes: AttendanceFlowNode[] = [];
  for (const raw of input.nodes) {
    const item =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : fail('step must be an object.');
    const id = item.id;
    if (
      typeof id !== 'string' ||
      !FLOW_ID.test(id) ||
      id.length > ATTENDANCE_FLOW_LIMITS.id
    )
      fail('step id is invalid.');
    if (nodes.some((node) => node.id === id)) fail(`step id ${id} repeats.`);
    if (!isAttendanceStepType(item.type))
      return fail(`step ${id} has an unknown type.`);
    const type = item.type;
    const spec = ATTENDANCE_STEP_TYPES[type];
    if (!spec.available) fail(`type ${type} is not available yet.`);
    const title = flowText(item.title, ATTENDANCE_FLOW_LIMITS.title, 'title');
    if (!title) fail(`step ${id} needs a title.`);
    const node: AttendanceFlowNode = {
      id: id,
      type,
      title: title,
    };
    if (item.templateKey !== undefined && item.templateKey !== null) {
      const template =
        typeof item.templateKey === 'string'
          ? findAttendanceStepTemplate(item.templateKey)
          : undefined;
      if (!template || template.type !== type)
        fail(`step ${id} has an unknown template.`);
      if (
        template &&
        template.modes &&
        options.businessMode != null &&
        !template.modes.includes(options.businessMode)
      )
        fail(
          `template ${template.templateKey} is not offered for this Business Mode.`,
        );
      node.templateKey = (template as { templateKey: string }).templateKey;
    }
    const instruction = flowText(
      item.instruction,
      ATTENDANCE_FLOW_LIMITS.instruction,
      'instruction',
    );
    if (instruction) node.instruction = instruction;
    const onlyIf = flowText(
      item.onlyIf,
      ATTENDANCE_FLOW_LIMITS.onlyIf,
      'onlyIf',
    );
    if (onlyIf) node.onlyIf = onlyIf;
    // A structured rule wins over the free text, which then just repeats it.
    const nodeRule = parseFlowRule(item.rule, `step ${id}`);
    if (nodeRule) {
      node.rule = nodeRule;
      node.onlyIf = flowRuleText(nodeRule);
      rules.push({ rule: nodeRule, where: `step ${id}` });
    }

    if (item.collects !== undefined && item.collects !== null) {
      if (!Array.isArray(item.collects))
        fail(`step ${id}: collects must be a list.`);
      const list = item.collects as unknown[];
      if (list.length > ATTENDANCE_FLOW_LIMITS.collects)
        fail(
          `step ${id} accepts at most ${ATTENDANCE_FLOW_LIMITS.collects} fields.`,
        );
      if (list.length && !spec.canCollect)
        fail(`a ${type} step does not collect fields.`);
      const collects: AttendanceFlowCollect[] = [];
      for (const rawCollect of list) {
        const collect =
          rawCollect &&
          typeof rawCollect === 'object' &&
          !Array.isArray(rawCollect)
            ? (rawCollect as Record<string, unknown>)
            : {};
        const label = flowText(
          collect.label,
          ATTENDANCE_FLOW_LIMITS.collectLabel,
          'collects.label',
        );
        if (!label) continue;
        const key =
          typeof collect.key === 'string' && collect.key.trim()
            ? collect.key.trim()
            : attendanceFieldKey(label);
        if (!FLOW_KEY.test(key) || key.length > 48)
          fail(`field key ${key} is invalid.`);
        if (collectKeys.has(key)) fail(`field key ${key} repeats in the flow.`);
        collectKeys.add(key);
        const collectRule = parseFlowRule(collect.rule, `field ${key}`);
        if (collectRule?.field === key)
          fail(`field ${key} cannot depend on itself.`);
        const collectOnlyIf = collectRule
          ? flowRuleText(collectRule)
          : flowText(
              collect.onlyIf,
              ATTENDANCE_FLOW_LIMITS.onlyIf,
              'collects.onlyIf',
            );
        if (collectRule)
          rules.push({ rule: collectRule, where: `field ${key}` });
        if (
          collect.source !== undefined &&
          collect.source !== null &&
          collect.source !== 'offers'
        )
          fail(`field ${key} has an unknown source.`);
        const alternative = parseAlternative(collect.alternative, key);
        if (alternative) {
          if (collectKeys.has(alternative.key))
            fail(`field key ${alternative.key} repeats in the flow.`);
          collectKeys.add(alternative.key);
        }
        collects.push({
          key,
          label,
          ...(collectOnlyIf ? { onlyIf: collectOnlyIf } : {}),
          ...(collectRule ? { rule: collectRule } : {}),
          ...(collect.source === 'offers' ? { source: 'offers' as const } : {}),
          ...(alternative ? { alternative } : {}),
        });
      }
      if (collects.length) node.collects = collects;
    }

    const next = item.next;
    if (next !== undefined && next !== null && next !== '') {
      if (typeof next !== 'string' || !FLOW_ID.test(next))
        fail(`step ${id} has an invalid next.`);
      if (spec.terminal || type === 'branch')
        fail(`a ${type} step has no next.`);
      node.next = next;
    }

    if (item.branches !== undefined && item.branches !== null) {
      if (
        type !== 'branch' &&
        Array.isArray(item.branches) &&
        item.branches.length
      )
        fail(`only a branch step has branches.`);
    }
    if (type === 'branch') {
      const list = Array.isArray(item.branches)
        ? (item.branches as unknown[])
        : [];
      if (
        list.length < ATTENDANCE_FLOW_LIMITS.branchesMin ||
        list.length > ATTENDANCE_FLOW_LIMITS.branchesMax
      )
        fail(
          `branch step ${id} needs ${ATTENDANCE_FLOW_LIMITS.branchesMin} to ${ATTENDANCE_FLOW_LIMITS.branchesMax} branches.`,
        );
      const branches: AttendanceFlowBranch[] = [];
      for (const rawBranch of list) {
        const branch =
          rawBranch &&
          typeof rawBranch === 'object' &&
          !Array.isArray(rawBranch)
            ? (rawBranch as Record<string, unknown>)
            : {};
        const branchId = branch.id;
        if (
          typeof branchId !== 'string' ||
          !FLOW_ID.test(branchId) ||
          branchId.length > ATTENDANCE_FLOW_LIMITS.id ||
          branches.some((candidate) => candidate.id === branchId)
        )
          fail(`branch id in step ${id} is invalid or repeats.`);
        const label = flowText(
          branch.label,
          ATTENDANCE_FLOW_LIMITS.branchLabel,
          'branches.label',
        );
        const branchRule = parseFlowRule(branch.rule, `branch ${branchId}`);
        const when = branchRule
          ? flowRuleText(branchRule)
          : flowText(
              branch.when,
              ATTENDANCE_FLOW_LIMITS.branchWhen,
              'branches.when',
            );
        if (!label || !when) fail(`branch ${branchId} needs label and when.`);
        if (branchRule)
          rules.push({ rule: branchRule, where: `branch ${branchId}` });
        if (typeof branch.to !== 'string' || !FLOW_ID.test(branch.to))
          fail(`branch ${branchId} has an invalid target.`);
        branches.push({
          id: branchId,
          label: label,
          when: when,
          ...(branchRule ? { rule: branchRule } : {}),
          to: branch.to,
        });
      }
      node.branches = branches;
    }

    if (item.handoff !== undefined && item.handoff !== null) {
      if (type !== 'handoff') fail(`only a handoff step has handoff settings.`);
      const settings =
        typeof item.handoff === 'object' && !Array.isArray(item.handoff)
          ? (item.handoff as Record<string, unknown>)
          : fail('handoff must be an object.');
      const reason = flowText(
        settings.reason,
        ATTENDANCE_FLOW_LIMITS.handoffReason,
        'handoff.reason',
      );
      node.handoff = {
        ...(reason ? { reason } : {}),
        ...(typeof settings.summaryRequired === 'boolean'
          ? { summaryRequired: settings.summaryRequired }
          : {}),
      };
    }
    nodes.push(node);
  }

  assertFlowRulesExist(rules, collectKeys, options.businessMode);

  const entryNodeId = input.entryNodeId;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (typeof entryNodeId !== 'string' || !byId.has(entryNodeId))
    fail('entryNodeId must be a step.');
  // Tree: every step except the entry is the target of exactly one `next` or
  // branch, and every step is reachable from the entry.
  const references = new Map<string, number>();
  for (const node of nodes) {
    const targets = [
      ...(node.next ? [node.next] : []),
      ...(node.branches ?? []).map((branch) => branch.to),
    ];
    for (const target of targets) {
      if (!byId.has(target)) fail(`step ${node.id} points to a missing step.`);
      if (target === entryNodeId || target === node.id)
        fail('the flow cannot loop back.');
      references.set(target, (references.get(target) ?? 0) + 1);
    }
  }
  for (const [target, count] of references)
    if (count > 1)
      fail(`step ${target} has more than one parent (branches do not merge).`);
  const reached = new Set<string>();
  const walk = (id: string, branchDepth: number) => {
    reached.add(id);
    const node = byId.get(id) as AttendanceFlowNode;
    const depth = branchDepth + (node.type === 'branch' ? 1 : 0);
    if (depth > ATTENDANCE_FLOW_LIMITS.branchDepth)
      fail(
        `branches nest at most ${ATTENDANCE_FLOW_LIMITS.branchDepth} levels.`,
      );
    if (node.next) walk(node.next, depth);
    for (const branch of node.branches ?? []) walk(branch.to, depth);
  };
  walk(entryNodeId, 0);
  if (reached.size !== nodes.length)
    fail('every step must be reachable from the entry step.');
  // The checklist marker only survives while the flow is a straight line: a
  // canvas edit that adds a branch silently turns it into a plain flow.
  const origin =
    input.origin === 'checklist' && isLinearAttendanceFlow(nodes)
      ? ({ origin: 'checklist' } as const)
      : {};
  return { version: 1, ...origin, entryNodeId: entryNodeId, nodes };
}

/** No branch: with the tree check, the steps form a single chain. */
export function isLinearAttendanceFlow(
  nodes: readonly AttendanceFlowNode[],
): boolean {
  return nodes.every(
    (node) => node.type !== 'branch' && !node.branches?.length,
  );
}

function boundedText(
  value: unknown,
  max: number,
  field: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string')
    throw new AgentAttendanceInvalidError(`${field} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length > max)
    throw new AgentAttendanceInvalidError(
      `${field} accepts at most ${max} characters.`,
    );
  return trimmed || undefined;
}

/** snake_case ASCII key, the shape the playbook and the CRM target accept. */
export function attendanceFieldKey(source: string): string {
  const key = source
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48)
    .replace(/_+$/g, '');
  return key || 'info';
}

function uniqueKey(source: string, taken: AgentAttendanceEssentialInfo[]) {
  const base = attendanceFieldKey(source);
  let key = base;
  for (let n = 2; taken.some((item) => item.key === key); n += 1)
    key = `${base}_${n}`;
  return key;
}

/**
 * How one agent attends: what counts as success, the invitation it makes, the
 * ordered list of information it collects (its script), when it calls a person
 * and the business's own instructions. Edited in the agent's "Atendimento" tab
 * and stored in `behaviorConfig.attendance` (jsonb, no migration).
 *
 * Absent fields fall back to the company context (`qualification.*`,
 * `service.handoffRules`), which still reaches the model as company data.
 */
export type AgentAttendanceEssentialInfo = {
  key: string;
  label: string;
  /** Free-text condition ("só se for entrega"); the model decides when it holds. */
  onlyIf?: string;
};

export type AgentResponseLength = 'short' | 'balanced' | 'detailed';

export type AgentAttendance = {
  version: 1;
  successDefinition?: string;
  cta?: string;
  essentialInfo?: AgentAttendanceEssentialInfo[];
  handoffWhen?: AgentHandoffWhenKey[];
  handoffWhenText?: string;
  instructions?: string;
  responseLength?: AgentResponseLength;
};

export const AGENT_ATTENDANCE_LIMITS = {
  successDefinition: 200,
  cta: 120,
  essentialInfo: 10,
  essentialLabel: 80,
  essentialOnlyIf: 120,
  handoffWhenText: 500,
  instructions: 1500,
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

  return Object.keys(result).length > 1 ? result : undefined;
}

/** Lenient read for the runtime: invalid stored data is ignored, never thrown. */
export function readAgentAttendance(value: unknown): AgentAttendance | null {
  try {
    return normalizeAgentAttendance(value) ?? null;
  } catch {
    return null;
  }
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

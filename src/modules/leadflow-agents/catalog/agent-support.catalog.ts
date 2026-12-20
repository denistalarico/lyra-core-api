/**
 * How the Support agent resolves, hands off and stops (AG9, R3 of the agents
 * plan).
 *
 * The vocabulary is closed and ours. The model only reports what its own reply
 * is (`AgentDecisionV1.support.turn`) and which sensitive subject the contact
 * raised (`support.sensitive_topic`); when a person must take over is decided by
 * `inbox/runtime/agent-support.ts` from the counters the conversation keeps.
 * What the operator may choose lives in `behaviorConfig.attendance.support`
 * (jsonb, no migration): which sensitive subjects go to a person.
 *
 * "Resolved" is not here: it is the contact confirming (`disposition:
 * done_success`, F7A), so the two features share one confirmation.
 */

/** What the agent's reply does in the support conversation. */
export const SUPPORT_TURNS = [
  'solution',
  'clarification',
  'no_basis',
  'none',
] as const;

export type SupportTurn = (typeof SUPPORT_TURNS)[number];

export function isSupportTurn(value: unknown): value is SupportTurn {
  return (
    typeof value === 'string' &&
    (SUPPORT_TURNS as readonly string[]).includes(value)
  );
}

/** What the model reads to classify; written by us. */
export const SUPPORT_TURN_SPEC: Record<SupportTurn, string> = {
  solution:
    'a reply dá a resposta, o passo a passo ou a orientação para o problema do contato, com base no contexto da empresa (conta como uma tentativa de solução)',
  clarification:
    'a reply só pergunta algo para entender o problema, ou explica de novo um passo que o contato não entendeu, sem trazer uma solução nova (não conta como tentativa)',
  no_basis:
    'a resposta que o contato precisa não está no contexto da empresa: a reply diz que não tem essa informação por aqui, sem inventar, e pergunta o que falta para entender ou oferece chamar uma pessoa',
  none: 'a reply não resolve nem investiga um problema: cumprimento, agradecimento, despedida ou conversa social',
};

/** Subjects a person must handle when the company turns the switch on. */
export const SUPPORT_SENSITIVE_TOPICS = [
  'billing',
  'refund',
  'cancellation',
  'legal',
] as const;

export type SupportSensitiveTopic = (typeof SUPPORT_SENSITIVE_TOPICS)[number];

export function isSupportSensitiveTopic(
  value: unknown,
): value is SupportSensitiveTopic {
  return (
    typeof value === 'string' &&
    (SUPPORT_SENSITIVE_TOPICS as readonly string[]).includes(value)
  );
}

export const SUPPORT_SENSITIVE_TOPIC_SPEC: Record<
  SupportSensitiveTopic,
  {
    /** Operator-facing name of the switch. */
    label: string;
    /** What the model reads to classify; written by us. */
    description: string;
  }
> = {
  billing: {
    label: 'Cobrança',
    description:
      'cobrança, fatura, boleto, valor cobrado, pagamento em atraso ou cobrança indevida',
  },
  refund: {
    label: 'Reembolso',
    description: 'pedido de reembolso, estorno ou devolução do dinheiro',
  },
  cancellation: {
    label: 'Cancelamento',
    description: 'pedido de cancelar contrato, plano, assinatura ou serviço',
  },
  legal: {
    label: 'Assunto jurídico',
    description:
      'ameaça de processo, Procon, advogado, notificação ou qualquer questão jurídica',
  },
};

/** The operator's part (`behaviorConfig.attendance.support`). */
export type AgentSupportSettings = {
  /**
   * The sensitive subjects that always go to a person. Absent = none: an agent
   * saved before AG9 keeps behaving as it did. A new Support agent is born with
   * all of them on (`DEFAULT_SUPPORT_SENSITIVE_TOPICS`).
   */
  sensitiveTopics?: SupportSensitiveTopic[];
};

/** Materialized on a new Support agent; never applied to a stored one. */
export const DEFAULT_SUPPORT_SENSITIVE_TOPICS: readonly SupportSensitiveTopic[] =
  SUPPORT_SENSITIVE_TOPICS;

/**
 * Platform limits, not configurable by the client (R3). The server enforces
 * them whatever the model answers.
 */
export const SUPPORT_LIMITS = {
  /** Solution attempts the agent gets; the next one goes to a person. */
  solutionAttempts: 2,
  /** `no_basis` replies in a row before a person takes over (one clarification). */
  noBasisBeforeHandoff: 1,
  /** The contact asks the same question this many times in all: a person takes over. */
  repeatedQuestion: 3,
  /** Replies the agent gives in one attendance; the next offers a person. */
  repliesPerConversation: 12,
  /** Replies the agent gives one contact in 24 hours, over every conversation. */
  repliesPerContactPerDay: 30,
} as const;

/** `handoff_reason` the server writes for each closed-list transfer. */
export const SUPPORT_HANDOFF_REASONS = {
  unresolved: 'support:unresolved',
  noBasis: 'support:no_basis',
  repeatedQuestion: 'support:repeated_question',
  replyLimit: 'support:reply_limit',
  sensitive: (topic: SupportSensitiveTopic) => `support:sensitive:${topic}`,
} as const;

export function resolveSupportSettings(
  attendance: { support?: AgentSupportSettings } | null | undefined,
): { sensitiveTopics: SupportSensitiveTopic[] } {
  return { sensitiveTopics: [...(attendance?.support?.sensitiveTopics ?? [])] };
}

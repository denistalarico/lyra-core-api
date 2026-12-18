/**
 * The "Filtro de mensagens" of an agent (§8B.3): who is writing, as the model
 * classifies it, and what the operator may configure.
 *
 * The vocabulary is closed and ours. The model only classifies
 * (`AgentDecisionV1.inbound_kind`); what the server does with it is decided by
 * `inbox/runtime/inbound-classification.ts`. Stored in
 * `behaviorConfig.attendance.inboundFilter` (jsonb, no migration).
 */
export const INBOUND_KINDS = [
  'customer',
  'marketing',
  'spam',
  'automated',
  'unclear',
] as const;

export type InboundKind = (typeof INBOUND_KINDS)[number];

export function isInboundKind(value: unknown): value is InboundKind {
  return (
    typeof value === 'string' &&
    (INBOUND_KINDS as readonly string[]).includes(value)
  );
}

/** What the model reads to classify; written by us. */
export const INBOUND_KIND_SPEC: Record<InboundKind, string> = {
  customer:
    'uma pessoa que quer falar com a empresa: pergunta, pede, reclama, responde ou só cumprimenta ("oi", "bom dia"); é o padrão',
  marketing:
    'quem escreve está oferecendo algo à empresa ou divulgando: serviço (tráfego pago, sites, agência), crédito, investimento, renda extra, apostas, promoção',
  spam: 'golpe, corrente, mensagem sem sentido ou em massa sem relação com a empresa',
  automated:
    'sistema, robô ou resposta automática: código, aviso, menu de atendimento, autorresposta de outra empresa',
  unclear:
    'não dá para saber se é cliente ou disparo (só um link ou uma imagem promocional, texto genérico que parece abrir uma oferta)',
};

export const INBOUND_FILTER_SENSITIVITIES = ['balanced', 'strict'] as const;

export type InboundFilterSensitivity =
  (typeof INBOUND_FILTER_SENSITIVITIES)[number];

export type AgentInboundFilter = {
  /** Absent = `balanced`. */
  sensitivity?: InboundFilterSensitivity;
  /** The company's own words that mark a first message as marketing. */
  expressions?: string[];
};

export const INBOUND_FILTER_LIMITS = {
  expressions: 20,
  expressionText: 80,
  /** Shorter than this would match half of the ordinary messages. */
  expressionMinText: 4,
} as const;

export function resolveInboundFilterSettings(
  filter: AgentInboundFilter | null | undefined,
) {
  return {
    // Always on: the conversation stays in the Inbox with "Não é spam".
    enabled: true,
    sensitivity: filter?.sensitivity ?? ('balanced' as const),
    expressions: filter?.expressions ?? [],
  };
}

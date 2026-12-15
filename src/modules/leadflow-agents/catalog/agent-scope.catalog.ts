/**
 * The subjects a conversation can be about, and what an agent does with the ones
 * its role does not cover (§4.11 of the attendance plan: support does not sell,
 * sales does not provide support).
 *
 * The vocabulary is closed and ours: the model classifies the contact's request
 * into one of these (`AgentDecisionV1.intent`), the role decides which it
 * handles (`agent-role-policy.catalog.ts`), and the operator only chooses how
 * the rest is redirected (`behaviorConfig.attendance.scope`, jsonb, no
 * migration). Nothing the operator types ever reaches the trusted prompt layer:
 * the channel text is sent by the server, not by the model.
 */

export const AGENT_INTENTS = [
  'sales_interest',
  'support_request',
  'order_or_reservation_status',
  'information',
  'other',
] as const;

export type AgentIntent = (typeof AGENT_INTENTS)[number];

export function isAgentIntent(value: unknown): value is AgentIntent {
  return (
    typeof value === 'string' &&
    (AGENT_INTENTS as readonly string[]).includes(value)
  );
}

export const AGENT_INTENT_SPEC: Record<
  AgentIntent,
  {
    /** Operator-facing name, for the "Fora do meu assunto" section. */
    label: string;
    /** What the model reads to classify; written by us. */
    description: string;
    /** Suffix of `handoff_reason = route:<routeKey>`. */
    routeKey: string;
  }
> = {
  sales_interest: {
    label: 'Compras e orçamentos',
    description:
      'quer comprar, contratar, saber preço, pedir orçamento ou agendar para contratar',
    routeKey: 'sales',
  },
  support_request: {
    label: 'Suporte',
    description:
      'relata problema com o que já comprou ou contratou, pede garantia, reclama, pede segunda via ou tem dúvida de uso',
    routeKey: 'support',
  },
  order_or_reservation_status: {
    label: 'Andamento de pedido ou reserva',
    description:
      'pergunta pela situação de um pedido, entrega, reserva ou agendamento já feito',
    routeKey: 'orders',
  },
  information: {
    label: 'Informações gerais',
    description:
      'quer uma informação geral do negócio: horário, endereço, cardápio, como funciona',
    routeKey: 'information',
  },
  other: {
    label: 'Outro assunto',
    description:
      'cumprimento, agradecimento, assunto fora do negócio ou mensagem sem pedido claro',
    routeKey: 'other',
  },
};

/**
 * `inform_channel`: the server sends the company's own text (a number, a link,
 * an e-mail) and the agent does not touch the subject. `handoff_team`: the
 * conversation goes to a person with `handoff_reason = route:<subject>`.
 */
export const AGENT_REDIRECT_MODES = ['inform_channel', 'handoff_team'] as const;

export type AgentRedirectMode = (typeof AGENT_REDIRECT_MODES)[number];

export type AgentScopeRedirect = {
  mode: AgentRedirectMode;
  /** The text sent to the contact; only for `inform_channel`. */
  text?: string;
};

/** The operator's part of the scope (`behaviorConfig.attendance.scope`). */
export type AgentScope = {
  /**
   * Which subjects the agent handles. Honoured only by the `custom` role; the
   * other roles have a fixed set. `other` is always handled.
   */
  handles?: AgentIntent[];
  /** How each subject the agent does not handle is redirected. */
  redirects?: Partial<Record<AgentIntent, AgentScopeRedirect>>;
};

export const AGENT_SCOPE_LIMITS = {
  /** Enough for a number plus a sentence; it is a message, not a page. */
  channelText: 300,
} as const;

/** Said to the contact when the server hands the conversation to a person. */
export const AGENT_SCOPE_HANDOFF_REPLY =
  'Vou chamar uma pessoa da nossa equipe para continuar com você por aqui.';

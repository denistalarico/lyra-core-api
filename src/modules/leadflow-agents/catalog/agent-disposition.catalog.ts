/**
 * How a conversation can end, from the agent's point of view (§8A.3 of the
 * attendance plan).
 *
 * The vocabulary is closed and ours. The model only classifies the language of
 * the last message (`AgentDecisionV1.disposition`); what the server does with
 * it — stop the follow-up, stay silent, close, mark the card lost — is decided
 * by `inbox/runtime/agent-disposition.ts`, from the role, the evidence and the
 * confidence. Nothing here is operator-editable.
 *
 * `out_of_service_area` is not in the list on purpose: the plan derives it in
 * the server from a structured list of cities, and the company context only has
 * a free-text "service area". Until that list exists the agent cannot conclude
 * "outside the area" (D18).
 */
export const AGENT_DISPOSITIONS = [
  'continue',
  'acknowledgement',
  'done_success',
  'declined',
  'out_of_scope_topic',
] as const;

export type AgentDisposition = (typeof AGENT_DISPOSITIONS)[number];

export function isAgentDisposition(value: unknown): value is AgentDisposition {
  return (
    typeof value === 'string' &&
    (AGENT_DISPOSITIONS as readonly string[]).includes(value)
  );
}

/** What the model reads to classify; written by us. */
export const AGENT_DISPOSITION_SPEC: Record<AgentDisposition, string> = {
  continue:
    'o atendimento segue: pergunta, dúvida, objeção, adiamento, recusa de uma opção ou oferta específica, ou qualquer assunto em andamento; é o padrão',
  acknowledgement:
    'a mensagem só confirma ou agradece ("ok", "combinado", "valeu", "obrigado", 👍), sem pergunta nova e sem responder a uma pergunta que você fez',
  done_success:
    'o objetivo do seu papel foi cumprido e o próprio contato confirmou que não falta nada (problema resolvido, pedido concluído, "era só isso, resolveu"); responder a uma pergunta de quem ainda pode comprar é continue',
  declined:
    'o contato recusa o relacionamento todo, não só uma oferta ("não tenho interesse em nada", "não me chame mais", "foi engano", "número errado", "cliquei sem querer")',
  out_of_scope_topic:
    'o contato pede algo que a empresa não oferece e que não tem relação com o que ela faz',
};

/** Loss reasons the server records when it marks a card lost on its own. */
export const AGENT_DISPOSITION_LOSS_REASONS = {
  declined: 'no_longer_interested',
  wrong_contact: 'wrong_contact',
  out_of_scope_topic: 'out_of_scope',
} as const;

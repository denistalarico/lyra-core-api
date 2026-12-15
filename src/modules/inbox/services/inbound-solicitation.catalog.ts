/**
 * Versioned catalog of obvious unsolicited inbound: marketing, spam and
 * automatic messages (§8B.3, layer 1).
 *
 * Only strong evidence belongs here. A match silences the agent, so a lead
 * written off by mistake gets no answer until a person says "not spam": when in
 * doubt, leave it out. Offers that need judgement (services, credit, promotion
 * with a link) are for the model to classify (F8A, `inbound-classification.ts`),
 * not for these rules.
 *
 * Bump the version when a rule changes so a flag can be traced to the rules
 * that were in force.
 */
export const LEADFLOW_SOLICITATION_CATALOG_VERSION = 2;

export type InboundSolicitationKind = 'marketing' | 'spam' | 'automated';

export type InboundSolicitationSignal =
  | 'unsubscribe_footer'
  | 'one_time_code'
  | 'automatic_message'
  | 'automatic_notice'
  | 'bulk_sender_id'
  | 'auto_attendant'
  | 'repeated_loop'
  /** An expression the company listed in the agent's message filter. */
  | 'company_expression'
  /** Layer 2: the model's `inbound_kind`, applied by the runtime. */
  | 'model_classification';

export interface InboundSolicitationMatch {
  kind: InboundSolicitationKind;
  signal: InboundSolicitationSignal;
}

/** Short repeats ("oi", "alô") are an impatient person, not a loop. */
export const LOOP_MIN_LENGTH = 20;
export const LOOP_MIN_MESSAGES = 4;
export const LOOP_WINDOW_MS = 5 * 60 * 1000;

/** Campaign footers: the keyword and what it is for, never the word alone. */
const UNSUBSCRIBE_FOOTERS = [
  /\b(responda|envie|digite|mande)( a palavra)? (sair|parar|stop|remover|descadastrar) (para|caso|se)\b/,
  /\bpara (nao (mais )?receber|parar de receber)( mais)?( (nossas?|essas?|estas?))? (mensagens|ofertas|promocoes|novidades|comunicados)\b[^?]{0,50}\b(responda|envie|digite|mande|clique|acesse)\b/,
  /\b(responda|envie|digite|clique|acesse)\b[^?]{0,50}\bpara (se descadastrar|descadastrar|parar de receber (mensagens|ofertas|promocoes|novidades)|nao (mais )?receber (mais )?(nossas )?(mensagens|ofertas|promocoes|novidades))\b/,
  /\b(reply|text|txt|send) stop to (unsubscribe|opt ?out|cancel|end|stop)\b/,
  /\b(click|tap)( here)? to unsubscribe\b/,
];

const DO_NOT_SHARE =
  /\b(nao (o )?(compartilhe|informe|repasse)|do not share|dont share)\b/;
const OWN_CODE = [
  /\b(seu|your) (\w+ )?(codigo|code)\b[^.?!\d]{0,40}(:|\be\b|\bis\b) ?\d{4,8}\b/,
  /\b\d{4,8} (e|is) (o )?(seu|your) (\w+ )?(codigo|code)\b/,
];

const AUTOMATIC_MESSAGE = [
  /\b(esta|essa) e uma mensagem automatica\b/,
  /\bmensagem automatica\W{1,3}(por favor,? )?nao (precisa )?respond/,
  /\bnao responda (a )?(esta|essa) mensagem\b/,
  /\b(do not|dont) reply to this (message|text|sms)\b/,
];

const AUTOMATIC_NOTICE =
  /\b(sua|seu) (fatura|boleto|pedido|pagamento|encomenda|entrega)\b[^?]{0,80}\b(esta disponivel|vence (em|hoje|amanha)|foi (aprovad|confirmad|enviad|postad)[oa]|saiu para entrega)\b/;

const AUTO_ATTENDANT = [
  /\b(este|esse) e um atendimento (automatico|automatizado)\b/,
  /\bdigite [0-9] para\b/,
  /\bdigite o numero da opcao\b/,
  /\bescolha uma das opcoes abaixo\b/,
];

const LINK = /(https?:\/\/|www\.)\S+/;

function normalize(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLocaleLowerCase('pt-BR')
    .replace(/[*_~"'“”‘’]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Whole words only: "sol" must not match "solicito". */
function containsExpression(text: string, expression: string): boolean {
  const needle = normalize(expression).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return Boolean(
    needle &&
    new RegExp(`(?<![\\p{L}\\p{N}])${needle}(?![\\p{L}\\p{N}])`, 'u').test(
      text,
    ),
  );
}

/** Automatic answering systems, recognizable at any point of a conversation. */
export function matchAutoAttendant(
  content: string,
): InboundSolicitationMatch | null {
  const text = normalize(content);
  return AUTO_ATTENDANT.some((rule) => rule.test(text))
    ? { kind: 'automated', signal: 'auto_attendant' }
    : null;
}

/** Rules for the first inbound of a conversation with an unknown sender. */
export function matchFirstInbound(input: {
  channelType: string;
  senderId: string;
  content: string;
  /** The company's own expressions from the agent's message filter. */
  expressions?: string[];
}): InboundSolicitationMatch | null {
  // Alphanumeric senders and short codes are machines; people have numbers.
  if (input.channelType === 'sms') {
    const sender = input.senderId.replace(/[\s()+.-]/g, '');
    if (/[a-z]/i.test(sender) || /^\d{3,6}$/.test(sender)) {
      return { kind: 'automated', signal: 'bulk_sender_id' };
    }
  }
  const text = normalize(input.content);
  if (!text) return null;
  if (input.expressions?.some((item) => containsExpression(text, item))) {
    return { kind: 'marketing', signal: 'company_expression' };
  }
  if (UNSUBSCRIBE_FOOTERS.some((rule) => rule.test(text))) {
    return { kind: 'marketing', signal: 'unsubscribe_footer' };
  }
  const asks = /[?？]/u.test(text);
  if (
    /\b(codigo|code|otp|token|pin)\b/.test(text) &&
    /\b\d{4,8}\b/.test(text) &&
    (DO_NOT_SHARE.test(text) ||
      (!asks && OWN_CODE.some((rule) => rule.test(text))))
  ) {
    return { kind: 'automated', signal: 'one_time_code' };
  }
  if (
    !asks &&
    text.length >= 40 &&
    AUTOMATIC_MESSAGE.some((rule) => rule.test(text))
  ) {
    return { kind: 'automated', signal: 'automatic_message' };
  }
  // A billing or delivery notice brings its link; a customer asking does not.
  if (LINK.test(text) && AUTOMATIC_NOTICE.test(text)) {
    return { kind: 'automated', signal: 'automatic_notice' };
  }
  return matchAutoAttendant(input.content);
}

/** Near-identical: protocol numbers and punctuation do not tell texts apart. */
export function loopFingerprint(content: string): string | null {
  const text = normalize(content)
    .replace(/\d+/g, '#')
    .replace(/[^\p{L}#]+/gu, ' ')
    .trim();
  return text.length >= LOOP_MIN_LENGTH ? text : null;
}

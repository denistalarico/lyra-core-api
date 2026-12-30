import type { OrionPeriod } from '../orion/tools/orion-period';
import type {
  OrionAnalysisTopic,
  OrionQueryIntent,
} from './orion-assistant.intents';

/** The ready-made texts of the Orion (layer 1) and of its refusals. */

/** Where the UI may take the person from an answer; ids only of their data. */
export type OrionLink = {
  target:
    | 'billing'
    | 'invoice'
    | 'contract'
    | 'approvals'
    | 'tasks'
    | 'conversations'
    | 'crm'
    | 'appointments'
    | 'planner'
    | 'analytics';
  id?: string;
};

export type OrionAnswer = { text: string; links: OrionLink[] };

const SUBJECT: Record<OrionQueryIntent, string> = {
  invoices: 'ver faturas',
  contract: 'ver o contrato',
  approvals: 'ver aprovações',
  tasks: 'ver tarefas',
  conversations: 'ver as conversas de atendimento',
  opportunities: 'ver oportunidades',
  response_time: 'ver o tempo de resposta',
  handoffs: 'ver as passagens para humano',
  appointments: 'ver compromissos',
  social: 'ver os números das redes sociais',
  agent_status: 'ver os agentes',
};

const EXAMPLE: Record<OrionQueryIntent, string> = {
  invoices: '"minhas faturas"',
  contract: '"meu contrato"',
  approvals: '"o que tenho para aprovar?"',
  tasks: '"meus prazos"',
  conversations: '"conversas de hoje"',
  opportunities: '"oportunidades da semana"',
  response_time: '"tempo de resposta de hoje"',
  handoffs: '"transferências de hoje"',
  appointments: '"meus compromissos"',
  social: '"como estão as redes sociais?"',
  agent_status: '"o agente está ativo?"',
};

const PERIOD: Record<OrionPeriod, string> = {
  today: 'Hoje',
  yesterday: 'Ontem',
  last_7_days: 'Nos últimos 7 dias',
  last_30_days: 'Nos últimos 30 dias',
  this_month: 'Neste mês',
  last_month: 'No mês passado',
};

export const periodLabel = (period: OrionPeriod) => PERIOD[period];

/** "Ana, texto" — or "Texto" when the name is unknown. */
export function greet(firstName: string | null, text: string): string {
  return firstName
    ? `${firstName}, ${text}`
    : text.charAt(0).toUpperCase() + text.slice(1);
}

export function money(value: unknown, currency: string | null): string {
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: currency || 'BRL',
  }).format(Number(value ?? 0));
}

/** `YYYY-MM-DD` and dates at midnight keep their calendar day. */
export function day(value: unknown): string {
  if (!value) return 'sem data';
  const iso =
    value instanceof Date ? value.toISOString() : String(value as string);
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : 'sem data';
}

export function duration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ''}`;
}

export const plural = (count: number, one: string, many: string) =>
  `${count.toLocaleString('pt-BR')} ${count === 1 ? one : many}`;

export function deniedText(
  firstName: string | null,
  intent: OrionQueryIntent,
  principal: 'agency' | 'client_area',
): string {
  const who =
    principal === 'client_area'
      ? 'o responsável pela conta da sua empresa'
      : 'um administrador da agência';
  return greet(
    firstName,
    `seu acesso não permite ${SUBJECT[intent]}. Quem pode liberar é ${who}.`,
  );
}

export const INACTIVE_TEXT =
  'Esse recurso não está ativo para a sua empresa. Se quiser conhecer, fale com a sua agência.';

export const UNAVAILABLE_TEXT =
  'Não consegui consultar isso agora. Tente de novo em instantes.';

export const NOT_MY_AREA_TEXT =
  'Isso não é da minha área. O Orion pode te ajudar.';

export const DAILY_LIMIT_TEXT =
  'Por hoje cheguei ao limite de perguntas que preciso interpretar. Volte amanhã, ou pergunte de forma direta, como "meus prazos".';

export const PRIVATE_ONLY_TEXT = 'Isso eu te atendo na nossa conversa privada.';

export function greetingText(firstName: string | null): string {
  return greet(firstName, 'oi! Sou o Orion. O que você quer consultar?');
}

/** Examples only of what this person can actually ask. */
export function examplesText(
  lead: string,
  allowed: readonly OrionQueryIntent[],
): string {
  if (!allowed.length) return lead;
  return `${lead} Você pode perguntar, por exemplo: ${allowed
    .slice(0, 4)
    .map((intent) => EXAMPLE[intent])
    .join(', ')}.`;
}

export const ANALYSIS_TEXT =
  'Análises com IA ainda não estão disponíveis aqui.';

/** Asks for the whole request: the Orion keeps no memory of the question. */
export const ANALYSIS_TOPIC_QUESTION =
  'posso analisar o atendimento, as vendas ou as redes sociais. Peça com o assunto, por exemplo: "analise as vendas". Se foi algo do sistema que não funcionou, diga o que foi: isso não usa crédito.';

const RESULTS_EXAMPLE: Record<OrionAnalysisTopic, [string, string]> = {
  service: ['"conversas de hoje"', '"analise o atendimento"'],
  sales: ['"oportunidades da semana"', '"analise as vendas"'],
  social: ['"como estão as redes sociais?"', '"analise as redes sociais"'],
};

/** A client's open question about results, with the subject already known. */
export function resultsQuestion(topic: OrionAnalysisTopic): string {
  const [numbers, analysis] = RESULTS_EXAMPLE[topic];
  return `para ver os números, pergunte direto, como ${numbers}. Para uma análise, que usa 1 crédito, peça ${analysis}. Se é dúvida ou falha do sistema, diga o que foi: isso não usa crédito.`;
}

/** A failure or how-to where there is no free turn to answer it. */
export const CLIENT_SUPPORT_TEXT =
  'isso é sobre o sistema, não é análise, e não usa crédito. Ainda não sei resolver por aqui: conte à agência o que aconteceu, pelo chat.';
export const AGENCY_SUPPORT_TEXT =
  'ainda não sei resolver isso por aqui. Veja a Central de Ajuda ou fale com o suporte.';

/** In the channel the agency is already reading. */
export const CHANNEL_SUPPORT_TEXT =
  'ainda não consigo verificar isso por aqui. Conte nesta conversa a tela, o horário e a mensagem de erro, para a equipe ver.';

export const NO_CREDITS_TEXT =
  'As análises de IA deste mês acabaram. Elas voltam no dia 1º.';

export const ACTION_TEXT =
  'Isso eu ainda não faço por aqui, então não alterei nada. Você consegue fazer na tela do próprio assunto.';

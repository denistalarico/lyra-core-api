import {
  addDays,
  zonedDay,
  zonedInstant,
  type OrionCalendarDay,
} from '../orion/tools/orion-period';
// Type only: this file is read at boot by the intent rules and stays a leaf.
import type { OrionProposalIntent } from '../orion/tools/orion-proposal.service';

/**
 * F9 — the actions of the Orion: what each one is called, what it needs from
 * the person and how a sentence in Portuguese is read without AI (D23). The
 * permission, the validation and the execution of each intent live with the
 * operations actions (`operationsActionRequirement`, `normalizeDomainAction`,
 * the executor), which call the service of the screen's button.
 *
 * What D22 forbids has no entry here, so nothing can run it.
 */
export const ORION_ACTIONS: Record<
  OrionProposalIntent,
  {
    /** "seu acesso não permite {label}". */
    label: string;
    required: readonly string[];
    /** What to say when something is missing. */
    ask: string;
  }
> = {
  pause_agent: {
    label: 'pausar agentes',
    required: ['agent'],
    ask: 'para pausar, diga o agente e, se quiser, até quando: "pause o agente Bia até sexta".',
  },
  activate_agent: {
    label: 'ativar agentes',
    required: ['agent'],
    ask: 'para ativar, diga o nome do agente: "ative o agente Bia".',
  },
  create_contact: {
    label: 'criar contatos',
    required: ['name'],
    ask: 'para criar o contato, diga o nome: "crie o contato Ana Souza, telefone 11 99999-0000".',
  },
  update_contact_fields: {
    label: 'alterar contatos',
    required: ['contact', 'fields'],
    ask: 'para alterar um contato, diga quem, o quê e o novo valor: "mude o cargo de Ana Souza para Gerente". Por aqui dá para mudar nome, sobrenome e cargo.',
  },
  move_opportunity: {
    label: 'mover oportunidades',
    required: ['opportunity', 'stage'],
    ask: 'para mover, diga a oportunidade e a etapa: "mova a oportunidade Loja Sul para Proposta".',
  },
  create_appointment: {
    label: 'criar compromissos',
    required: ['title', 'startAt'],
    ask: 'para marcar, diga com quem, o dia e a hora: "marque uma reunião com Ana Souza amanhã às 15h".',
  },
};

export const ORION_ACTION_INTENTS = Object.keys(
  ORION_ACTIONS,
) as OrionProposalIntent[];

/** D22 — where the person does it, in the Client Area and in the Agency. */
export const ORION_FORBIDDEN = {
  payments: ['Financeiro, na própria fatura', 'Financeiro'],
  users: ['Configurações, em Usuários', 'Configurações, em Usuários'],
  integrations: [
    'Configurações, em Apps e integrações',
    'Configurações, em Integrações',
  ],
  deletions: ['na tela do próprio item', 'na tela do próprio item'],
  export: ['na tela do próprio assunto', 'na tela do próprio assunto'],
  messages: ['Conversas, no atendimento', 'Inbox'],
  publish_now: ['Planner, na própria peça', 'Planner, na própria peça'],
  ad_budget: ['Campanhas', 'Campanhas'],
} as const;
export type OrionForbiddenArea = keyof typeof ORION_FORBIDDEN;

export function forbiddenText(
  area: OrionForbiddenArea,
  principal: 'agency' | 'client_area',
): string {
  const path = ORION_FORBIDDEN[area][principal === 'client_area' ? 0 : 1];
  const where = path.startsWith('na ') ? path : `em ${path}`;
  return `Isso eu não faço por aqui, por segurança. Você consegue fazer ${where}.`;
}

export type OrionActionArgs = Record<string, unknown>;

export type OrionActionRequest =
  | { kind: 'forbidden'; area: OrionForbiddenArea }
  /** Recognized, not available by chat yet (tasks, Planner, approvals). */
  | { kind: 'later' }
  | {
      kind: 'action';
      intent: OrionProposalIntent;
      args: OrionActionArgs;
      /** Said but not understood: never guessed. */
      unclear?: string[];
    };

/** What is still missing to propose. */
export function missingArgs(
  request: Extract<OrionActionRequest, { kind: 'action' }>,
): string[] {
  const absent = ORION_ACTIONS[request.intent].required.filter((key) => {
    const value = request.args[key];
    return !value || (key === 'fields' && !Object.keys(value).length);
  });
  return [...new Set([...absent, ...(request.unclear ?? [])])];
}

/**
 * The sentence without accents and in lower case, position by position the
 * same as the original, so a name is cut from what the person typed.
 */
type Sentence = { raw: string; folded: string };

function sentence(text: string): Sentence {
  const raw = text
    .normalize('NFC')
    .replace(/@orion\b[,:;!?]?/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[\s.!?]+$/, '')
    .replace(/[,;]? por favor$/i, '')
    .trim();
  const folded = raw.replace(/./gsu, (char) =>
    char.length > 1 ? char : char.normalize('NFD')[0].toLowerCase()[0],
  );
  return { raw, folded };
}

const cut = (s: Sentence, from: number, to = s.raw.length): Sentence => ({
  raw: s.raw.slice(from, to),
  folded: s.folded.slice(from, to),
});

/** Removes a match, leaving one space where it was. */
function drop(s: Sentence, match: RegExpExecArray): Sentence {
  const end = match.index + match[0].length;
  return {
    raw: `${s.raw.slice(0, match.index)} ${s.raw.slice(end)}`,
    folded: `${s.folded.slice(0, match.index)} ${s.folded.slice(end)}`,
  };
}

/** A name as typed: no surrounding punctuation, quotes or filler. */
function clean(value: string): string | undefined {
  const text = value
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;:.\-"'“”]+|[\s,;:.\-"'“”]+$/g, '')
    .trim();
  return text ? text.slice(0, 160) : undefined;
}

/** The raw text of a capture group (the regex carries the `d` flag). */
function group(s: Sentence, match: RegExpExecArray, index: number): Sentence {
  const range = match.indices?.[index];
  return range ? cut(s, range[0], range[1]) : cut(s, 0, 0);
}

const PREFIX =
  /^(?:(?:por favor|orion|oi|ola|bom dia|boa tarde|boa noite)[,! ]+)*(?:(?:(?:voce|vc) )?(?:pode|poderia|consegue) (?:me )?|(?:eu )?(?:quero|preciso|gostaria|queria) (?:de |que (?:(?:voce|vc) )?)?)?/;

const CREATE_VERB =
  '(?:criar|crie|cria|adicionar|adicione|adiciona|cadastrar|cadastre|cadastra|salvar|salve|salva|incluir|inclua|inclui|registrar|registre|registra)';

/** D22, in this order: the first that matches names the refusal. */
const FORBIDDEN: ReadonlyArray<readonly [OrionForbiddenArea, RegExp]> = [
  [
    'ad_budget',
    /^(?:(?:aumentar|aumente|aumenta|diminuir|diminua|diminui|reduzir|reduza|reduz|mudar|mude|muda|alterar|altere|altera|colocar|coloque|coloca|botar|bote|bota|dobrar|dobre|dobra|ajustar|ajuste|ajusta|definir|defina|define|subir|suba|sobe|baixar|baixe|baixa)\b.*\b(?:verba|orcamento)\b|(?:pausar|pause|pausa|ativar|ative|ativa|ligar|ligue|liga|desligar|desligue|desliga|parar|pare|para|criar|crie|cria|impulsionar|impulsione|impulsiona)\b.{0,20}?\b(?:campanhas?|anuncios?|impulsionamento|post patrocinado))\b|^(?:impulsionar|impulsione|impulsiona)\b/,
  ],
  [
    'users',
    /^(?:adicionar|adicione|adiciona|criar|crie|cria|convidar|convide|convida|remover|remova|remove|excluir|exclua|exclui|apagar|apague|apaga|alterar|altere|altera|mudar|mude|muda|liberar|libere|libera|bloquear|bloqueie|bloqueia|desativar|desative|desativa|dar|de|da|tirar|tire|tira) (?:(?:um|uma|o|a|os|as|novo|nova|mais|as|de|do|da) )*(?:usuarios?|acessos?|permiss\w+|login)\b/,
  ],
  [
    'integrations',
    /^(?:conectar|conecte|conecta|desconectar|desconecte|desconecta|reconectar|reconecte|reconecta|integrar|integre|integra)\b|^(?:configurar|configure|configura|trocar|troque|troca|mudar|mude|muda|alterar|altere|altera|resetar|resete|reseta|redefinir|redefina|redefine|recuperar|recupere|recupera|gerar|gere|gera|desativar|desative|desativa|desligar|desligue|desliga) (?:(?:o|a|minha|meu|um|uma|nova|novo|do|da|de) )*(?:senha|integrac\w+|token|chave de api|whatsapp|instagram|facebook|messenger)\b/,
  ],
  [
    'payments',
    /^(?:pagar|pague|paga|quitar|quite|quita|estornar|estorne|estorna|reembolsar|reembolse|reembolsa|(?:fazer|faca|faz|gerar|gere|gera) (?:um |o )?(?:pagamento|estorno|reembolso|pix))\b/,
  ],
  [
    'export',
    /^(?:exportar|exporte|exporta)\b|^(?:baixar|baixe|baixa|gerar|gere|gera|mandar|mande|manda|enviar|envie|envia|extrair|extraia|extrai)\b.*\b(?:csv|planilha|excel|backup|(?:lista|base) de (?:contatos|leads|clientes))\b/,
  ],
  [
    'publish_now',
    /^(?:publicar|publique|publica|postar|poste|posta)\b(?!.*\b(?:amanha|dia \d|\d{1,2}\/\d|segunda|terca|quarta|quinta|sexta|sabado|domingo|as \d|semana que vem)\b)/,
  ],
  [
    'messages',
    /^(?:responder|responda|responde|disparar|dispare|dispara)\b|^(?:enviar|envie|envia|mandar|mande|manda|escrever|escreva|escreve)\b(?!.*\baprovac).*\b(?:mensage(?:m|ns)|whatsapp|e-?mail|leads?|clientes?|contatos?)\b/,
  ],
  [
    'deletions',
    /^(?:excluir|exclua|exclui|apagar|apague|apaga|deletar|delete|deleta|remover|remova|remove)\b(?! a pausa)/,
  ],
];

/** F10: known requests that are not available yet, so no model is spent. */
const LATER =
  /^(?:criar|crie|cria|concluir|conclua|conclui|finalizar|finalize|finaliza|remarcar|remarque|remarca|reagendar|reagende|reagenda|cancelar|cancele|cancela|desmarcar|desmarque|desmarca|aprovar|aprove|aprova|reprovar|reprove|reprova|programar|programe|programa|publicar|publique|publica|postar|poste|posta|pedir|peca|pede|enviar|envie|envia|mandar|mande|manda)\b.*\b(?:tarefa|peca|post|publicac\w+|aprovac\w+|alterac\w+|conteudo|compromisso|reuniao|agendamento)\b|^(?:aprovar|aprove|aprova|reprovar|reprove|reprova|programar|programe|programa|publicar|publique|publica|postar|poste|posta|remarcar|remarque|remarca|reagendar|reagende|reagenda|cancelar|cancele|cancela|desmarcar|desmarque|desmarca|concluir|conclua|conclui)\b/;

/**
 * Layer 1 — what an order asks, by rule. `null`: not an order this module
 * knows. Nothing here grants anything: names are resolved and permission is
 * checked by the server afterwards.
 */
export function parseAction(
  text: string,
  options: { timeZone: string; now?: Date } = {
    timeZone: 'America/Sao_Paulo',
  },
): OrionActionRequest | null {
  const full = sentence(text);
  const s = cut(full, PREFIX.exec(full.folded)?.[0].length ?? 0);
  // "manda o pix" asks for information.
  if (
    /^(?:enviar|envie|envia|mandar|mande|manda) (?:me )?(?:o |a |os |as )?(?:pix|boleto|fatura|faturas|contrato|pdf)\b/.test(
      s.folded,
    )
  )
    return null;
  const forbidden = FORBIDDEN.find(([, pattern]) => pattern.test(s.folded));
  if (forbidden) return { kind: 'forbidden', area: forbidden[0] };
  const clock = {
    now: options.now ?? new Date(),
    timeZone: options.timeZone,
  };
  return (
    createContact(s) ??
    updateContact(s) ??
    createAppointment(s, clock) ??
    agentSwitch(s, clock) ??
    moveOpportunity(s) ??
    (LATER.test(s.folded) ? { kind: 'later' } : null)
  );
}

const action = (
  intent: OrionProposalIntent,
  args: OrionActionArgs,
  unclear: string[] = [],
): OrionActionRequest => ({
  kind: 'action',
  intent,
  args: Object.fromEntries(
    Object.entries(args).filter(([, value]) => value !== undefined),
  ),
  ...(unclear.length ? { unclear } : {}),
});

function createContact(s: Sentence): OrionActionRequest | null {
  const match = new RegExp(
    `^${CREATE_VERB} (?:(?:um|uma|o|a|novo|nova|esse|este) )*(?:contato|lead)\\b(?: (?:novo|nova|chamado|chamada|com o nome(?: de)?|de nome))*`,
  ).exec(s.folded);
  if (!match) return null;
  let rest = cut(s, match[0].length);
  const take = (pattern: RegExp): string | undefined => {
    const found = pattern.exec(rest.folded);
    if (!found) return undefined;
    const value = rest.raw.slice(found.index, found.index + found[0].length);
    rest = drop(rest, found);
    return value.trim();
  };
  const email = take(/[^\s@,;:]+@[^\s@,;:]+\.[a-z]{2,}/);
  const phone = take(/\+?\(?\d[\d\s().-]{6,}\d/);
  const name = rest.raw
    .replace(
      /(?:^|[\s,;])(?:com )?(?:o |e )?(?:e-?mail|telefone|celular|fone|whatsapp|n[uú]mero)(?=[\s,;:]|$):?/giu,
      ' ',
    )
    .replace(/(?:[\s,;]+(?:e|com))+[\s,;:]*$/iu, '');
  return action('create_contact', { name: clean(name), email, phone });
}

const FIELDS: Record<string, string> = {
  'nome de exibicao': 'displayName',
  'primeiro nome': 'firstName',
  nome: 'displayName',
  sobrenome: 'lastName',
  cargo: 'jobTitle',
};
const FIELD = '(nome de exibicao|primeiro nome|sobrenome|nome|cargo)';
const UPDATE_VERB =
  '(?:atualizar|atualize|atualiza|mudar|mude|muda|alterar|altere|altera|trocar|troque|troca|corrigir|corrija|corrige|editar|edite|edita|definir|defina|define)';

function updateContact(s: Sentence): OrionActionRequest | null {
  const build = (contact: string, field: string, value: string) => {
    const name = clean(value);
    return action('update_contact_fields', {
      contact: clean(contact),
      fields: name ? { [FIELDS[field]]: name } : undefined,
    });
  };
  const byField = new RegExp(
    `^${UPDATE_VERB} o ${FIELD} (?:do|da|de) (?:contato |lead )?(.+?) (?:para|pra|como) (.+)$`,
    'd',
  ).exec(s.folded);
  if (byField)
    return build(
      group(s, byField, 2).raw,
      byField[1],
      group(s, byField, 3).raw,
    );
  const byContact = new RegExp(
    `^${UPDATE_VERB} o contato (?:do |da |de )?(.+?)[:,;]? (?:o )?${FIELD}(?: (?:para|pra|como))?:? (.+)$`,
    'd',
  ).exec(s.folded);
  if (byContact)
    return build(
      group(s, byContact, 1).raw,
      byContact[2],
      group(s, byContact, 3).raw,
    );
  const rename =
    /^(?:renomear|renomeie|renomeia) (?:o |a )?(?:contato |lead )?(.+?) (?:para|pra|como) (.+)$/d.exec(
      s.folded,
    );
  if (rename)
    return build(group(s, rename, 1).raw, 'nome', group(s, rename, 2).raw);
  if (
    new RegExp(`^${UPDATE_VERB} (?:(?:o|um) )?(?:contato|${FIELD})\\b`).test(
      s.folded,
    )
  )
    return action('update_contact_fields', {});
  return null;
}

/** Opportunity verbs that are clear by themselves, and those that need a noun. */
const MOVE =
  /^(?:(mover|mova|move|passar|passe|passa|avancar|avance|avanca)|(levar|leve|leva|colocar|coloque|coloca|botar|bote|bota|mudar|mude|muda|jogar|jogue|joga)) (?:(?:o|a) )?((?:oportunidade|lead|negocio|card) )?(?:(?:do|da|de) )?(.+?) (?:para|pra|na|no|em) (?:(?:a|o) )?((?:etapa|fase|coluna|estagio)(?: (?:de|da|do))? )?(.+)$/d;

function moveOpportunity(s: Sentence): OrionActionRequest | null {
  const match = MOVE.exec(s.folded);
  if (!match) {
    return /^(?:mover|mova|move|avancar|avance|avanca)\b/.test(s.folded)
      ? action('move_opportunity', {})
      : null;
  }
  const [, clear, , noun, , stageNoun] = match;
  if (!clear && !noun && !stageNoun) return null;
  // "passa o João para um atendente" is a handoff, not a stage.
  if (/^(?:um |o |a )?(?:humano|atendente|pessoa)\b/.test(match[6]))
    return null;
  return action('move_opportunity', {
    opportunity: clean(group(s, match, 4).raw),
    stage: clean(group(s, match, 6).raw),
  });
}

type Clock = { now: Date; timeZone: string };

const APPOINTMENT_NOUNS: Record<string, [type: string, label: string]> = {
  reuniao: ['meeting', 'Reunião'],
  visita: ['meeting', 'Visita'],
  compromisso: ['meeting', ''],
  ligacao: ['call', 'Ligação'],
  chamada: ['call', 'Ligação'],
  call: ['call', 'Ligação'],
  evento: ['event', 'Evento'],
  lembrete: ['reminder', 'Lembrete'],
  retorno: ['follow_up', 'Retorno'],
  'follow up': ['follow_up', 'Follow-up'],
  'follow-up': ['follow_up', 'Follow-up'],
  followup: ['follow_up', 'Follow-up'],
};

const APPOINTMENT =
  /^(?:(?:marcar|marque|marca|criar|crie|cria|adicionar|adicione|adiciona|programar|programe|programa|colocar na agenda|coloque na agenda|coloca na agenda) (?:(?:um|uma|o|a|novo|nova) )*(reuniao|visita|compromisso|ligacao|chamada|call|evento|lembrete|retorno|follow[ -]?up)\b|(?:agendar|agende|agenda) (?:(?:um|uma|novo|nova) )*(?:(reuniao|visita|compromisso|ligacao|chamada|call|evento|lembrete|retorno|follow[ -]?up)\b|(?=com )))/;

function createAppointment(
  s: Sentence,
  clock: Clock,
): OrionActionRequest | null {
  const match = APPOINTMENT.exec(s.folded);
  if (!match) return null;
  const noun = match[1] ?? match[2] ?? 'reuniao';
  const [type, label] = APPOINTMENT_NOUNS[noun];
  const when = readWhen(cut(s, match[0].length), clock);
  let rest = when.rest;

  let contact: string | undefined;
  const withWho =
    /(?:^| )com (?:(?:o|a) )?(?:(?:contato|lead|cliente) )?(.+?)(?= sobre | para (?:falar|tratar|discutir)|[:;,]|$)/d.exec(
      rest.folded,
    );
  if (withWho) {
    contact = clean(group(rest, withWho, 1).raw);
    rest = drop(rest, withWho);
  }
  const subject = clean(rest.raw.replace(/\s+/g, ' '))?.replace(
    /^(?:chamad[oa]|com (?:o )?t[ií]tulo) /i,
    '',
  );
  const about = subject && /^(?:sobre|para|pra) /i.test(subject);
  const title = subject
    ? about || !label
      ? `${label || 'Compromisso'}${about ? ' ' : ': '}${subject}`
      : `${label}: ${subject}`
    : contact
      ? `${label || 'Compromisso'} com ${contact}`
      : label || undefined;
  return action(
    'create_appointment',
    {
      title: !label && subject && !about ? subject : title?.slice(0, 180),
      type,
      contact,
      startAt: when.start?.toISOString(),
      endAt: when.end?.toISOString(),
    },
    when.unclear,
  );
}

const AGENT_NOUN = '(?:agente|robo|bot|atendente virtual)';
const PAUSE =
  '(?:pausar|pause|pausa|desativar|desative|desativa|desligar|desligue|desliga)';
const ACTIVATE =
  '(?:ativar|ative|ativa|reativar|reative|reativa|ligar|ligue|liga|despausar|despause|despausa|retomar|retome|retoma)';

function agentSwitch(s: Sentence, clock: Clock): OrionActionRequest | null {
  const unpause = new RegExp(
    `^(?:tirar|tire|tira|remover|remova|remove|encerrar|encerre|encerra) a pausa(?: (?:do|da|de))?(?: ${AGENT_NOUN})?(?: (.+))?$`,
    'd',
  ).exec(s.folded);
  if (unpause)
    return action('activate_agent', {
      agent: clean(group(s, unpause, 1).raw),
    });
  const match = new RegExp(
    `^(?:(${PAUSE})|(${ACTIVATE}))(?![a-z])(?: (?:o|a))?(?: ${AGENT_NOUN}(?![a-z]))?(.*)$`,
    'd',
  ).exec(s.folded);
  if (!match) return null;
  const intent = match[1] ? 'pause_agent' : 'activate_agent';
  let rest = group(s, match, 3);
  // Calls, themes and toggles of the screen are not agents.
  if (
    /^ ?(?:para|pra|pro|modo|tema|notificac\w*|som|alertas?|filtros?)\b/.test(
      rest.folded,
    )
  )
    return null;
  const unclear: string[] = [];
  let until: Date | undefined;
  if (intent === 'pause_agent') {
    const span =
      /(?:^| )(?:por|durante) (\d{1,3}|um|uma|dois|duas|tres) (hora|horas|dia|dias|semana|semanas)\b/.exec(
        rest.folded,
      );
    const upTo = /(?:^| )ate (?:o |a )?(.+)$/d.exec(rest.folded);
    if (span) {
      const count =
        (
          { um: 1, uma: 1, dois: 2, duas: 2, tres: 3 } as Record<string, number>
        )[span[1]] ?? Number(span[1]);
      const hours = span[2].startsWith('hora')
        ? 1
        : span[2].startsWith('dia')
          ? 24
          : 168;
      until = new Date(clock.now.getTime() + count * hours * 3_600_000);
      rest = drop(rest, span);
    } else if (upTo) {
      const when = readWhen(group(rest, upTo, 1), clock, { endOfDay: true });
      until = when.start;
      if (!until || clean(when.rest.raw)) unclear.push('until');
      rest = cut(rest, 0, upTo.index);
    }
  }
  // A date left over was meant for something the pause cannot do.
  if (
    /(?:^| )(?:hoje|amanha|depois|semana|mes|segunda|terca|quarta|quinta|sexta|sabado|domingo|\d{1,2}\/\d{1,2}|as \d)/.test(
      rest.folded,
    )
  ) {
    unclear.push('until');
  }
  return action(
    intent,
    {
      agent: unclear.length ? undefined : clean(rest.raw),
      until: until?.toISOString(),
    },
    unclear,
  );
}

const WEEKDAYS = [
  'domingo',
  'segunda',
  'terca',
  'quarta',
  'quinta',
  'sexta',
  'sabado',
];
const AT = '(?:(?:^| )(?:no |na |em |para |pra |nesta |neste |essa |esta )?)';

type When = {
  start?: Date;
  end?: Date;
  rest: Sentence;
  unclear: string[];
};

/**
 * Day and time of a sentence, in the company's zone; what was read is taken
 * out. A day without a time is left incomplete (`startAt` missing) unless the
 * caller wants the end of that day ("até sexta").
 */
export function readWhen(
  input: Sentence,
  clock: Clock,
  options: { endOfDay?: boolean } = {},
): When {
  let rest = input;
  const today = zonedDay(clock.now, clock.timeZone);
  const take = (pattern: RegExp): RegExpExecArray | null => {
    const found = pattern.exec(rest.folded);
    if (found) rest = drop(rest, found);
    return found;
  };

  let day: OrionCalendarDay | undefined;
  const relative = take(
    new RegExp(`${AT}(depois de amanha|amanha|hoje)(?![a-z])`),
  );
  const date = relative
    ? null
    : take(
        new RegExp(
          `${AT}(?:dia )?(\\d{1,2})\\/(\\d{1,2})(?:\\/(\\d{2,4}))?(?![\\d/])`,
        ),
      );
  const weekday =
    relative || date
      ? null
      : take(
          new RegExp(
            `${AT}(?:proxim[oa] )?(${WEEKDAYS.join('|')})(?:[ -]feira)?(?: que vem)?(?![a-z])`,
          ),
        );
  const monthDay =
    relative || date || weekday
      ? null
      : take(new RegExp(`${AT}dia (\\d{1,2})(?![\\d/h:])`));
  const ymd = (y: number, m: number, d: number) => {
    const value = addDays({ y, m, d: 1 }, d - 1);
    // "31/02" is not a day.
    return value.d === d ? value : undefined;
  };
  const past = (value: OrionCalendarDay) =>
    Date.UTC(value.y, value.m - 1, value.d) <
    Date.UTC(today.y, today.m - 1, today.d);
  if (relative)
    day = addDays(
      today,
      relative[1] === 'hoje' ? 0 : relative[1] === 'amanha' ? 1 : 2,
    );
  else if (date) {
    const year = date[3] ? Number(date[3]) : undefined;
    const full = year !== undefined && year < 100 ? 2000 + year : year;
    day = ymd(full ?? today.y, Number(date[2]), Number(date[1]));
    if (day && !full && past(day))
      day = ymd(today.y + 1, Number(date[2]), Number(date[1]));
  } else if (weekday) {
    const current = new Date(
      Date.UTC(today.y, today.m - 1, today.d),
    ).getUTCDay();
    const ahead = (WEEKDAYS.indexOf(weekday[1]) - current + 7) % 7 || 7;
    day = addDays(today, ahead);
  } else if (monthDay) {
    day = ymd(today.y, today.m, Number(monthDay[1]));
    if (day && past(day))
      day = addDays(
        { y: today.y, m: today.m + 1, d: 1 },
        Number(monthDay[1]) - 1,
      );
  }

  const clockTime =
    '(\\d{1,2})(?:(?::|h)(\\d{2})|h| horas?)?( da (?:manha|tarde|noite))?';
  // "das 14h às 15h" and "às 14h até as 15h".
  const range = take(
    new RegExp(
      `(?:^| )(?:das |de )${clockTime} (?:as|a|ate(?: as| a)?) ${clockTime}(?![\\d/])`,
    ),
  );
  const single = range
    ? null
    : (take(
        new RegExp(
          `(?:^| )(?:as|a partir das|para as|pras) ${clockTime}(?![\\d/a-z])`,
        ),
      ) ??
      take(
        /(?:^| )(\d{1,2})(?::|h)(\d{2})?( da (?:manha|tarde|noite))?(?![\da-z/])/,
      ));
  const noon =
    range || single ? null : take(/(?:^| )(?:ao )?meio[ -]dia(?![a-z])/);
  const until = range
    ? null
    : take(new RegExp(`(?:^| )ate (?:as |a )?${clockTime}(?![\\d/a-z])`));
  const duration = take(
    /(?:^| )(?:por|durante|com duracao de|de) (\d{1,3}|uma|um|meia) (hora|horas|minutos|min)(?![a-z])/,
  );

  const time = (hour: string, minute?: string, part?: string) => {
    let h = Number(hour);
    if (part && !part.includes('manha') && h < 12) h += 12;
    const m = Number(minute ?? 0);
    return h < 24 && m < 60 ? { h, m } : null;
  };
  const begins = range
    ? time(range[1], range[2], range[3])
    : single
      ? time(single[1], single[2], single[3])
      : noon
        ? { h: 12, m: 0 }
        : null;
  const ends = range
    ? time(range[4], range[5], range[6])
    : until
      ? time(until[1], until[2], until[3])
      : null;
  const at = (value: { h: number; m: number }) =>
    day && zonedInstant(day, value.h, value.m, clock.timeZone);
  let start = begins
    ? at(begins)
    : options.endOfDay
      ? at({ h: 23, m: 59 })
      : undefined;
  let end = ends ? at(ends) : undefined;
  if (start && duration) {
    const count =
      duration[1] === 'meia'
        ? 0.5
        : (({ um: 1, uma: 1 } as Record<string, number>)[duration[1]] ??
          Number(duration[1]));
    end = new Date(
      start.getTime() +
        count * (duration[2].startsWith('h') ? 3_600_000 : 60_000),
    );
  }
  const unclear: string[] = [];
  // A day or a time that does not exist is asked again, never adjusted.
  if (((date || monthDay) && !day) || ((range || single) && !begins)) {
    unclear.push('startAt');
    start = undefined;
    end = undefined;
  }
  return { start, end, rest, unclear };
}

const TEXT_ARGS = [
  'agent',
  'name',
  'email',
  'phone',
  'contact',
  'opportunity',
  'stage',
  'title',
  'type',
] as const;
const DATE_ARGS = ['startAt', 'endAt', 'until'] as const;

/**
 * Layer 2 — the model's answer reduced to the closed list of actions and known
 * arguments. It only names things: the server resolves and authorizes them.
 */
export function readModelAction(
  name: unknown,
  value: unknown,
): OrionActionRequest | null {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<
    string,
    unknown
  >;
  if (name === 'forbidden') {
    const area = raw.area;
    return typeof area === 'string' && area in ORION_FORBIDDEN
      ? { kind: 'forbidden', area: area as OrionForbiddenArea }
      : null;
  }
  if (!(ORION_ACTION_INTENTS as readonly unknown[]).includes(name)) return null;
  const text = (field: unknown) =>
    typeof field === 'string' ? clean(field) : undefined;
  const args: OrionActionArgs = {};
  for (const key of TEXT_ARGS) args[key] = text(raw[key]);
  for (const key of DATE_ARGS) {
    const date = text(raw[key]);
    // Without a zone a time would be read in the server's.
    if (
      date &&
      /(?:Z|[+-]\d{2}:?\d{2})$/.test(date) &&
      !isNaN(Date.parse(date))
    )
      args[key] = date;
  }
  const fields = raw.fields;
  if (fields && typeof fields === 'object') {
    const kept = Object.entries(fields)
      .filter(([key]) => Object.values(FIELDS).includes(key))
      .map(([key, field]) => [key, text(field)] as const)
      .filter((entry) => entry[1]);
    if (kept.length) args.fields = Object.fromEntries(kept);
  }
  return action(name as OrionProposalIntent, args);
}

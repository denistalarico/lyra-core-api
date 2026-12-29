import {
  clean,
  cut,
  PREFIX,
  readWhen,
  sentence,
  type Clock,
} from './orion-sentence';

/**
 * F10 (D21) — tasks, appointments, Planner pieces and approvals asked in a
 * sentence: what each one is and how it is read without AI. A leaf; what may
 * be done, and to which record, is decided by `OrionWorkService`.
 */
export const ORION_WORK_INTENTS = [
  'create_task',
  'complete_task',
  'reschedule_appointment',
  'create_content',
  'send_for_approval',
  'schedule_publication',
  'approve',
  'request_changes',
] as const;
export type OrionWorkIntent = (typeof ORION_WORK_INTENTS)[number];

export const isWorkIntent = (intent: string): intent is OrionWorkIntent =>
  (ORION_WORK_INTENTS as readonly string[]).includes(intent);

export const ORION_CHANNELS = [
  'instagram',
  'facebook',
  'linkedin',
  'tiktok',
  'youtube',
  'threads',
  'x',
] as const;

export const ORION_FORMATS = [
  'feed',
  'carousel',
  'reel',
  'story',
  'video',
  'short',
] as const;

export type OrionWorkArgs = {
  /** Name of the record asked about. */
  task?: string;
  appointment?: string;
  content?: string;
  title?: string;
  /** The person's own words: never rewritten, never taken from a model. */
  caption?: string;
  comment?: string;
  channels?: string[];
  format?: string;
  /** `YYYY-MM-DD` and `HH:mm` in the company's zone. */
  plannedDate?: string;
  plannedTime?: string;
  /** Which of several records: the day it is at today. */
  targetDate?: string;
};

export type OrionWorkRequest = {
  intent: OrionWorkIntent;
  args: OrionWorkArgs;
};

const day = (value?: { y: number; m: number; d: number }) =>
  value
    ? `${value.y}-${String(value.m).padStart(2, '0')}-${String(value.d).padStart(2, '0')}`
    : undefined;
const hour = (value?: { h: number; m: number }) =>
  value
    ? `${String(value.h).padStart(2, '0')}:${String(value.m).padStart(2, '0')}`
    : undefined;

const compact = (args: OrionWorkArgs): OrionWorkArgs =>
  Object.fromEntries(
    Object.entries(args).filter(([, value]) => value !== undefined),
  );
const request = (
  intent: OrionWorkIntent,
  args: OrionWorkArgs,
): OrionWorkRequest => ({ intent, args: compact(args) });

/** Day and time of a fragment, and what is left of it. */
function when(text: string, clock: Clock) {
  const read = readWhen(sentence(text), clock);
  return {
    plannedDate: day(read.day),
    plannedTime: hour(read.time),
    rest: read.rest.raw.replace(/\s+/g, ' ').trim(),
  };
}

/** The order without what comes before the verb. */
function order(text: string) {
  const full = sentence(text);
  return cut(full, PREFIX.exec(full.folded)?.[0].length ?? 0);
}

const FILLER =
  /^(?:(?:o|a|os|as|meu|minha|esse|essa|este|esta|aquele|aquela|um|uma|de|do|da|no|na|sobre|com|chamad[oa]|para|pra) +)+/iu;
const NOUN =
  /^(?:post|publica[cç][aã]o|pe[cç]a|conte[uú]do|criativo|arte|reels?|story|stories|carrossel|v[ií]deo|short)(?![\p{L}])[\s:]*/iu;
/** "essa", "a última": nothing was named. */
const POINTING =
  /^(?:isso|isto|essa?|este|esta|ela|ele|aquilo|aqui|esse aqui|essa aqui|a [uú]ltima|o [uú]ltimo|agora|de|do|da|no|na|em|para|pra|com)$/iu;

/** A record's name as typed, without the words around it. */
function named(value: string): string | undefined {
  let text = value;
  let before: string;
  do {
    before = text;
    text = text.trim().replace(FILLER, '').replace(NOUN, '');
  } while (text !== before);
  text = text.replace(/(?:\s+(?:de|do|da|no|na|para|pra|em|o|a))+$/iu, '');
  const name = clean(text);
  return name && !POINTING.test(name) ? name : undefined;
}

/**
 * The command and what the person wrote after it: a caption or a comment,
 * kept exactly as typed (line breaks included).
 */
export function splitBody(text: string): { head: string; body?: string } {
  const marker =
    /(?:,?\s*(?:com\s+)?(?:a\s+|o\s+)?(?:legenda|texto|coment[aá]rio)\s*:?\s+|:(?!\d)(?!\/\/)\s*|\s(?=["“]))/iu.exec(
      text,
    );
  if (!marker) return { head: text };
  const head = text.slice(0, marker.index);
  const body = text
    .slice(marker.index + marker[0].length)
    .trim()
    .replace(/^["“]([\s\S]*)["”]$/u, '$1')
    .trim();
  return { head, body: body || undefined };
}

const CREATE =
  '(?:criar|crie|cria|fazer|faca|faz|montar|monte|monta|preparar|prepare|prepara|rascunhar|rascunhe|salvar|salve|salva|adicionar|adicione|adiciona|cadastrar|cadastre|cadastra)';
const PUBLISH =
  '(?:programar|programe|programa|agendar|agende|agenda|publicar|publique|publica|postar|poste|posta)';
const CONTENT_NOUN =
  '(?:post|publicacao|peca|conteudo|reels?|story|stories|carrossel|short)';

const NEW_CONTENT = new RegExp(
  `^(?:${CREATE} (?:(?:um|uma|o|a|novo|nova) )*(?:rascunho (?:de |do |da )?(?:(?:um|uma) )?)?|${PUBLISH} (?:um|uma|novo|nova) )${CONTENT_NOUN}(?![a-z])`,
);

const CHANNEL_WORDS: ReadonlyArray<readonly [string, RegExp]> = [
  ['instagram', /\b(instagram|insta)\b/],
  ['facebook', /\b(facebook|face)\b/],
  ['linkedin', /\blinkedin\b/],
  ['tiktok', /\btik ?tok\b/],
  ['youtube', /\byoutube\b/],
  ['threads', /\bthreads\b/],
  ['x', /\b(twitter|no x)\b/],
];
const FORMAT_WORDS: ReadonlyArray<readonly [string, RegExp]> = [
  ['carousel', /\bcarrossel\b/],
  ['story', /\b(story|stories)\b/],
  ['short', /\bshorts?\b/],
  ['reel', /\breels?\b/],
  ['video', /\bvideo\b/],
  ['feed', /\bfeed\b/],
];

/** A new piece from a sentence; also what an attached file is about. */
export function contentRequest(text: string, clock: Clock): OrionWorkRequest {
  const { head, body } = splitBody(text);
  const read = order(head);
  const spoken = when(head, clock);
  const ordered =
    NEW_CONTENT.test(read.folded) ||
    new RegExp(
      `^(?:${CREATE}|${PUBLISH}|enviar|envie|envia|mandar|mande|manda|subir|suba|sobe)(?![a-z])`,
    ).test(read.folded);
  const channels = CHANNEL_WORDS.filter(([, word]) =>
    word.test(read.folded),
  ).map(([channel]) => channel);
  const format = FORMAT_WORDS.find(([, word]) => word.test(read.folded))?.[0];
  return request('create_content', {
    // Without an order around it, the whole message is the caption.
    caption:
      body ??
      (ordered
        ? undefined
        : text.replace(/^\s*@orion\b[,:;!?]?/i, '').trim() || undefined),
    channels: channels.length ? channels : undefined,
    format,
    plannedDate: spoken.plannedDate,
    plannedTime: spoken.plannedTime,
  });
}

/** Orders whose text after the command is the person's own writing. */
export function authoredRequest(
  text: string,
  clock: Clock,
): (OrionWorkRequest & { head: string }) | null {
  const { head, body } = splitBody(text);
  const read = order(head);
  if (NEW_CONTENT.test(read.folded))
    return { ...contentRequest(text, clock), head };
  const changes =
    /^(?:(?:pedir|peca|pede|solicitar|solicite|solicita) (?:(?:uma|um|o|a) )?(?:alteracao|alteracoes|ajustes?|mudancas?|correcao|correcoes|revisao)|reprovar|reprove|reprova)(?![a-z])/.exec(
      read.folded,
    );
  if (!changes) return null;
  const target = when(
    read.raw
      .slice(changes[0].length)
      .replace(/^\s*(?:na|no|em|da|do|para a|para o|pra|para)\s+/iu, ' '),
    clock,
  );
  return {
    ...request('request_changes', {
      content: named(target.rest),
      targetDate: target.plannedDate,
      comment: body,
    }),
    head,
  };
}

/** The other orders of F10; `null` when the sentence is none of them. */
export function parseWork(text: string, clock: Clock): OrionWorkRequest | null {
  const { folded, raw } = order(text);
  /** What follows a match, and a captured group, as typed. */
  const after = (match: RegExpExecArray) => raw.slice(match[0].length);
  const match = (pattern: string) => new RegExp(pattern, 'd').exec(folded);

  const newTask = match(
    `^(?:${CREATE}|abrir|abra|abre|anotar|anote|anota) (?:(?:uma|um|a|nova|novo) )*tarefa(?![a-z])(?: (?:nova|chamada|de nome))?:?`,
  );
  if (newTask) {
    const due = when(after(newTask), clock);
    return request('create_task', {
      title: clean(
        due.rest
          .replace(/^(?:para|pra|de)\s+/iu, '')
          .replace(/\s+(?:para|pra|até|ate|em|no|na)$/iu, ''),
      ),
      plannedDate: due.plannedDate,
    });
  }

  const done =
    match(
      `^(?:concluir|conclua|conclui|finalizar|finalize|finaliza|encerrar|encerre|encerra|fechar|feche|fecha) (?:(?:a|minha|essa|esta) )*tarefa(?![a-z]):?`,
    ) ??
    match(
      `^(?:marcar|marque|marca) (?:(?:a|minha|essa|esta) )*tarefa(?![a-z]) (?=.*\\bcomo (?:concluida|feita|pronta)$)`,
    );
  if (done)
    return request('complete_task', {
      task: named(
        after(done).replace(/\s+como (?:conclu[ií]da|feita|pronta)$/iu, ''),
      ),
    });

  const move = match(
    `^(?:remarcar|remarque|remarca|reagendar|reagende|reagenda|adiar|adie|adia|mover|mova|move|mudar|mude|muda) (?:(?:o|a|minha|meu|essa|esse) )*(?:reuniao|visita|compromisso|ligacao|chamada|call|evento|retorno|follow[ -]?up|agendamento)(?![a-z])`,
  );
  if (move) {
    const rest = after(move);
    const to =
      /^([\s\S]*?)\s*(?<![\p{L}])(?:para|pra)\s+(?!falar|tratar)([\s\S]+)$/iu.exec(
        rest,
      );
    const target = when(to ? to[1] : rest, clock);
    const moved = to ? when(to[2], clock) : target;
    return request('reschedule_appointment', {
      appointment: named(target.rest),
      targetDate: to ? target.plannedDate : undefined,
      plannedDate: moved.plannedDate,
      plannedTime: moved.plannedTime,
    });
  }

  const send = match(
    `^(?:enviar|envie|envia|mandar|mande|manda|submeter|submeta|submete)(?![a-z])(.*?)(?<![a-z])(?:para|pra|a) (?:(?:a|o) )?(?:(?:cliente|aprovador) )?aprova(?:cao|r)(?![a-z])`,
  );
  if (send) {
    const range = send.indices![1];
    const target = when(
      `${raw.slice(range[0], range[1])} ${after(send)}`,
      clock,
    );
    return request('send_for_approval', {
      content: named(target.rest),
      targetDate: target.plannedDate,
    });
  }

  // "agende a reunião" is an appointment, not a piece.
  const schedule = match(
    `^${PUBLISH} (?:(?:o|a|meu|minha|esse|essa|este|esta|isso) )+(?!(?:reuniao|visita|compromisso|ligacao|chamada|call|evento|lembrete|retorno|follow)(?![a-z]))(?:${CONTENT_NOUN}(?![a-z]))?`,
  );
  if (schedule) {
    const rest = after(schedule);
    const to = /^([\s\S]*?)(?<![\p{L}])(?:para|pra)\s+([\s\S]+)$/iu.exec(rest);
    const toWhen = to ? when(to[2], clock) : null;
    const usesTo = Boolean(toWhen?.plannedDate || toWhen?.plannedTime);
    const target = when(usesTo ? to![1] : rest, clock);
    const moment = usesTo ? toWhen! : target;
    return request('schedule_publication', {
      content: named(target.rest),
      targetDate: usesTo ? target.plannedDate : undefined,
      plannedDate: moment.plannedDate,
      plannedTime: moment.plannedTime,
    });
  }

  const approve = match(`^(?:aprovar|aprove|aprova)(?![a-z])`);
  if (approve) {
    const target = when(after(approve), clock);
    return request('approve', {
      content: named(target.rest),
      targetDate: target.plannedDate,
    });
  }
  return null;
}

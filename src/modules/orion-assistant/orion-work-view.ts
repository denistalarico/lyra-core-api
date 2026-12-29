import type { OrionDraft, OrionProposal } from '../orion/orion.types';
import {
  zonedDay,
  zonedInstant,
  type OrionCalendarDay,
} from '../orion/tools/orion-period';
import type { OrionWorkIntent } from './orion-work-rules';

/** F10 — what a card of `orion_work_actions` holds and how it is shown. */
export type OrionWorkPayload = {
  draft: OrionDraft;
  /** The task, appointment, piece of content or approval piece. */
  targetId?: string;
  /** The record's title, as it was when proposed. */
  name?: string;
  /** Appointment: when it was and how long it lasts. */
  startAt?: string;
  durationMs?: number;
  contactId?: string | null;
  /** What the record's state refuses; the person asks again after fixing. */
  issues?: string[];
  /** Approval: the requests the person was shown; a new round is refused. */
  approvalIds?: string[];
  /** Publication cut short: what went out at the card's time, what did not. */
  scheduled?: { done: string[]; left: string[] };
};

export type OrionWorkRow = {
  id: string;
  surface: 'assistant' | 'operations_room';
  agentId: string | null;
  intent: OrionWorkIntent;
  status: OrionProposal['status'];
  payload: OrionWorkPayload;
  result: OrionProposal['result'] | null;
  revision: number;
};

type Field = keyof OrionDraft;

const CARD: Record<
  OrionWorkIntent,
  { title: string; editable: Field[]; required: Field[] }
> = {
  create_task: {
    title: 'Criar tarefa',
    editable: ['title', 'plannedDate'],
    required: ['title'],
  },
  complete_task: { title: 'Concluir tarefa', editable: [], required: [] },
  reschedule_appointment: {
    title: 'Remarcar compromisso',
    editable: ['plannedDate', 'plannedTime'],
    required: ['plannedDate', 'plannedTime'],
  },
  create_content: {
    title: 'Criar peça',
    editable: [
      'title',
      'caption',
      'channels',
      'format',
      'plannedDate',
      'plannedTime',
    ],
    required: ['channels', 'plannedDate'],
  },
  send_for_approval: {
    title: 'Enviar para aprovação',
    editable: [],
    required: [],
  },
  schedule_publication: {
    title: 'Programar publicação',
    editable: ['plannedDate', 'plannedTime'],
    required: ['plannedDate', 'plannedTime'],
  },
  approve: { title: 'Aprovar peça', editable: [], required: [] },
  request_changes: {
    title: 'Pedir alteração',
    editable: ['comment'],
    required: ['comment'],
  },
};

export const CHANNEL_NAMES: Record<string, string> = {
  instagram: 'Instagram',
  facebook: 'Facebook',
  linkedin: 'LinkedIn',
  tiktok: 'TikTok',
  youtube: 'YouTube',
  threads: 'Threads',
  x: 'X',
};

/** The formats of the "Novo conteúdo" screen; the first is the default. */
const FORMATS: Record<string, readonly string[]> = {
  instagram: ['feed', 'carousel', 'reel', 'story'],
  facebook: ['feed', 'carousel', 'reel', 'story'],
  linkedin: ['feed', 'video'],
  tiktok: ['video'],
  youtube: ['video', 'short'],
  threads: ['feed'],
  x: ['feed'],
};
const VIDEO = ['reel', 'video', 'short'];

function formatOn(channel: string, format?: string): string | null {
  const allowed = FORMATS[channel] ?? ['feed'];
  if (!format) return allowed[0];
  if (allowed.includes(format)) return format;
  if (!VIDEO.includes(format)) return null;
  if (format === 'reel' && allowed.includes('short')) return 'short';
  return allowed.find((candidate) => VIDEO.includes(candidate)) ?? null;
}

/** The destinations and creative format the screen would save. */
export function contentShape(draft: OrionDraft) {
  const issues: string[] = [];
  const destinations = (draft.channels ?? []).flatMap((channel) => {
    const format = formatOn(channel, draft.format);
    if (!format) {
      issues.push(
        `${CHANNEL_NAMES[channel] ?? channel} não tem o formato escolhido.`,
      );
      return [];
    }
    return [{ channel, placement: format === 'carousel' ? 'feed' : format }];
  });
  const placements = destinations.map((item) => item.placement);
  const creativeFormat =
    draft.format === 'carousel'
      ? 'carousel'
      : placements.some((placement) => VIDEO.includes(placement))
        ? 'short_video'
        : !placements.includes('feed') && placements.includes('story')
          ? 'story'
          : 'image';
  return { destinations, creativeFormat, issues };
}

const pad = (value: number) => String(value).padStart(2, '0');
export const isoDay = (day: OrionCalendarDay) =>
  `${day.y}-${pad(day.m)}-${pad(day.d)}`;

export const dayOf = (date: Date, timeZone: string) =>
  isoDay(zonedDay(date, timeZone));

export const timeOf = (date: Date, timeZone: string) =>
  new Intl.DateTimeFormat('pt-BR', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);

/** `YYYY-MM-DD` as a day that exists, or `null`. */
export function parseDay(value?: string): OrionCalendarDay | null {
  const [y, m, d] = (value ?? '').split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCDate() === d && date.getUTCMonth() === m - 1
    ? { y, m, d }
    : null;
}

export function momentOf(draft: OrionDraft, timeZone: string): Date | null {
  const day = parseDay(draft.plannedDate);
  if (!day || !draft.plannedTime) return null;
  const [hour, minute] = draft.plannedTime.split(':').map(Number);
  return zonedInstant(day, hour, minute, timeZone);
}

export const shortDay = (value?: string) => {
  const day = parseDay(value);
  return day ? `${pad(day.d)}/${pad(day.m)}` : '';
};

export function missingFields(
  intent: OrionWorkIntent,
  draft: OrionDraft,
): Field[] {
  return CARD[intent].required.filter((key) => !draft[key]?.length);
}

/** Only the fields this card lets the person change; empty clears one. */
export function editDraft(
  intent: OrionWorkIntent,
  draft: OrionDraft,
  edits: OrionDraft = {},
): OrionDraft {
  const next: Record<string, unknown> = { ...draft };
  for (const key of CARD[intent].editable) {
    const value = edits[key];
    if (value === undefined) continue;
    if (value.length) next[key] = value;
    else delete next[key];
  }
  return next as OrionDraft;
}

/** What stops the click, from the record and from what is on the card. */
export function cardIssues(
  intent: OrionWorkIntent,
  payload: OrionWorkPayload,
  timeZone: string,
  now = new Date(),
): string[] {
  const { draft } = payload;
  const issues = [...(payload.issues ?? [])];
  if (intent === 'create_content') issues.push(...contentShape(draft).issues);
  if (draft.plannedDate && !parseDay(draft.plannedDate))
    issues.push('Esse dia não existe.');
  if (
    intent === 'reschedule_appointment' ||
    intent === 'schedule_publication'
  ) {
    const at = momentOf(draft, timeZone);
    if (at && at.getTime() <= now.getTime())
      issues.push(
        payload.scheduled
          ? 'Esse horário já passou: programe pelo Planner as redes que faltam.'
          : 'Escolha um dia e um horário no futuro.',
      );
  }
  return issues;
}

function summaryOf(
  intent: OrionWorkIntent,
  payload: OrionWorkPayload,
  timeZone: string,
): string {
  const { draft, name } = payload;
  const when = [
    shortDay(draft.plannedDate),
    draft.plannedTime ? `às ${draft.plannedTime}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const until = when ? ` para ${when}` : '';
  switch (intent) {
    case 'create_task':
      return `Criar a tarefa "${draft.title}"${until}`;
    case 'complete_task':
      return `Concluir a tarefa "${name}"`;
    case 'reschedule_appointment': {
      const from = payload.startAt ? new Date(payload.startAt) : null;
      const was = from
        ? ` (hoje em ${shortDay(dayOf(from, timeZone))} às ${timeOf(from, timeZone)})`
        : '';
      return `Remarcar "${name}"${was}${until}`;
    }
    case 'create_content': {
      const where = contentShape(draft)
        .destinations.map((item) => CHANNEL_NAMES[item.channel] ?? item.channel)
        .join(', ');
      return `Criar a peça em rascunho${where ? ` para ${where}` : ''}${when ? `, ${when}` : ''}`;
    }
    case 'send_for_approval':
      return `Enviar "${name}" para aprovação`;
    case 'schedule_publication': {
      const { done, left } = payload.scheduled ?? { done: [], left: [] };
      const state = done.length
        ? ` · já programado: ${done.join(', ')} · falta: ${left.join(', ')}`
        : '';
      return `Programar "${name}"${until}${state}`;
    }
    case 'approve':
      return `Aprovar "${name}"`;
    case 'request_changes':
      return `Pedir alteração em "${name}"`;
  }
}

export function toWorkProposal(
  row: OrionWorkRow,
  timeZone: string,
): OrionProposal {
  const { intent, payload, status } = row;
  const pending = status === 'pending_confirmation';
  const issues = pending ? cardIssues(intent, payload, timeZone) : [];
  const missing = pending ? missingFields(intent, payload.draft) : [];
  return {
    id: row.id,
    intent,
    status,
    revision: row.revision,
    canConfirm: pending && !issues.length && !missing.length,
    validationIssues: issues,
    title: CARD[intent].title,
    summary: summaryOf(intent, payload, timeZone),
    effectiveFrom: momentOf(payload.draft, timeZone)?.toISOString() ?? null,
    effectiveUntil: null,
    timezone: timeZone,
    draft: payload.draft,
    // Part already went out: the rest goes at the same time or not at all.
    editable: pending && !payload.scheduled ? CARD[intent].editable : [],
    missing,
    ...(row.result ? { result: row.result } : {}),
  };
}

export const FIELD_NAMES: Record<Field, string> = {
  title: 'o título',
  caption: 'a legenda',
  channels: 'a rede',
  format: 'o formato',
  plannedDate: 'o dia',
  plannedTime: 'o horário',
  comment: 'o que precisa mudar',
};

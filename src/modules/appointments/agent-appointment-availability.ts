/**
 * Structured availability of a company's agenda (AG7) and the slot arithmetic
 * built on it. Pure: no database, no clock of its own. The booking itself, with
 * its conflict check, is `agent-appointment-booking.ts`.
 *
 * The configuration lives in `metadata.agendaAvailability` of the company's
 * LeadFlow settings (a jsonb that already exists: no migration) and only takes
 * effect once an operator configures it. The free-text business hours stay what
 * they were: a sentence the prompt reads.
 */

export const AGENDA_WEEKDAYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;
export type AgendaWeekday = (typeof AGENDA_WEEKDAYS)[number];

export type AgendaRange = { start: string; end: string };

export type AgendaAvailability = {
  enabled: boolean;
  /** IANA zone the ranges are written in (the company's, not the server's). */
  timezone: string;
  days: Record<AgendaWeekday, AgendaRange[]>;
  /** Duration of one appointment, and the step between offered starts. */
  slotMinutes: number;
  minNoticeMinutes: number;
  maxAdvanceDays: number;
  /** Who can take an appointment; empty = the company's agenda is one calendar. */
  assigneeUserIds: string[];
};

export const DEFAULT_AGENDA_TIMEZONE = 'America/Sao_Paulo';
export const AGENDA_SLOT_MINUTES = { min: 10, max: 480, fallback: 60 } as const;
export const AGENDA_MIN_NOTICE_MINUTES = {
  min: 0,
  max: 60 * 24 * 30,
  fallback: 120,
} as const;
export const AGENDA_MAX_ADVANCE_DAYS = {
  min: 1,
  max: 180,
  fallback: 30,
} as const;
export const AGENDA_MAX_RANGES_PER_DAY = 4;
export const AGENDA_MAX_ASSIGNEES = 20;

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLOT_ID = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const DAY_MS = 86_400_000;

export function isValidTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function clampInt(
  value: unknown,
  bounds: { min: number; max: number; fallback: number },
): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return bounds.fallback;
  return Math.min(bounds.max, Math.max(bounds.min, Math.round(number)));
}

const minutesOf = (time: string): number => {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
};

function normalizeRanges(value: unknown): AgendaRange[] {
  if (!Array.isArray(value)) return [];
  const ranges: AgendaRange[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const { start, end } = entry as Record<string, unknown>;
    if (typeof start !== 'string' || typeof end !== 'string') continue;
    if (!TIME.test(start) || !TIME.test(end)) continue;
    if (minutesOf(start) >= minutesOf(end)) continue;
    ranges.push({ start, end });
  }
  ranges.sort((a, b) => minutesOf(a.start) - minutesOf(b.start));
  // A range that overlaps the previous one is dropped, never merged: the
  // operator wrote it wrong and the safe reading is the smaller one.
  const clean: AgendaRange[] = [];
  for (const range of ranges) {
    const last = clean[clean.length - 1];
    if (last && minutesOf(range.start) < minutesOf(last.end)) continue;
    clean.push(range);
  }
  return clean.slice(0, AGENDA_MAX_RANGES_PER_DAY);
}

/**
 * The stored shape, cleaned. Null when nothing was stored; a stored value is
 * always returned in full shape, so a hand-edited row never reaches the slot
 * arithmetic malformed.
 */
export function normalizeAgendaAvailability(
  raw: unknown,
): AgendaAvailability | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const rawDays =
    source.days && typeof source.days === 'object'
      ? (source.days as Record<string, unknown>)
      : {};
  const days = Object.fromEntries(
    AGENDA_WEEKDAYS.map((day) => [day, normalizeRanges(rawDays[day])]),
  ) as Record<AgendaWeekday, AgendaRange[]>;
  const assignees = Array.isArray(source.assigneeUserIds)
    ? source.assigneeUserIds.filter(
        (id): id is string => typeof id === 'string' && UUID.test(id),
      )
    : [];
  return {
    enabled: source.enabled === true,
    timezone: isValidTimezone(source.timezone)
      ? source.timezone
      : DEFAULT_AGENDA_TIMEZONE,
    days,
    slotMinutes: clampInt(source.slotMinutes, AGENDA_SLOT_MINUTES),
    minNoticeMinutes: clampInt(
      source.minNoticeMinutes,
      AGENDA_MIN_NOTICE_MINUTES,
    ),
    maxAdvanceDays: clampInt(source.maxAdvanceDays, AGENDA_MAX_ADVANCE_DAYS),
    assigneeUserIds: [...new Set(assignees)].slice(0, AGENDA_MAX_ASSIGNEES),
  };
}

/** Switched on and with at least one range: the rule the agent may use. */
export function isAvailabilityConfigured(
  availability: AgendaAvailability | null | undefined,
): availability is AgendaAvailability {
  return (
    !!availability &&
    availability.enabled &&
    AGENDA_WEEKDAYS.some((day) => availability.days[day].length > 0)
  );
}

// -- time zones ---------------------------------------------------------

type WallClock = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
};

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** The wall clock of an instant in a zone. */
export function wallClockOf(instant: Date, timezone: string): WallClock {
  const parts = Object.fromEntries(
    formatterFor(timezone)
      .formatToParts(instant)
      .map((part) => [part.type, part.value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: WEEKDAY_INDEX[parts.weekday] ?? 0,
  };
}

const wallAsUtc = (wall: Omit<WallClock, 'weekday'>): number =>
  Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);

/**
 * The instant a wall-clock time has in a zone; null when that time does not
 * exist there (the hour a daylight-saving jump skips). In the repeated hour of
 * the opposite jump the first occurrence wins.
 */
export function instantOfWallClock(
  wall: Omit<WallClock, 'weekday'>,
  timezone: string,
): Date | null {
  const target = wallAsUtc(wall);
  const offsetAt = (utc: number) =>
    wallAsUtc(wallClockOf(new Date(utc), timezone)) - utc;
  const first = target - offsetAt(target);
  const second = target - offsetAt(first);
  const candidate = new Date(second);
  return wallAsUtc(wallClockOf(candidate, timezone)) === target
    ? candidate
    : null;
}

const pad = (value: number) => String(value).padStart(2, '0');

export function slotIdOf(wall: Omit<WallClock, 'weekday'>): string {
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)}T${pad(wall.hour)}:${pad(wall.minute)}`;
}

export function parseSlotId(id: unknown): Omit<WallClock, 'weekday'> | null {
  if (typeof id !== 'string') return null;
  const match = SLOT_ID.exec(id.trim());
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59
  )
    return null;
  return { year, month, day, hour, minute };
}

// -- slots --------------------------------------------------------------

export type AgendaSlot = {
  /** Local wall-clock start in the company's zone: stable across turns. */
  id: string;
  startAt: Date;
  endAt: Date;
};

/** A commitment already on the agenda that takes time from someone. */
export type BusyInterval = {
  start: Date;
  end: Date;
  assignedUserId: string | null;
};

export type SlotRules = {
  availability: AgendaAvailability;
  /** `YYYY-MM-DD` days the company does not serve. */
  closedDates?: ReadonlySet<string>;
  now: Date;
};

function overlaps(busy: BusyInterval, slot: AgendaSlot): boolean {
  return busy.start < slot.endAt && busy.end > slot.startAt;
}

/**
 * Who can take the slot: the first eligible person with nothing overlapping it
 * (the preferred one first), or `null` for the company's single calendar. The
 * returned `free:false` means nobody can.
 */
export function assigneeFor(
  slot: AgendaSlot,
  busy: ReadonlyArray<BusyInterval>,
  assignees: ReadonlyArray<string>,
  preferred?: string | null,
): { free: boolean; assigneeUserId: string | null } {
  if (assignees.length === 0)
    return {
      free: !busy.some((item) => overlaps(item, slot)),
      assigneeUserId: null,
    };
  const ordered =
    preferred && assignees.includes(preferred)
      ? [preferred, ...assignees.filter((id) => id !== preferred)]
      : [...assignees];
  const found = ordered.find(
    (id) =>
      !busy.some((item) => item.assignedUserId === id && overlaps(item, slot)),
  );
  return found
    ? { free: true, assigneeUserId: found }
    : { free: false, assigneeUserId: null };
}

/** Every start the rules allow, free or not, in order. */
export function candidateSlots(rules: SlotRules): AgendaSlot[] {
  const { availability, now } = rules;
  const earliest = now.getTime() + availability.minNoticeMinutes * 60_000;
  const latest = now.getTime() + availability.maxAdvanceDays * DAY_MS;
  const today = wallClockOf(now, availability.timezone);
  const slots: AgendaSlot[] = [];
  // One extra day: the horizon is in instants, the loop in local calendar days.
  for (let offset = 0; offset <= availability.maxAdvanceDays + 1; offset += 1) {
    const day = new Date(
      Date.UTC(today.year, today.month - 1, today.day + offset),
    );
    const date = {
      year: day.getUTCFullYear(),
      month: day.getUTCMonth() + 1,
      day: day.getUTCDate(),
    };
    const key = `${date.year}-${pad(date.month)}-${pad(date.day)}`;
    if (rules.closedDates?.has(key)) continue;
    const ranges = availability.days[AGENDA_WEEKDAYS[day.getUTCDay()]];
    for (const range of ranges) {
      const end = minutesOf(range.end);
      for (
        let at = minutesOf(range.start);
        at + availability.slotMinutes <= end;
        at += availability.slotMinutes
      ) {
        const wall = { ...date, hour: Math.floor(at / 60), minute: at % 60 };
        const startAt = instantOfWallClock(wall, availability.timezone);
        if (!startAt) continue;
        const startMs = startAt.getTime();
        if (startMs < earliest || startMs > latest) continue;
        slots.push({
          id: slotIdOf(wall),
          startAt,
          endAt: new Date(startMs + availability.slotMinutes * 60_000),
        });
      }
    }
  }
  return slots;
}

export type SlotRefusal = 'invalid_slot' | 'not_offerable';

/**
 * A slot id the contact picked, checked against the rules as they are now: it
 * must be one of the grid's starts, inside the notice and the horizon. Free or
 * busy is the booking's question.
 */
export function resolveSlot(
  rules: SlotRules,
  slotId: unknown,
): { slot: AgendaSlot } | { refusal: SlotRefusal } {
  const wall = parseSlotId(slotId);
  if (!wall) return { refusal: 'invalid_slot' };
  const id = slotIdOf(wall);
  const slot = candidateSlots(rules).find((candidate) => candidate.id === id);
  return slot ? { slot } : { refusal: 'not_offerable' };
}

/**
 * What the agent may offer: the earliest free starts, at most `perDay` a day so
 * the contact sees days, not one crowded morning.
 */
export function offerableSlots(
  rules: SlotRules,
  busy: ReadonlyArray<BusyInterval>,
  options: {
    assignees: ReadonlyArray<string>;
    preferredAssigneeId?: string | null;
    limit?: number;
    perDay?: number;
    exclude?: ReadonlySet<string>;
  },
): AgendaSlot[] {
  const limit = options.limit ?? 6;
  const perDay = options.perDay ?? 2;
  const perDayCount = new Map<string, number>();
  const picked: AgendaSlot[] = [];
  for (const slot of candidateSlots(rules)) {
    if (options.exclude?.has(slot.id)) continue;
    if (
      !assigneeFor(slot, busy, options.assignees, options.preferredAssigneeId)
        .free
    )
      continue;
    const day = slot.id.slice(0, 10);
    const count = perDayCount.get(day) ?? 0;
    if (count >= perDay) continue;
    perDayCount.set(day, count + 1);
    picked.push(slot);
    if (picked.length >= limit) break;
  }
  return picked;
}

// -- wording ------------------------------------------------------------

export type AgendaLanguage = 'pt' | 'en' | 'es';

export function agendaLanguageOf(
  language: string | null | undefined,
): AgendaLanguage {
  const code = (language ?? '').trim().toLowerCase();
  return code.startsWith('en') ? 'en' : code.startsWith('es') ? 'es' : 'pt';
}

const LOCALES: Record<AgendaLanguage, string> = {
  pt: 'pt-BR',
  en: 'en-US',
  es: 'es-ES',
};

/** "terça-feira, 22/12 às 14h30": the day, the date and the hour, in the zone. */
export function slotLabel(
  startAt: Date,
  timezone: string,
  language: AgendaLanguage = 'pt',
): string {
  const weekday = new Intl.DateTimeFormat(LOCALES[language], {
    timeZone: timezone,
    weekday: 'long',
  }).format(startAt);
  const wall = wallClockOf(startAt, timezone);
  const date = `${pad(wall.day)}/${pad(wall.month)}`;
  if (language === 'pt') {
    const hour = wall.minute
      ? `${wall.hour}h${pad(wall.minute)}`
      : `${wall.hour}h`;
    return `${weekday}, ${date} às ${hour}`;
  }
  const time = `${pad(wall.hour)}:${pad(wall.minute)}`;
  return language === 'en'
    ? `${weekday}, ${date} at ${time}`
    : `${weekday}, ${date} a las ${time}`;
}

export type BookingReplyInput =
  | { kind: 'booked'; label: string }
  | { kind: 'already_scheduled'; label: string }
  | { kind: 'alternatives'; labels: string[] }
  | { kind: 'team_will_confirm' };

const REPLIES: Record<
  AgendaLanguage,
  {
    booked: (label: string) => string;
    already: (label: string) => string;
    alternatives: (labels: string[]) => string;
    team: string;
  }
> = {
  pt: {
    booked: (label) =>
      `Agendado! Ficamos combinados para ${label}. Se precisar mudar, é só avisar por aqui.`,
    already: (label) =>
      `Você já tem um horário reservado: ${label}. Se quiser mudar, é só me dizer.`,
    alternatives: (labels) =>
      `Esse horário não está mais disponível. Tenho estes: ${labels.join('; ')}. Qual prefere?`,
    team: 'Esse horário não está mais disponível e não tenho outro livre agora. Uma pessoa da equipe vai confirmar o melhor horário com você por aqui.',
  },
  en: {
    booked: (label) =>
      `Booked! We are set for ${label}. If you need to change it, just let me know here.`,
    already: (label) =>
      `You already have a time reserved: ${label}. If you want to change it, just tell me.`,
    alternatives: (labels) =>
      `That time is no longer available. I have these: ${labels.join('; ')}. Which one do you prefer?`,
    team: 'That time is no longer available and I have no other free slot right now. A person from the team will confirm the best time with you here.',
  },
  es: {
    booked: (label) =>
      `¡Agendado! Quedamos para ${label}. Si necesitas cambiarlo, avísame por aquí.`,
    already: (label) =>
      `Ya tienes un horario reservado: ${label}. Si quieres cambiarlo, dímelo.`,
    alternatives: (labels) =>
      `Ese horario ya no está disponible. Tengo estos: ${labels.join('; ')}. ¿Cuál prefieres?`,
    team: 'Ese horario ya no está disponible y no tengo otro libre ahora. Una persona del equipo confirmará contigo el mejor horario por aquí.',
  },
};

/**
 * What the contact reads once the server has answered. Written by the server,
 * never by the model: "confirmed" only ever comes from here, after the item
 * exists.
 */
export function composeBookingReply(
  input: BookingReplyInput,
  language: AgendaLanguage,
): string {
  const text = REPLIES[language];
  switch (input.kind) {
    case 'booked':
      return text.booked(input.label);
    case 'already_scheduled':
      return text.already(input.label);
    case 'alternatives':
      return text.alternatives(input.labels);
    case 'team_will_confirm':
      return text.team;
  }
}

// -- settings -----------------------------------------------------------

/**
 * The agenda rules a company's LeadFlow settings carry: the structured
 * availability (`metadata.agendaAvailability`, only when configured) and the
 * days it does not serve (`metadata.appointmentsCalendar.closedDates`).
 */
export function agendaRulesFromSettings(
  metadata: Record<string, unknown> | null | undefined,
): { availability: AgendaAvailability | null; closedDates: Set<string> } {
  const availability = normalizeAgendaAvailability(
    metadata?.agendaAvailability,
  );
  const calendar = metadata?.appointmentsCalendar;
  const closed =
    calendar && typeof calendar === 'object'
      ? (calendar as Record<string, unknown>).closedDates
      : null;
  const closedDates = new Set<string>();
  if (Array.isArray(closed))
    for (const entry of closed) {
      const date =
        entry && typeof entry === 'object'
          ? (entry as Record<string, unknown>).date
          : null;
      if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date))
        closedDates.add(date);
    }
  return {
    availability: isAvailabilityConfigured(availability) ? availability : null,
    closedDates,
  };
}

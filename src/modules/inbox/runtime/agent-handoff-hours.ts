/**
 * The notice a contact gets when the conversation is handed to the team while
 * the company is closed. Written by the server from the company's registered
 * hours, so the model never states a day or a time on its own.
 */
import {
  safeTimeZone,
  zonedParts,
} from '../../leadflow-automations/services/zoned-time';

type Language = 'pt' | 'en' | 'es';
type Interval = [start: number, end: number];

const DEFAULT_TIME_ZONE = 'America/Sao_Paulo';

/** Monday first, the order the schedule is read out in. */
const DAY_TOKENS = [
  ['monday', 'segunda', 'seg'],
  ['tuesday', 'terca', 'ter'],
  ['wednesday', 'quarta', 'qua'],
  ['thursday', 'quinta', 'qui'],
  ['friday', 'sexta', 'sex'],
  ['saturday', 'sabado', 'sab'],
  ['sunday', 'domingo', 'dom'],
];

const DAY_NAMES: Record<Language, string[]> = {
  pt: [
    'segunda-feira',
    'terça-feira',
    'quarta-feira',
    'quinta-feira',
    'sexta-feira',
    'sábado',
    'domingo',
  ],
  en: [
    'Monday',
    'Tuesday',
    'Wednesday',
    'Thursday',
    'Friday',
    'Saturday',
    'Sunday',
  ],
  es: [
    'lunes',
    'martes',
    'miércoles',
    'jueves',
    'viernes',
    'sábado',
    'domingo',
  ],
};

const RANGE =
  /(\d{1,2})(?:[:h](\d{2}))?h?\s*(?:às|as|até|ate|to|-|–|—|a)\s*(\d{1,2})(?:[:h](\d{2}))?h?/gi;

/**
 * One line per day, as the screens save it ("Segunda-feira: 09:00 às 18:00",
 * "monday: 09:00-17:00", "saturday: closed"). A line that cannot be read makes
 * the whole schedule unknown: a wrong hour told to a contact is worse than none.
 */
function parseWeek(text: string): Interval[][] | null {
  const week: Interval[][] = DAY_TOKENS.map(() => []);
  for (const line of text.split(/\r?\n/).map((item) => item.trim())) {
    if (!line) continue;
    const colon = line.indexOf(':');
    const token = line
      .slice(0, Math.max(colon, 0))
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/-feira$/, '')
      .trim();
    const day = DAY_TOKENS.findIndex((names) => names.includes(token));
    if (day < 0) return null;
    const value = line.slice(colon + 1);
    if (/fechad|closed|cerrado/i.test(value)) continue;
    const ranges = [...value.matchAll(RANGE)];
    if (!ranges.length) return null;
    for (const [, fromHour, fromMinute, toHour, toMinute] of ranges) {
      const start = Number(fromHour) * 60 + Number(fromMinute ?? 0);
      const end = Number(toHour) * 60 + Number(toMinute ?? 0) || 24 * 60;
      if (start >= end || end > 24 * 60) return null;
      week[day].push([start, end]);
    }
    week[day].sort((left, right) => left[0] - right[0]);
  }
  return week.some((day) => day.length) ? week : null;
}

function clock(minutes: number, language: Language): string {
  const hour = Math.floor(minutes / 60);
  const minute = String(minutes % 60).padStart(2, '0');
  if (language === 'pt') return `${hour}h${minutes % 60 ? minute : ''}`;
  return `${String(hour).padStart(2, '0')}:${minute}`;
}

/** "de segunda a sexta-feira, das 9h às 17h e sábado, das 9h às 12h". */
function describeWeek(week: Interval[][], language: Language): string {
  const names = DAY_NAMES[language];
  const hours = week.map((day) =>
    day
      .map(([start, end]) => {
        const from = clock(start, language);
        const to = clock(end, language);
        if (language === 'pt') return `das ${from} às ${to}`;
        return language === 'es' ? `de ${from} a ${to}` : `${from}–${to}`;
      })
      .join({ pt: ' e ', en: ' and ', es: ' y ' }[language]),
  );
  const groups: string[] = [];
  for (let first = 0; first < 7; first += 1) {
    if (!hours[first]) continue;
    let last = first;
    while (last < 6 && hours[last + 1] === hours[first]) last += 1;
    const short =
      language === 'pt' && names[last].endsWith('-feira')
        ? names[first].replace('-feira', '')
        : names[first];
    const days =
      last === first
        ? names[first]
        : last === first + 1
          ? `${names[first]}${{ pt: ' e ', en: ' and ', es: ' y ' }[language]}${names[last]}`
          : {
              pt: `de ${short} a ${names[last]}`,
              en: `${names[first]} to ${names[last]}`,
              es: `de ${names[first]} a ${names[last]}`,
            }[language];
    groups.push(`${days}, ${hours[first]}`);
    first = last;
  }
  return groups.join('; ');
}

const NOTICE: Record<Language, (week: string, back: string) => string> = {
  pt: (week, back) =>
    `Só um aviso: agora estamos fora do horário de atendimento, que é ${week}. A equipe vai responder por aqui ${back}.`,
  en: (week, back) =>
    `Just so you know: we are currently outside our business hours (${week}). Our team will reply here ${back}.`,
  es: (week, back) =>
    `Solo un aviso: ahora estamos fuera del horario de atención, que es ${week}. El equipo te responderá por aquí ${back}.`,
};

/**
 * The notice to add to a transfer made at `now`, or null when the company is
 * open or its hours are not registered in a readable form.
 */
export function outOfHoursNotice(input: {
  /** `service.businessHours` of the published company context. */
  hours: unknown;
  /** `identity.timezone` of the company; Brasília time when not usable. */
  timezone: unknown;
  /** `metadata.appointmentsCalendar.closedDates`: holidays and days off. */
  closedDates: unknown;
  now: Date;
  language: string;
}): string | null {
  const week = typeof input.hours === 'string' ? parseWeek(input.hours) : null;
  if (!week) return null;
  const timeZone =
    typeof input.timezone === 'string' &&
    safeTimeZone(input.timezone) === input.timezone
      ? input.timezone
      : DEFAULT_TIME_ZONE;
  const code = input.language.trim().toLowerCase();
  const language: Language = code.startsWith('en')
    ? 'en'
    : code.startsWith('es')
      ? 'es'
      : 'pt';
  const closed = new Set(
    (Array.isArray(input.closedDates) ? input.closedDates : []).map(
      (entry: { date?: unknown } | null) => entry?.date,
    ),
  );
  const local = zonedParts(input.now, timeZone);
  const minutes = local.hour * 60 + local.minute;

  for (let offset = 0; offset <= 30; offset += 1) {
    // The local calendar day, held in UTC so adding days cannot skip one.
    const date = new Date(
      Date.UTC(local.year, local.month - 1, local.day + offset),
    );
    const iso = date.toISOString().slice(0, 10);
    if (closed.has(iso)) continue;
    const day = (date.getUTCDay() + 6) % 7;
    const open = week[day];
    if (offset === 0) {
      if (open.some(([start, end]) => minutes >= start && minutes < end))
        return null;
    }
    const next = open.find(([start]) => offset > 0 || start > minutes);
    if (!next) continue;
    const name = DAY_NAMES[language][day];
    const shortDate = `${iso.slice(8)}/${iso.slice(5, 7)}`;
    const at = clock(next[0], language);
    const back = {
      pt: `a partir de ${offset === 0 ? 'hoje' : offset === 1 ? `amanhã (${name}, ${shortDate})` : `${name} (${shortDate})`}, às ${at}`,
      en: `from ${offset === 0 ? 'today' : offset === 1 ? `tomorrow (${name}, ${shortDate})` : `${name} (${shortDate})`} at ${at}`,
      es: `a partir de ${offset === 0 ? 'hoy' : offset === 1 ? `mañana (${name}, ${shortDate})` : `el ${name} (${shortDate})`} a las ${at}`,
    }[language];
    return NOTICE[language](describeWeek(week, language), back);
  }
  return null;
}

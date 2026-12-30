/**
 * The notice a contact gets when the conversation is handed to the team while
 * the company is closed. Written by the server from the company's registered
 * hours, holidays and recess, so the model never states a day or a time on its
 * own.
 */
import {
  isClosedDay,
  onRecess,
  type CompanyClosures,
} from '../../appointments/company-closures';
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

type CompanyHours = {
  /** `service.businessHours` of the published company context. */
  hours: unknown;
  /** `identity.timezone` of the company; Brasília time when not usable. */
  timezone: unknown;
  /** Registered dates, holidays and recess. */
  closures: CompanyClosures;
  now: Date;
};

const NOTICE: Record<Language, (week: string, back: string) => string> = {
  pt: (week, back) =>
    `Só um aviso: agora estamos fora do horário de atendimento, que é ${week}. A equipe vai responder por aqui ${back}.`,
  en: (week, back) =>
    `Just so you know: we are currently outside our business hours (${week}). Our team will reply here ${back}.`,
  es: (week, back) =>
    `Solo un aviso: ahora estamos fuera del horario de atención, que es ${week}. El equipo te responderá por aquí ${back}.`,
};

const EXCEPT_HOLIDAYS: Record<Language, string> = {
  pt: ', exceto feriados',
  en: ', except public holidays',
  es: ', excepto feriados',
};

const RECESS_NOTICE: Record<Language, (back: string) => string> = {
  pt: (back) =>
    `Só um aviso: estamos em recesso. A equipe vai responder por aqui ${back}.`,
  en: (back) =>
    `Just so you know: we are currently on a break. Our team will reply here ${back}.`,
  es: (back) =>
    `Solo un aviso: estamos en receso. El equipo te responderá por aquí ${back}.`,
};

const AFTER_RECESS: Record<Language, string> = {
  pt: 'assim que o recesso terminar',
  en: 'as soon as the break is over',
  es: 'en cuanto termine el receso',
};

function localNow(input: { timezone: unknown; now: Date }) {
  const timeZone =
    typeof input.timezone === 'string' &&
    safeTimeZone(input.timezone) === input.timezone
      ? input.timezone
      : DEFAULT_TIME_ZONE;
  const local = zonedParts(input.now, timeZone);
  return {
    today: isoAfter(local, 0),
    minutes: local.hour * 60 + local.minute,
    local,
  };
}

/** The local calendar day, held in UTC so adding days cannot skip one. */
function isoAfter(
  day: { year: number; month: number; day: number },
  offset: number,
): string {
  return new Date(Date.UTC(day.year, day.month - 1, day.day + offset))
    .toISOString()
    .slice(0, 10);
}

const weekdayOf = (iso: string) =>
  (new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7;

/** "a partir de amanhã (quinta-feira, 31/12), às 9h". */
function backOn(
  iso: string,
  offset: number,
  time: string | null,
  language: Language,
): string {
  const name = DAY_NAMES[language][weekdayOf(iso)];
  const date = `${iso.slice(8)}/${iso.slice(5, 7)}`;
  const at = time
    ? { pt: `, às ${time}`, en: ` at ${time}`, es: ` a las ${time}` }[language]
    : '';
  const day = {
    pt: [
      'hoje',
      `amanhã (${name}, ${date})`,
      `${name} (${date})`,
      'a partir de ',
    ],
    en: ['today', `tomorrow (${name}, ${date})`, `${name} (${date})`, 'from '],
    es: [
      'hoy',
      `mañana (${name}, ${date})`,
      `el ${name} (${date})`,
      'a partir de ',
    ],
  }[language];
  return `${day[3]}${day[Math.min(offset, 2)]}${at}`;
}

/**
 * The notice to add to a transfer made at `now`, or null when the company is
 * open, or when it is closed and there is nothing reliable to say about it.
 */
export function outOfHoursNotice(
  input: CompanyHours & { language: string },
): string | null {
  const code = input.language.trim().toLowerCase();
  const language: Language = code.startsWith('en')
    ? 'en'
    : code.startsWith('es')
      ? 'es'
      : 'pt';
  const { closures } = input;
  const { today, minutes, local } = localNow(input);
  const week = typeof input.hours === 'string' ? parseWeek(input.hours) : null;
  const recess = onRecess(closures, today);
  if (!recess && !week) return null;

  const openNow =
    !isClosedDay(closures, today) &&
    week?.[weekdayOf(today)].some(
      ([start, end]) => minutes >= start && minutes < end,
    );
  if (openNow) return null;

  const returnsOn = recess ? (closures.recess?.returnsOn ?? null) : null;
  // Days until the first one worth looking at: today, or the end of the recess.
  const first = returnsOn
    ? (Date.parse(returnsOn) - Date.parse(today)) / 86_400_000
    : 0;
  let back: string | null = null;
  if (recess && !returnsOn) back = AFTER_RECESS[language];
  else if (week)
    for (let offset = first; offset <= first + 30; offset += 1) {
      const iso = isoAfter(local, offset);
      if (isClosedDay(closures, iso)) continue;
      const next = week[weekdayOf(iso)].find(
        ([start]) => offset > 0 || start > minutes,
      );
      if (!next) continue;
      back = backOn(iso, offset, clock(next[0], language), language);
      break;
    }
  if (recess)
    return RECESS_NOTICE[language](
      back ?? backOn(returnsOn as string, first, null, language),
    );
  if (!back || !week) return null;
  const holidays = closures.worksOnHolidays ? '' : EXCEPT_HOLIDAYS[language];
  return NOTICE[language](`${describeWeek(week, language)}${holidays}`, back);
}

/**
 * Told to the model on a day nobody works, so it does not promise a person.
 * Weekly hours are left to the notice above.
 */
export function closureNote(input: CompanyHours): string | null {
  const { today } = localNow(input);
  if (!isClosedDay(input.closures, today)) return null;
  const returnsOn = input.closures.recess?.returnsOn;
  const reason = onRecess(input.closures, today)
    ? `a empresa está em recesso${returnsOn ? ` e volta em ${returnsOn.split('-').reverse().join('/')}` : ''}`
    : 'hoje é feriado ou dia sem atendimento';
  return `Não há ninguém da equipe atendendo agora: ${reason}. Continue atendendo e coletando os dados normalmente; não prometa atendimento imediato nem retorno hoje. Ao transferir, não fale de datas nem de horários: o servidor acrescenta esse aviso.`;
}

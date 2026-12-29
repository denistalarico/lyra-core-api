import {
  addDays,
  zonedDay,
  zonedInstant,
  type OrionCalendarDay,
} from '../orion/tools/orion-period';

/**
 * How the rules of the Orion read a sentence in Portuguese: a leaf, shared by
 * every rule file.
 */
export type Clock = { now: Date; timeZone: string };

/**
 * The sentence without accents and in lower case, position by position the
 * same as the original, so a name is cut from what the person typed.
 */
export type Sentence = { raw: string; folded: string };

export function sentence(text: string): Sentence {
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

/** Greetings and "você pode…" before the order, in the folded sentence. */
export const PREFIX =
  /^(?:(?:por favor|orion|oi|ola|bom dia|boa tarde|boa noite)[,! ]+)*(?:(?:(?:voce|vc) )?(?:pode|poderia|consegue) (?:me )?|(?:eu )?(?:quero|preciso|gostaria|queria) (?:de |que (?:(?:voce|vc) )?)?)?/;

export const cut = (
  s: Sentence,
  from: number,
  to = s.raw.length,
): Sentence => ({
  raw: s.raw.slice(from, to),
  folded: s.folded.slice(from, to),
});

/** Removes a match, leaving one space where it was. */
export function drop(s: Sentence, match: RegExpExecArray): Sentence {
  const end = match.index + match[0].length;
  return {
    raw: `${s.raw.slice(0, match.index)} ${s.raw.slice(end)}`,
    folded: `${s.folded.slice(0, match.index)} ${s.folded.slice(end)}`,
  };
}

/** A name as typed: no surrounding punctuation, quotes or filler. */
export function clean(value: string): string | undefined {
  const text = value
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;:.\-"'“”]+|[\s,;:.\-"'“”]+$/g, '')
    .trim();
  return text ? text.slice(0, 160) : undefined;
}

/** The raw text of a capture group (the regex carries the `d` flag). */
export function group(
  s: Sentence,
  match: RegExpExecArray,
  index: number,
): Sentence {
  const range = match.indices?.[index];
  return range ? cut(s, range[0], range[1]) : cut(s, 0, 0);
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

export type When = {
  /** The day that was said, with or without a time. */
  day?: OrionCalendarDay;
  /** The time that was said, with or without a day. */
  time?: { h: number; m: number };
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
  return { day, time: begins ?? undefined, start, end, rest, unclear };
}

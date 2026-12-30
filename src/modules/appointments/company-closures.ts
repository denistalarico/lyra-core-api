/**
 * The days a company has nobody working: the dates it registered, the national
 * holidays (unless it works on them) and its recess. One reading, shared by the
 * agenda the agent books on and by what the agent tells the contact.
 */
import { resolveHolidays } from '../social-planner/services/commemorative-dates.resolver';

export type CompanyClosures = {
  /** `YYYY-MM-DD` dates the company registered as closed. */
  registered: ReadonlySet<string>;
  worksOnHolidays: boolean;
  /** Set while the company is on recess; `returnsOn` is its first day back. */
  recess: { returnsOn: string | null } | null;
  /** ISO 3166-1 alpha-2 of the company; null reads as the catalog default. */
  country: string | null;
};

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const isoDay = (value: unknown): string | null =>
  typeof value === 'string' && ISO_DAY.test(value) ? value : null;

/** Reads `metadata.appointmentsCalendar` and the published company address. */
export function companyClosuresOf(
  metadata: Record<string, unknown> | null | undefined,
  companyContext?: Record<string, unknown> | null,
): CompanyClosures {
  const calendar = record(record(metadata).appointmentsCalendar);
  const registered = new Set<string>();
  if (Array.isArray(calendar.closedDates))
    for (const entry of calendar.closedDates) {
      const date = isoDay(record(entry).date);
      if (date) registered.add(date);
    }
  const country = record(
    record(record(companyContext).contact).address,
  ).country;
  return {
    registered,
    worksOnHolidays: calendar.worksOnHolidays === true,
    recess:
      calendar.recessActive === true
        ? { returnsOn: isoDay(calendar.recessReturnsOn) }
        : null,
    country: typeof country === 'string' ? country : null,
  };
}

/** A recess ends by itself on the day the company said it would be back. */
export function onRecess(closures: CompanyClosures, day: string): boolean {
  const { recess } = closures;
  return (
    recess !== null && (recess.returnsOn === null || day < recess.returnsOn)
  );
}

/** Whether nobody works on this `YYYY-MM-DD` day, whatever the weekly hours. */
export function isClosedDay(closures: CompanyClosures, day: string): boolean {
  if (onRecess(closures, day) || closures.registered.has(day)) return true;
  if (closures.worksOnHolidays) return false;
  // Optional ones (Carnaval, Corpus Christi) are the company's to register.
  return resolveHolidays({
    periodStart: day,
    periodEnd: day,
    country: closures.country,
  }).some((entry) => entry.holiday === 'public');
}

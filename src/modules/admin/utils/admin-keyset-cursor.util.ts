import { BadRequestException } from '@nestjs/common';

/** Microsecond-precision UTC timestamp, as produced by `ADMIN_CURSOR_TS_SQL`. */
const CURSOR_TS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * SQL that renders a timestamptz without losing the microseconds Postgres
 * stores (a JS Date would truncate them and break keyset pagination).
 */
export const adminCursorTsSql = (column: string): string =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * The regex only checks the shape. A shape-valid but impossible instant
 * ("2026-02-31T…", "…T24:00:00…") would reach the PostgreSQL cast and fail
 * there as HTTP 500, so the calendar is validated here on the text itself —
 * never through `Date`, which would also drop the microseconds.
 */
function isRealCalendarInstant(ts: string): boolean {
  const match = CURSOR_TS.exec(ts);
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const monthDays = [
    31,
    leap ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return (
    day <= monthDays[month - 1] && hour <= 23 && minute <= 59 && second <= 59
  );
}

export type AdminKeysetCursor = { ts: string; id: string };

export function encodeAdminCursor(cursor: AdminKeysetCursor): string {
  return Buffer.from(JSON.stringify([cursor.ts, cursor.id])).toString(
    'base64url',
  );
}

export function decodeAdminCursor(raw: string): AdminKeysetCursor {
  const invalid = () => new BadRequestException('Invalid pagination cursor.');
  if (raw.length > 200 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== 'string' ||
    typeof parsed[1] !== 'string' ||
    !isRealCalendarInstant(parsed[0]) ||
    !UUID.test(parsed[1])
  ) {
    throw invalid();
  }
  return { ts: parsed[0], id: parsed[1].toLowerCase() };
}

/** Escapes LIKE/ILIKE wildcards so user text is matched literally. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export type AdminPage<T> = {
  items: T[];
  page: { limit: number; hasMore: boolean; nextCursor: string | null };
};

import { BadRequestException } from '@nestjs/common';
import {
  decodeAdminCursor,
  encodeAdminCursor,
  escapeLike,
} from './admin-keyset-cursor.util';

const cursor = {
  ts: '2026-12-09T10:00:00.123456Z',
  id: '5f0c3f0e-7c1d-4a4b-8f43-2a3c2a8f9d11',
};

describe('admin keyset cursor', () => {
  it('round-trips and keeps microsecond precision', () => {
    expect(decodeAdminCursor(encodeAdminCursor(cursor))).toEqual(cursor);
  });

  it.each([
    'not-base64!',
    'x'.repeat(201),
    Buffer.from('{}').toString('base64url'),
    Buffer.from('["2026-12-09","x"]').toString('base64url'),
    Buffer.from(JSON.stringify([cursor.ts, 'not-a-uuid'])).toString(
      'base64url',
    ),
    Buffer.from(JSON.stringify(['2026-12-09T10:00:00Z', cursor.id])).toString(
      'base64url',
    ),
    Buffer.from(JSON.stringify([cursor.ts, cursor.id, 'extra'])).toString(
      'base64url',
    ),
  ])('rejects malformed cursor %#', (raw) => {
    expect(() => decodeAdminCursor(raw)).toThrow(BadRequestException);
  });

  it.each([
    '2026-12-09T10:00:00.000001Z',
    '2024-02-29T23:59:59.999999Z',
    '2000-02-29T00:00:00.000000Z',
    '2026-01-31T00:00:00.123456Z',
  ])('accepts the real instant %s with microseconds intact', (ts) => {
    expect(decodeAdminCursor(encodeAdminCursor({ ...cursor, ts })).ts).toBe(ts);
  });

  it.each([
    ['nonexistent month', '2026-13-01T10:00:00.123456Z'],
    ['month zero', '2026-00-10T10:00:00.123456Z'],
    ['impossible day', '2026-02-31T10:00:00.123456Z'],
    ['day zero', '2026-03-00T10:00:00.123456Z'],
    ['30 days in a 30-day month + 1', '2026-04-31T10:00:00.123456Z'],
    ['non-leap February 29', '2026-02-29T10:00:00.123456Z'],
    ['century non-leap February 29', '1900-02-29T10:00:00.123456Z'],
    ['hour 24', '2026-12-09T24:00:00.123456Z'],
    ['minute 60', '2026-12-09T10:60:00.123456Z'],
    ['leap second 60', '2026-12-09T10:00:60.123456Z'],
    ['year zero', '0000-12-09T10:00:00.123456Z'],
  ])('rejects %s before it reaches PostgreSQL', (_name, ts) => {
    expect(() =>
      decodeAdminCursor(encodeAdminCursor({ ...cursor, ts })),
    ).toThrow(BadRequestException);
  });

  it('escapes LIKE wildcards', () => {
    expect(escapeLike('a%b_c\\d')).toBe('a\\%b\\_c\\\\d');
  });
});

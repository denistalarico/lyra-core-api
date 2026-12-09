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

  it('escapes LIKE wildcards', () => {
    expect(escapeLike('a%b_c\\d')).toBe('a\\%b\\_c\\\\d');
  });
});

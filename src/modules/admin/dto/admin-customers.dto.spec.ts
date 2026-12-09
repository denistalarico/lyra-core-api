import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  ListAdminAuditEventsQueryDto,
  ListAdminCustomersQueryDto,
} from './admin-customers.dto';

const errors = <T extends object>(cls: new () => T, plain: object) =>
  validateSync(plainToInstance(cls, plain), {
    whitelist: true,
    forbidNonWhitelisted: true,
  }).map((error) => error.property);

describe('ListAdminCustomersQueryDto', () => {
  it('accepts valid filters and defaults the limit', () => {
    const dto = plainToInstance(ListAdminCustomersQueryDto, {
      q: '  acme ',
      type: 'agency',
      status: 'active',
      product: 'social',
    });
    expect(validateSync(dto)).toEqual([]);
    expect(dto.q).toBe('acme');
    expect(dto.limit).toBe(25);
  });

  it.each([
    [{ limit: '101' }, 'limit'],
    [{ limit: '0' }, 'limit'],
    [{ limit: 'abc' }, 'limit'],
    [{ type: 'unknown' }, 'type'],
    [{ status: 'deleted' }, 'status'],
    [{ product: 'billing' }, 'product'],
    [{ q: 'x'.repeat(121) }, 'q'],
    [{ unexpected: '1' }, 'unexpected'],
  ])('rejects %j', (plain, property) => {
    expect(errors(ListAdminCustomersQueryDto, plain)).toContain(property);
  });
});

describe('ListAdminAuditEventsQueryDto', () => {
  it('accepts a full valid filter set', () => {
    expect(
      errors(ListAdminAuditEventsQueryDto, {
        actorAdminId: '5f0c3f0e-7c1d-4a4b-8f43-2a3c2a8f9d11',
        actionPrefix: 'admin.customers.',
        targetType: 'customer',
        outcome: 'denied',
        from: '2026-12-01T00:00:00Z',
        to: '2026-12-09',
        limit: '100',
      }),
    ).toEqual([]);
  });

  it.each([
    [{ actorAdminId: 'nope' }, 'actorAdminId'],
    [{ outcome: 'ok' }, 'outcome'],
    [{ from: 'yesterday' }, 'from'],
    [{ to: '2026-13-45' }, 'to'],
    [{ action: "x'; DROP TABLE" }, 'action'],
    [{ actionPrefix: 'a b' }, 'actionPrefix'],
    [{ limit: '500' }, 'limit'],
  ])('rejects %j', (plain, property) => {
    expect(errors(ListAdminAuditEventsQueryDto, plain)).toContain(property);
  });
});

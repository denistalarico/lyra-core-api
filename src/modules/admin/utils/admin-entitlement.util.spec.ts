import { isActiveProductEntitlement } from '../../../common/context/product-entitlement-availability';
import { ProductEntitlementStatus as S } from '../../platform/enums/platform-product.enums';
import { describeEntitlementAvailability } from './admin-entitlement.util';

const now = new Date('2026-12-09T12:00:00Z');
const day = 86_400_000;
const at = (offset: number) => new Date(now.getTime() + offset * day);
const row = (
  status: S,
  startsAt: Date | null = null,
  endsAt: Date | null = null,
  trialEndsAt: Date | null = null,
) => ({ status, startsAt, endsAt, trialEndsAt });

describe('describeEntitlementAvailability', () => {
  it.each([
    ['active, no window', row(S.Active), true, 'available'],
    ['active, future start', row(S.Active, at(2)), false, 'not_started'],
    ['active, ended', row(S.Active, at(-9), at(-1)), false, 'ended'],
    [
      'trial, trial over',
      row(S.Trial, null, null, at(-1)),
      false,
      'trial_ended',
    ],
    ['trial in progress', row(S.Trial, null, null, at(3)), true, 'available'],
    ['suspended', row(S.Suspended), false, 'status_not_available'],
    ['expired', row(S.Expired), false, 'status_not_available'],
    ['cancelled', row(S.Cancelled), false, 'status_not_available'],
  ] as const)('%s', (_label, entitlement, entitledNow, reason) => {
    const result = describeEntitlementAvailability(entitlement, now);
    expect(result).toEqual({ entitledNow, reason });
    expect(result.entitledNow).toBe(
      isActiveProductEntitlement(entitlement, now),
    );
  });
});

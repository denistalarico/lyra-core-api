import { isActiveProductEntitlement } from '../../../common/context/product-entitlement-availability';
import type { TenantProductEntitlementEntity } from '../../platform/entities/tenant-product-entitlement.entity';
import { ProductEntitlementStatus } from '../../platform/enums/platform-product.enums';

export type AdminEntitlementReason =
  | 'available'
  | 'status_not_available'
  | 'not_started'
  | 'ended'
  | 'trial_ended';

type EntitlementWindow = Pick<
  TenantProductEntitlementEntity,
  'status' | 'startsAt' | 'endsAt' | 'trialEndsAt'
>;

/**
 * `entitledNow` is the canonical helper's answer (administrative record plus
 * validity window). It is NOT proof that access is blocked or granted at
 * runtime: Admin-driven enforcement belongs to AD-02.4.
 */
export function describeEntitlementAvailability(
  entitlement: EntitlementWindow,
  now: Date,
): { entitledNow: boolean; reason: AdminEntitlementReason } {
  const entitledNow = isActiveProductEntitlement(entitlement, now);
  if (entitledNow) return { entitledNow, reason: 'available' };
  if (
    entitlement.status !== ProductEntitlementStatus.Active &&
    entitlement.status !== ProductEntitlementStatus.Trial
  ) {
    return { entitledNow, reason: 'status_not_available' };
  }
  if (entitlement.startsAt && entitlement.startsAt > now) {
    return { entitledNow, reason: 'not_started' };
  }
  if (entitlement.endsAt && entitlement.endsAt <= now) {
    return { entitledNow, reason: 'ended' };
  }
  return { entitledNow, reason: 'trial_ended' };
}

// PRIV-01 §7 / PRIV-D06 — who may record which privacy decision.
//
// Reuses the real roles: Agency `workspace_users.role` (owner/admin/manager/
// member, normalised exactly like `PlatformPermissionService`) and Client Area
// `client_area_memberships.role` (`client_owner` is the only owner). No new role,
// no delegation domain. This matrix is ADDITIONAL to the product-bound RBAC
// permission key the Agency routes already require
// (`{leadflow|social}.settings.telemetry.{view.admin|manage.owner_only}`): an
// actor needs both.
//
// | Actor                                   | accept | decline | revoke | erasure |
// |-----------------------------------------|--------|---------|--------|---------|
// | Agency Owner — own context              | yes    | yes     | yes    | yes     |
// | Agency Owner — managed client           | yes    | yes     | yes    | yes     |
// | Agency Admin — managed client           | yes    | no      | no     | no      |
// | Client Owner — own company (Client Area)| yes    | yes     | yes    | yes     |
// | Everyone else (incl. Admin own context, |        |         |        |         |
// |   Manager, Member, client non-owners)   | no     | no      | no     | no      |
//
// `decline` follows `revoke`: an initial refusal is a decision the Admin
// exception (accept on behalf of a managed client) does not cover.
//
// IMPORTANT: passing this check is a TECHNICAL authorization only. Whether the
// agency may legally represent the client depends on the agency↔client
// contract (dependency PRIV-DEP-01 in docs/legal/privacy-decisions.md).

import { PlatformRoleKey } from '../../permissions/enums/permission.enums';

export type PrivacyOperation =
  | 'accept'
  | 'decline'
  | 'revoke'
  | 'request_erasure';

export const PRIVACY_OPERATIONS: readonly PrivacyOperation[] = [
  'accept',
  'decline',
  'revoke',
  'request_erasure',
];

/** Recorded on every new decision row (`actor_capacity`). */
export type PrivacyActorCapacity =
  | 'agency_owner_own_context'
  | 'agency_owner_on_behalf_of_client'
  | 'agency_admin_on_behalf_of_client'
  | 'client_owner_own_company';

export const PRIVACY_ACTOR_CAPACITIES: readonly PrivacyActorCapacity[] = [
  'agency_owner_own_context',
  'agency_owner_on_behalf_of_client',
  'agency_admin_on_behalf_of_client',
  'client_owner_own_company',
];

export type PrivacyActor =
  | {
      surface: 'agency';
      userId: string;
      /** Role from the verified Agency membership (`RequestContext.role`). */
      role: string | null | undefined;
      /** Derived from the server-resolved scope, never from a body field. */
      representation: 'own_context' | 'managed_client';
    }
  | {
      surface: 'client_area';
      userId: string;
      /** Role from the guard-validated Client Area membership. */
      clientRole: string;
    };

export type PrivacyAuthority = {
  capacity: PrivacyActorCapacity | null;
  operations: Record<PrivacyOperation, boolean>;
};

function normalizeAgencyRole(role: string | null | undefined) {
  if (role === 'owner') return PlatformRoleKey.Owner;
  if (role === 'admin' || role === 'administrator')
    return PlatformRoleKey.Admin;
  if (role === 'manager') return PlatformRoleKey.Manager;
  return PlatformRoleKey.Member;
}

const NONE: Record<PrivacyOperation, boolean> = {
  accept: false,
  decline: false,
  revoke: false,
  request_erasure: false,
};

const FULL: Record<PrivacyOperation, boolean> = {
  accept: true,
  decline: true,
  revoke: true,
  request_erasure: true,
};

export function resolvePrivacyAuthority(actor: PrivacyActor): PrivacyAuthority {
  if (!actor.userId) return { capacity: null, operations: { ...NONE } };

  if (actor.surface === 'client_area') {
    return actor.clientRole === 'client_owner'
      ? { capacity: 'client_owner_own_company', operations: { ...FULL } }
      : { capacity: null, operations: { ...NONE } };
  }

  const role = normalizeAgencyRole(actor.role);
  if (role === PlatformRoleKey.Owner) {
    return {
      capacity:
        actor.representation === 'managed_client'
          ? 'agency_owner_on_behalf_of_client'
          : 'agency_owner_own_context',
      operations: { ...FULL },
    };
  }
  if (
    role === PlatformRoleKey.Admin &&
    actor.representation === 'managed_client'
  ) {
    return {
      capacity: 'agency_admin_on_behalf_of_client',
      operations: { ...NONE, accept: true },
    };
  }
  return { capacity: null, operations: { ...NONE } };
}

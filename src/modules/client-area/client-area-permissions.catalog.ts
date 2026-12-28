import { CLIENT_AREA_MODULE_KEYS } from './client-area.types';
import type {
  ClientAreaResponsibilities,
  ClientAreaPermissionKey,
  ClientAreaRole,
  ClientAreaMemberAccess,
  ClientAreaModuleLevels,
} from './client-area.types';

/**
 * CA1 — Client Area role presets (CA0 §G/§H).
 *
 * A separate catalog on purpose: everything in the Agency
 * `PERMISSION_DEFINITIONS` joins the Agency role matrix and is granted to the
 * Agency Owner automatically. These keys must never be reachable from there,
 * and there is no bypass for `client_admin` — every role gets exactly its
 * preset. Overrides per person are out of scope until a product case exists.
 */
export const CLIENT_AREA_ROLE_PERMISSIONS: Readonly<
  Record<ClientAreaRole, readonly ClientAreaPermissionKey[]>
> = Object.freeze({
  client_owner: Object.freeze([
    'client_area.agency_billing.view',
    'client_area.approvals.view',
    'client_area.approvals.comment',
    'client_area.approvals.decide',
    'client_area.approvals.edit_text',
    'client_area.approvals.manage',
    'client_area.conversations.view',
    'client_area.conversations.send',
    'client_area.self.overview.view',
  ] as const),
  client_member: Object.freeze([]),
  client_admin: Object.freeze([
    'client_area.approvals.view',
    'client_area.approvals.comment',
    'client_area.approvals.decide',
    'client_area.approvals.edit_text',
    'client_area.conversations.view',
    'client_area.conversations.send',
    'client_area.self.overview.view',
  ] as const),
  client_operator: Object.freeze([
    'client_area.approvals.view',
    'client_area.approvals.comment',
    'client_area.approvals.decide',
    'client_area.approvals.edit_text',
    'client_area.conversations.view',
    'client_area.conversations.send',
    'client_area.self.overview.view',
  ] as const),
  // CCOM1 §18 — a viewer reads the thread but cannot send. Note this differs
  // from approvals, where a viewer may comment: an approval comment is scoped
  // to one artefact under review, while a conversation message is an open
  // channel to the agency, so the write there is the operator's call.
  client_viewer: Object.freeze([
    'client_area.approvals.view',
    'client_area.approvals.comment',
    'client_area.conversations.view',
    // PD4 — a viewer reads the overview. The surface is read-only by nature,
    // so there is no narrower variant to withhold; the gate that matters for
    // the self-context is self access itself (PD3 §7), re-evaluated per
    // request, not a split between reading and acting on a number.
    'client_area.self.overview.view',
  ] as const),
});

export function permissionsForClientAreaRole(
  role: ClientAreaRole,
): ReadonlySet<ClientAreaPermissionKey> {
  return new Set(CLIENT_AREA_ROLE_PERMISSIONS[role]);
}

/** F2/D1 — effective responsibilities: the Owner always holds all of them. */
export function memberResponsibilities(
  role: ClientAreaRole,
  stored: Partial<ClientAreaResponsibilities> = {},
): ClientAreaResponsibilities {
  const owner = role === 'client_owner';
  return {
    financeiro: owner || stored.financeiro === true,
    aprovador: owner || stored.aprovador === true,
    publicador: owner || stored.publicador === true,
  };
}

/** Company gates are resolved before levels: Owner never bypasses a disabled module. */
export function resolveMemberAccess(
  role: ClientAreaRole,
  modules: Partial<Record<string, boolean>>,
  levels: ClientAreaModuleLevels,
  responsibilities: Partial<ClientAreaResponsibilities> = {},
): ClientAreaMemberAccess {
  const { financeiro } = memberResponsibilities(role, responsibilities);
  return Object.fromEntries(
    CLIENT_AREA_MODULE_KEYS.map((key) => {
      // Billing has no module level: the responsibility is what opens it.
      const level =
        role === 'client_owner'
          ? 'manager'
          : key === 'agency_billing'
            ? financeiro
              ? 'operator'
              : null
            : (levels[key] ?? null);
      const allowed = key !== 'agency_billing' || financeiro;
      // CA-AN1 (D-AN-13): a Viewer never reaches Analytics — it may hold
      // numbers outside what that person should see.
      const levelAllowed = key !== 'analytics' || level !== 'viewer';
      const available =
        modules[key] === true && allowed && level !== null && levelAllowed;
      return [
        key,
        available
          ? { available, level }
          : {
              available: false,
              level: null,
              reason: !modules[key]
                ? 'module_unavailable'
                : !allowed
                  ? 'owner_required'
                  : level === null
                    ? 'no_access'
                    : 'level_not_allowed',
            },
      ];
    }),
  ) as ClientAreaMemberAccess;
}

export function permissionsForMemberAccess(
  access: ClientAreaMemberAccess,
  role?: ClientAreaRole,
  responsibilities: Partial<ClientAreaResponsibilities> = {},
): ReadonlySet<ClientAreaPermissionKey> {
  const result = new Set<ClientAreaPermissionKey>();
  if (access.agency_billing.available)
    result.add('client_area.agency_billing.view');
  if (access.approvals.available) {
    result.add('client_area.approvals.view');
    if (role === 'client_owner') result.add('client_area.approvals.manage');
    if (access.approvals.level !== 'viewer') {
      result.add('client_area.approvals.comment');
      result.add('client_area.approvals.edit_text');
    }
    // F2 — deciding takes the module's Manager level (the Owner has it) or the
    // Aprovador responsibility.
    if (
      role === 'client_owner' ||
      access.approvals.level === 'manager' ||
      responsibilities.aprovador === true
    )
      result.add('client_area.approvals.decide');
  }
  if (access.conversations.available) {
    result.add('client_area.conversations.view');
    if (access.conversations.level !== 'viewer')
      result.add('client_area.conversations.send');
  }
  return result;
}

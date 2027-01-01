import {
  PLATFORM_ADMIN_PERMISSIONS,
  PLATFORM_ADMIN_ROLE_KEYS,
  PLATFORM_ADMIN_ROLE_PERMISSIONS,
  type PlatformAdminPermission,
  type PlatformAdminRoleKey,
} from './admin-access.types';

const READS = {
  customers: 'admin.customers.read',
  products: 'admin.products.read',
  users: 'admin.customers.users.read',
  audit: 'admin.audit.read',
  ip: 'admin.audit.ip.read',
  credits: 'admin.ai_credits.read',
  grant: 'admin.ai_credits.manage',
} as const satisfies Record<string, PlatformAdminPermission>;

// AD-02.3 approved matrix, plus the AI wallet (AI-ECO-E3.1):
// [customers, products, users, audit, ip, credits, grant]
const MATRIX: Record<PlatformAdminRoleKey, boolean[]> = {
  super_admin: [true, true, true, true, true, true, true],
  admin: [true, true, true, true, true, true, true],
  support_admin: [true, true, true, false, false, false, false],
  billing_admin: [true, true, false, false, false, true, false],
  operations_admin: [true, true, false, true, true, false, false],
  read_only: [true, true, false, true, false, false, false],
};

describe('AD-02.3 role permission matrix', () => {
  it.each(PLATFORM_ADMIN_ROLE_KEYS)(
    '%s matches the approved matrix',
    (role) => {
      const granted = PLATFORM_ADMIN_ROLE_PERMISSIONS[role];
      const actual = Object.values(READS).map((permission) =>
        granted.includes(permission),
      );
      expect(actual).toEqual(MATRIX[role]);
    },
  );

  it('pins the complete read_only permission set', () => {
    expect([...PLATFORM_ADMIN_ROLE_PERMISSIONS.read_only].sort()).toEqual(
      [
        'admin.access',
        'admin.audit.read',
        'admin.customers.read',
        'admin.internal_users.read',
        'admin.products.read',
        'admin.roles.read',
        'admin.security.read',
        'admin.sessions.read',
        'admin.settings.read',
      ].sort(),
    );
  });

  it('keeps sensitive and write permissions away from read_only', () => {
    const granted = PLATFORM_ADMIN_ROLE_PERMISSIONS.read_only;
    for (const permission of [
      'admin.customers.users.read',
      'admin.audit.ip.read',
      'admin.settings.update',
      'admin.internal_users.create',
      'admin.internal_users.update',
      'admin.internal_users.disable',
      'admin.roles.manage',
      'admin.security.manage',
      'admin.sessions.revoke',
    ] as const) {
      expect(granted).not.toContain(permission);
    }
  });

  it('does not grant a future read permission to read_only by suffix', () => {
    // Simulates the catalog growing: whatever the suffix rule used to pick up
    // must now be absent unless it is in the explicit list.
    const futureRead = 'admin.billing.invoices.read';
    expect(PLATFORM_ADMIN_PERMISSIONS).not.toContain(futureRead);
    expect(PLATFORM_ADMIN_ROLE_PERMISSIONS.read_only).not.toContain(futureRead);
    // Every read_only grant is a catalog permission and an explicit decision:
    // the set is exactly the pinned list above (length guard).
    expect(PLATFORM_ADMIN_ROLE_PERMISSIONS.read_only).toHaveLength(9);
    expect(
      PLATFORM_ADMIN_PERMISSIONS.filter(
        (permission) =>
          permission.endsWith('.read') &&
          !PLATFORM_ADMIN_ROLE_PERMISSIONS.read_only.includes(permission),
      ).sort(),
    ).toEqual([
      'admin.ai_credits.read',
      'admin.audit.ip.read',
      'admin.customers.users.read',
    ]);
  });

  it('never grants wildcards and only knows catalog permissions', () => {
    for (const role of PLATFORM_ADMIN_ROLE_KEYS) {
      for (const permission of PLATFORM_ADMIN_ROLE_PERMISSIONS[role]) {
        expect(permission).not.toContain('*');
        expect(PLATFORM_ADMIN_PERMISSIONS).toContain(permission);
      }
    }
  });

  it('keeps pre-existing grants untouched for specialised roles', () => {
    const base = [
      'admin.access',
      'admin.settings.read',
      'admin.internal_users.read',
    ];
    for (const role of [
      'support_admin',
      'billing_admin',
      'operations_admin',
    ] as const) {
      expect(PLATFORM_ADMIN_ROLE_PERMISSIONS[role]).toEqual(
        expect.arrayContaining(base),
      );
    }
    expect(PLATFORM_ADMIN_ROLE_PERMISSIONS.read_only).not.toContain(
      'admin.security.manage',
    );
  });
});

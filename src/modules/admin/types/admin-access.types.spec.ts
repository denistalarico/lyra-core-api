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
} as const satisfies Record<string, PlatformAdminPermission>;

// AD-02.3 approved matrix: [customers, products, users, audit, ip]
const MATRIX: Record<PlatformAdminRoleKey, boolean[]> = {
  super_admin: [true, true, true, true, true],
  admin: [true, true, true, true, true],
  support_admin: [true, true, true, false, false],
  billing_admin: [true, true, false, false, false],
  operations_admin: [true, true, false, true, true],
  read_only: [true, true, false, true, false],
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

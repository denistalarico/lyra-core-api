import { projectAuditMetadata } from './admin-audit-query.service';

describe('projectAuditMetadata', () => {
  it('discloses only registered reasons, results and field names', () => {
    expect(
      projectAuditMetadata({
        reason: 'unknown_reason',
        result: 'unknown_result',
        changedFields: ['displayName', 'customerEmail', 'free text'],
      }),
    ).toEqual({ changedFields: ['displayName'] });
    expect(
      projectAuditMetadata({
        reason: 'status_change:suspended',
        result: 'denied',
      }),
    ).toEqual({ reason: 'status_change:suspended', result: 'denied' });
    expect(projectAuditMetadata({ reason: 'status_change:unknown' })).toEqual(
      {},
    );
  });

  it('keeps only allow-listed keys whose values pass their validator', () => {
    const projected = projectAuditMetadata({
      reason: 'missing_permission',
      sections: ['summary', 'users'],
      accountType: 'agency',
      email: 'someone@example.com',
      rawPayload: { nested: 'x' },
      requiredPermissions: ['admin.audit.read', 42],
      token: 'abc',
    });
    expect(projected).toEqual({
      reason: 'missing_permission',
      sections: ['summary', 'users'],
      accountType: 'agency',
      requiredPermissions: ['admin.audit.read'],
    });
  });

  it('omits free text under authorized keys instead of echoing it', () => {
    expect(
      projectAuditMetadata({
        reason: 'Customer João Silva (joao@example.com) asked for a refund',
        result: 'SELECT * FROM users',
        identitySource: 'https://evil.example/?p=1',
        accountType: 'a customer called Acme',
        roleKey: 'root',
        method: 'sms to +55 11 99999-0000',
        status: 'whatever the caller said',
      }),
    ).toEqual({});
  });

  it('accepts only known enums and snake_case codes', () => {
    expect(
      projectAuditMetadata({
        reason: 'refresh_token_reuse',
        result: 'denied',
        identitySource: 'platform_admin',
        accountType: 'business',
        roleKey: 'read_only',
        previousRoleKey: 'super_admin',
        newRoleKey: 'support_admin',
        status: 'suspended',
        method: 'email',
      }),
    ).toEqual({
      reason: 'refresh_token_reuse',
      result: 'denied',
      identitySource: 'platform_admin',
      accountType: 'business',
      roleKey: 'read_only',
      previousRoleKey: 'super_admin',
      newRoleKey: 'support_admin',
      status: 'suspended',
      method: 'email',
    });
    for (const bad of ['Has Space', 'UPPER', '1leading', 'x'.repeat(65), '']) {
      expect(projectAuditMetadata({ reason: bad })).toEqual({});
    }
  });

  it('validates every array element and drops the invalid ones', () => {
    expect(
      projectAuditMetadata({
        sections: ['summary', 'secrets', 7, { a: 1 }, null, 'history'],
        requiredPermissions: [
          'admin.audit.read',
          'admin.made.up',
          '*',
          'admin.customers.users.read',
        ],
        changedFields: ['displayName', 'a free sentence', '__proto__x y'],
      }),
    ).toEqual({
      sections: ['summary', 'history'],
      requiredPermissions: ['admin.audit.read', 'admin.customers.users.read'],
      changedFields: ['displayName'],
    });
  });

  it('caps arrays and never returns nested objects or unexpected properties', () => {
    const projected = projectAuditMetadata({
      sections: Array.from({ length: 100 }, () => 'summary'),
      reason: { nested: 'missing_permission' },
      result: ['denied'],
      roleKey: { key: 'admin' },
      extra: 'value',
      __proto__: { polluted: true },
      constructor: 'x',
    });
    expect((projected.sections as string[]).length).toBe(20);
    expect(Object.keys(projected).sort()).toEqual(['sections']);
  });

  it('keeps booleans and numbers out of keys that only accept codes', () => {
    expect(projectAuditMetadata({ reason: true, result: 5 })).toEqual({});
  });

  it('redacts secret-looking values, which then fail validation and vanish', () => {
    expect(projectAuditMetadata({ reason: 'Bearer abc.def.ghi' })).toEqual({});
    expect(
      projectAuditMetadata({
        result: 'eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl',
      }),
    ).toEqual({});
  });

  it('projects historical events of every existing producer', () => {
    const producers: Array<[Record<string, unknown>, Record<string, unknown>]> =
      [
        [
          {
            identitySource: 'ambiguous',
            reason: 'ambiguous_identity',
            result: 'denied',
          },
          {
            identitySource: 'ambiguous',
            reason: 'ambiguous_identity',
            result: 'denied',
          },
        ],
        [
          { method: 'authenticator', flow: 'setup', twoFactorEnabled: true },
          { method: 'authenticator' },
        ],
        [{ result: 'rotated' }, { result: 'rotated' }],
        [{ result: 'session_not_found' }, { result: 'session_not_found' }],
        [{ reason: 'logout' }, { reason: 'logout' }],
        [{ roleKey: 'admin', twoFactorEnabled: true }, { roleKey: 'admin' }],
        [
          {
            reason: 'missing_permission',
            requiredPermissions: ['admin.audit.read'],
          },
          {
            reason: 'missing_permission',
            requiredPermissions: ['admin.audit.read'],
          },
        ],
        [
          {
            accountType: 'agency',
            sections: ['summary', 'entitlements', 'users', 'history'],
          },
          {
            accountType: 'agency',
            sections: ['summary', 'entitlements', 'users', 'history'],
          },
        ],
        [
          {
            targetAdminId: 'a',
            targetUserId: 'b',
            previousRole: 'admin',
            newRole: 'read_only',
          },
          {},
        ],
        [{ availableMethods: ['authenticator', 'email'] }, {}],
        [{ path: 'avatars/secret.png', otherSessionsRevoked: 2 }, {}],
        [{}, {}],
      ];
    for (const [stored, expected] of producers) {
      expect(projectAuditMetadata(stored)).toEqual(expected);
    }
  });

  it('tolerates non-object metadata', () => {
    expect(projectAuditMetadata(null)).toEqual({});
    expect(projectAuditMetadata(undefined)).toEqual({});
    expect(projectAuditMetadata(['a'])).toEqual({});
    expect(projectAuditMetadata('str')).toEqual({});
    expect(projectAuditMetadata(42)).toEqual({});
  });
});

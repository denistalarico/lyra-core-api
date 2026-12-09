import { projectAuditMetadata } from './admin-audit-query.service';

describe('projectAuditMetadata', () => {
  it('keeps only allow-listed keys with primitive or string-array values', () => {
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

  it('redacts secret-looking values even under allowed keys', () => {
    expect(projectAuditMetadata({ reason: 'Bearer abc.def.ghi' })).toEqual({
      reason: '[REDACTED]',
    });
  });

  it('truncates long strings and tolerates non-object metadata', () => {
    expect(
      projectAuditMetadata({ reason: 'x'.repeat(500) }).reason,
    ).toHaveLength(200);
    expect(projectAuditMetadata(null)).toEqual({});
    expect(projectAuditMetadata(['a'])).toEqual({});
    expect(projectAuditMetadata('str')).toEqual({});
  });
});

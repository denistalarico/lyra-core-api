import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { IsNull } from 'typeorm';
import {
  AnalyticsReportSharesService,
  hashAnalyticsReportToken,
} from './analytics-report-shares.service';

const scope = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  agencyClientId: 'client-1',
  companyContextId: 'company-1',
};
const scopeWhere = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  agencyClientId: 'client-1',
  companyContextId: 'company-1',
};
const agency = { userId: 'agency-user', clientAreaUserId: null };
const clientUser = { userId: 'ca-user', clientAreaUserId: 'ca-user' };
const TOKEN = 'A'.repeat(43);

const report = (overrides: Record<string, unknown> = {}) => ({
  id: 'report-1',
  ...scope,
  title: 'Resultados de setembro',
  periodSince: '2026-09-01',
  periodUntil: '2026-09-30',
  createdAt: new Date('2026-10-01T12:00:00Z'),
  createdById: 'agency-user',
  storageKey: 'social-analytics-reports/r.pdf',
  htmlStorageKey: 'social-analytics-reports/r.html',
  fileName: 'resultados.pdf',
  ...overrides,
});

const share = (overrides: Record<string, unknown> = {}) => ({
  id: 'share-1',
  ...scope,
  product: 'social',
  reportId: 'report-1',
  tokenHash: hashAnalyticsReportToken(TOKEN),
  companyName: 'Padaria Central',
  createdById: 'agency-user',
  clientAreaUserId: null,
  createdAt: new Date('2026-10-02T12:00:00Z'),
  revokedAt: null,
  expiresAt: null,
  lastAccessedAt: null,
  accessCount: 0,
  ...overrides,
});

function fixture() {
  const shares = {
    create: jest.fn((value: Record<string, unknown>) => value),
    save: jest.fn((value: Record<string, unknown>) =>
      Promise.resolve({
        ...value,
        id: 'share-1',
        createdAt: new Date('2026-10-02T12:00:00Z'),
      }),
    ),
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn().mockResolvedValue(null),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
  };
  const socialReports = { findOne: jest.fn().mockResolvedValue(report()) };
  const leadflowReports = { findOne: jest.fn().mockResolvedValue(null) };
  const profiles = { find: jest.fn().mockResolvedValue([]) };
  const files = { getPrivateAsset: jest.fn() };
  const service = new AnalyticsReportSharesService(
    shares as never,
    socialReports as never,
    leadflowReports as never,
    profiles as never,
    files as never,
  );
  return {
    service,
    shares,
    socialReports,
    leadflowReports,
    profiles,
    files,
  };
}

describe('AnalyticsReportSharesService — create', () => {
  it('returns a 32-byte base64url token once and stores only its sha256', async () => {
    const { service, shares } = fixture();

    const result = await service.create(
      scope,
      'social',
      'report-1',
      agency,
      ' Padaria Central ',
    );

    expect(result.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(result.token, 'base64url')).toHaveLength(32);
    expect(result.share).toEqual({
      id: 'share-1',
      createdAt: '2026-10-02T12:00:00.000Z',
    });
    const [saved] = shares.save.mock.calls[0] as [Record<string, unknown>];
    expect(saved).toMatchObject({
      ...scope,
      product: 'social',
      reportId: 'report-1',
      tokenHash: hashAnalyticsReportToken(result.token),
      companyName: 'Padaria Central',
      createdById: 'agency-user',
      clientAreaUserId: null,
    });
    expect(saved.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(saved)).not.toContain(result.token);
  });

  it('two links never share a token', async () => {
    const { service } = fixture();

    const a = await service.create(scope, 'social', 'report-1', agency, null);
    const b = await service.create(scope, 'social', 'report-1', agency, null);

    expect(a.token).not.toBe(b.token);
  });

  it('looks the report up in the caller scope and the product table', async () => {
    const { service, socialReports, leadflowReports } = fixture();

    await expect(
      service.create(scope, 'leadflow', 'report-1', agency, null),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(leadflowReports.findOne).toHaveBeenCalledWith({
      where: { ...scopeWhere, id: 'report-1' },
    });
    expect(socialReports.findOne).not.toHaveBeenCalled();
  });

  it('agency scope matches null client/company columns', async () => {
    const { service, socialReports } = fixture();
    const agencyScope = {
      ...scope,
      agencyClientId: null,
      companyContextId: null,
    };

    await service.create(agencyScope, 'social', 'report-1', agency, null);

    expect(socialReports.findOne).toHaveBeenCalledWith({
      where: expect.objectContaining({
        agencyClientId: IsNull(),
        companyContextId: IsNull(),
      }) as unknown,
    });
  });

  it('a Client Area user shares only emissions they issued (D-AR-11)', async () => {
    const { service, socialReports, shares } = fixture();

    await expect(
      service.create(scope, 'social', 'report-1', clientUser, null),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(shares.save).not.toHaveBeenCalled();

    socialReports.findOne.mockResolvedValue(report({ createdById: 'ca-user' }));
    await service.create(scope, 'social', 'report-1', clientUser, null);
    expect(shares.save).toHaveBeenCalledWith(
      expect.objectContaining({ clientAreaUserId: 'ca-user' }),
    );
  });
});

describe('AnalyticsReportSharesService — list and revoke', () => {
  it('lists without tokens or hashes, newest first, with the issuer name', async () => {
    const { service, shares, profiles } = fixture();
    shares.find.mockResolvedValue([
      share(),
      share({
        id: 'share-2',
        createdById: 'ca-user',
        clientAreaUserId: 'ca-user',
        revokedAt: new Date('2026-10-03T00:00:00Z'),
      }),
    ]);
    profiles.find.mockResolvedValue([
      { userId: 'agency-user', displayName: 'Ana Silva', email: null },
    ]);

    const items = await service.list(scope, 'social', 'report-1', agency);

    expect(shares.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ...scopeWhere, product: 'social', reportId: 'report-1' },
        order: { createdAt: 'DESC' },
      }),
    );
    expect(items).toEqual([
      {
        id: 'share-1',
        createdAt: '2026-10-02T12:00:00.000Z',
        createdByName: 'Ana Silva',
        lastAccessedAt: null,
        accessCount: 0,
        revokedAt: null,
      },
      expect.objectContaining({
        id: 'share-2',
        createdByName: 'Área do Cliente',
        revokedAt: '2026-10-03T00:00:00.000Z',
      }),
    ]);
    expect(JSON.stringify(items)).not.toContain('tokenHash');
  });

  it('a Client Area user lists only their own links', async () => {
    const { service, shares } = fixture();

    await service.list(scope, 'social', 'report-1', clientUser);

    expect(shares.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          clientAreaUserId: 'ca-user',
        }) as unknown,
      }),
    );
  });

  it('listing a report outside the scope is a 404', async () => {
    const { service, socialReports, shares } = fixture();
    socialReports.findOne.mockResolvedValue(null);

    await expect(
      service.list(scope, 'social', 'report-1', agency),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(shares.find).not.toHaveBeenCalled();
  });

  it('revokes inside the scope; idempotent; Client Area only its own', async () => {
    const { service, shares } = fixture();
    shares.findOne.mockResolvedValueOnce(share());

    await service.revoke(scope, 'social', 'share-1', agency);
    expect(shares.findOne).toHaveBeenLastCalledWith({
      where: { ...scopeWhere, product: 'social', id: 'share-1' },
    });
    expect(shares.update).toHaveBeenCalledWith(
      { id: 'share-1', revokedAt: IsNull() },
      { revokedAt: expect.any(Date) as unknown },
    );

    shares.findOne.mockResolvedValueOnce(
      share({ revokedAt: new Date('2026-10-03T00:00:00Z') }),
    );
    await service.revoke(scope, 'social', 'share-1', agency);
    expect(shares.update).toHaveBeenCalledTimes(1);

    shares.findOne.mockResolvedValueOnce(null);
    await expect(
      service.revoke(scope, 'social', 'share-1', clientUser),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(shares.findOne).toHaveBeenLastCalledWith({
      where: expect.objectContaining({
        clientAreaUserId: 'ca-user',
      }) as unknown,
    });
  });

  it('revokes every live link of a deleted report', async () => {
    const { service, shares } = fixture();

    await service.revokeForReport('leadflow', report());

    expect(shares.update).toHaveBeenCalledWith(
      {
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        product: 'leadflow',
        reportId: 'report-1',
        revokedAt: IsNull(),
      },
      { revokedAt: expect.any(Date) as unknown },
    );
  });

  it('retention keeps reports with live, unexpired links only', async () => {
    const { service, shares } = fixture();
    shares.find.mockResolvedValue([
      { reportId: 'a', expiresAt: null },
      { reportId: 'a', expiresAt: null },
      { reportId: 'b', expiresAt: new Date(Date.now() + 60_000) },
      { reportId: 'c', expiresAt: new Date(Date.now() - 60_000) },
    ]);

    await expect(service.activeReportIds(scope, 'social')).resolves.toEqual([
      'a',
      'b',
    ]);
    expect(shares.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ...scopeWhere, product: 'social', revokedAt: IsNull() },
      }),
    );
  });
});

describe('AnalyticsReportSharesService — resolve', () => {
  it('resolves a live token by hash to its report in the share scope', async () => {
    const { service, shares, socialReports } = fixture();
    shares.findOne.mockResolvedValue(share());

    const resolved = await service.resolve(TOKEN);

    expect(shares.findOne).toHaveBeenCalledWith({
      where: {
        tokenHash: hashAnalyticsReportToken(TOKEN),
        revokedAt: IsNull(),
      },
    });
    expect(socialReports.findOne).toHaveBeenCalledWith({
      where: { ...scopeWhere, id: 'report-1' },
    });
    expect(resolved?.report.id).toBe('report-1');
    expect(service.publicView(resolved!)).toEqual({
      title: 'Resultados de setembro',
      companyName: 'Padaria Central',
      periodSince: '2026-09-01',
      periodUntil: '2026-09-30',
      issuedAt: '2026-10-01T12:00:00.000Z',
      hasHtml: true,
    });
  });

  it.each([
    ['not a string', 42],
    ['too short', 'abc'],
    ['bad alphabet', `${'A'.repeat(42)}=`],
  ])('refuses a malformed token (%s) without a query', async (_l, token) => {
    const { service, shares } = fixture();

    await expect(service.resolve(token)).resolves.toBeNull();
    expect(shares.findOne).not.toHaveBeenCalled();
  });

  it('an unknown or revoked token resolves to null', async () => {
    const { service } = fixture();

    await expect(service.resolve(TOKEN)).resolves.toBeNull();
  });

  it('an expired link resolves to null', async () => {
    const { service, shares, socialReports } = fixture();
    shares.findOne.mockResolvedValue(
      share({ expiresAt: new Date(Date.now() - 1000) }),
    );

    await expect(service.resolve(TOKEN)).resolves.toBeNull();
    expect(socialReports.findOne).not.toHaveBeenCalled();
  });

  it('a link whose report is gone or in another scope resolves to null', async () => {
    const { service, shares, socialReports } = fixture();
    shares.findOne.mockResolvedValue(share({ tenantId: 'tenant-2' }));
    socialReports.findOne.mockResolvedValue(null);

    await expect(service.resolve(TOKEN)).resolves.toBeNull();
    expect(socialReports.findOne).toHaveBeenCalledWith({
      where: expect.objectContaining({ tenantId: 'tenant-2' }) as unknown,
    });
  });

  it('a missing stored object reads as null, other errors propagate', async () => {
    const { service, files } = fixture();
    const resolved = { share: share(), report: report() } as never;
    files.getPrivateAsset.mockRejectedValueOnce(new NotFoundException());

    await expect(service.openHtml(resolved)).resolves.toBeNull();

    files.getPrivateAsset.mockRejectedValueOnce(new Error('s3 down'));
    await expect(service.openPdf(resolved)).rejects.toThrow('s3 down');

    const old = {
      share: share(),
      report: report({ htmlStorageKey: null }),
    } as never;
    await expect(service.openHtml(old)).resolves.toBeNull();
  });

  it('touch counts in SQL and never throws', async () => {
    const { service, shares } = fixture();
    shares.update.mockRejectedValueOnce(new Error('db down'));

    await expect(service.touch('share-1')).resolves.toBeUndefined();
    const [id, patch] = shares.update.mock.calls[0] as [
      string,
      { accessCount: () => string },
    ];
    expect(id).toBe('share-1');
    expect(patch.accessCount()).toBe('access_count + 1');
  });
});

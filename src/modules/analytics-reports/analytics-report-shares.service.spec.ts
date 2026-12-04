import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { In, IsNull, MoreThan, Not } from 'typeorm';
import { LeadFlowAnalyticsReportEntity } from '../leadflow-analytics/entities/leadflow-analytics-report.entity';
import { SocialAnalyticsReportEntity } from '../social-analytics-dashboards/entities/social-analytics-report.entity';
import { AnalyticsReportShareEntity } from './analytics-report-share.entity';
import {
  AnalyticsReportSharesService,
  hashAnalyticsReportToken,
  MAX_LIVE_SHARES_PER_REPORT,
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
const LOCK_KEY =
  'analytics-report-retention:social:tenant-1:workspace-1:client-1:company-1';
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
  dashboardId: 'dashboard-1',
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
  const repositories = new Map<unknown, unknown>();
  /** Rows the SQL reads answer with: dashboards the user owns, company names. */
  const sql = {
    ownedDashboards: [] as unknown[],
    companyNames: [] as unknown[],
  };
  const query = jest.fn<Promise<unknown[]>, [string, unknown[]?]>((text) =>
    Promise.resolve(
      text.includes('_analytics_dashboards')
        ? sql.ownedDashboards
        : text.includes('agency_clients')
          ? sql.companyNames
          : [],
    ),
  );
  const manager = {
    query,
    getRepository: jest.fn((entity: unknown) => repositories.get(entity)),
    transaction: jest.fn(
      (work: (m: unknown) => Promise<unknown>): Promise<unknown> =>
        work(manager),
    ),
  };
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
    findAndCount: jest.fn().mockResolvedValue([[], 0]),
    findOne: jest.fn().mockResolvedValue(null),
    count: jest.fn().mockResolvedValue(0),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    manager,
  };
  const reportRepo = (row: unknown) => ({
    findOne: jest.fn().mockResolvedValue(row),
    count: jest.fn().mockResolvedValue(0),
    find: jest.fn().mockResolvedValue([]),
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
  });
  const socialReports = reportRepo(report());
  const leadflowReports = reportRepo(null);
  repositories.set(AnalyticsReportShareEntity, shares);
  repositories.set(SocialAnalyticsReportEntity, socialReports);
  repositories.set(LeadFlowAnalyticsReportEntity, leadflowReports);
  const profiles = { find: jest.fn().mockResolvedValue([]) };
  const files = { getPrivateAsset: jest.fn() };
  const service = new AnalyticsReportSharesService(
    shares as never,
    profiles as never,
    files as never,
  );
  return {
    service,
    shares,
    socialReports,
    leadflowReports,
    manager,
    query,
    sql,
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

  it('makes the link inside the scope lock (serialized with retention)', async () => {
    const { service, manager, query, shares } = fixture();

    await service.create(scope, 'social', 'report-1', agency, 'X');

    expect(manager.transaction).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]).toEqual([
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      [LOCK_KEY],
    ]);
    expect(query.mock.invocationCallOrder[0]).toBeLessThan(
      shares.save.mock.invocationCallOrder[0],
    );
  });

  it('a Client Area user shares only their own emission of their own report (D-AR-11)', async () => {
    const { service, socialReports, shares, sql, query } = fixture();
    const refused = () =>
      expect(
        service.create(scope, 'social', 'report-1', clientUser, null),
      ).rejects.toBeInstanceOf(ForbiddenException);

    // The agency's emission.
    await refused();
    // Their own emission, but from the agency's report (Operator exporting it).
    socialReports.findOne.mockResolvedValue(report({ createdById: 'ca-user' }));
    await refused();
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('FROM social_analytics_dashboards'),
      [
        'dashboard-1',
        'tenant-1',
        'workspace-1',
        'client-1',
        'company-1',
        'ca-user',
      ],
    );
    // An emission with no report behind it.
    socialReports.findOne.mockResolvedValue(
      report({ createdById: 'ca-user', dashboardId: null }),
    );
    await refused();
    expect(shares.save).not.toHaveBeenCalled();

    socialReports.findOne.mockResolvedValue(report({ createdById: 'ca-user' }));
    sql.ownedDashboards = [{ '?column?': 1 }];
    await service.create(scope, 'social', 'report-1', clientUser, null);
    expect(shares.save).toHaveBeenCalledWith(
      expect.objectContaining({ clientAreaUserId: 'ca-user' }),
    );
  });

  it('LeadFlow checks ownership in its own dashboards table', async () => {
    const { service, leadflowReports, query } = fixture();
    leadflowReports.findOne.mockResolvedValue(
      report({ createdById: 'ca-user' }),
    );

    await expect(
      service.create(scope, 'leadflow', 'report-1', clientUser, null),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('FROM leadflow_analytics_dashboards'),
      expect.any(Array),
    );
  });

  it('refuses an emission with no stored file (409), before any link exists', async () => {
    const { service, socialReports, shares } = fixture();
    socialReports.findOne.mockResolvedValue(report({ storageKey: null }));

    await expect(
      service.create(scope, 'social', 'report-1', agency, null),
    ).rejects.toMatchObject({
      constructor: ConflictException,
      response: { code: 'analytics_report_share_unavailable' },
    });
    expect(shares.save).not.toHaveBeenCalled();
  });

  it(`refuses a ${MAX_LIVE_SHARES_PER_REPORT + 1}th live link of one emission (409)`, async () => {
    const { service, shares } = fixture();
    shares.count.mockResolvedValue(MAX_LIVE_SHARES_PER_REPORT);

    await expect(
      service.create(scope, 'social', 'report-1', agency, null),
    ).rejects.toMatchObject({
      response: { code: 'analytics_report_share_limit' },
    });
    expect(shares.count).toHaveBeenCalledWith({
      where: [
        {
          ...scopeWhere,
          product: 'social',
          reportId: 'report-1',
          revokedAt: IsNull(),
          expiresAt: IsNull(),
        },
        expect.objectContaining({
          revokedAt: IsNull(),
          expiresAt: expect.any(MoreThan(new Date()).constructor) as unknown,
        }),
      ],
    });
    expect(shares.save).not.toHaveBeenCalled();
  });

  it('reads the company name when the context carries only ids (Client Area)', async () => {
    const { service, shares, sql, query } = fixture();
    sql.companyNames = [{ name: 'Padaria Central' }];

    await service.create(scope, 'social', 'report-1', agency, null);

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('FROM agency_clients'),
      ['tenant-1', 'workspace-1', 'client-1', 'company-1'],
    );
    expect(shares.save).toHaveBeenCalledWith(
      expect.objectContaining({ companyName: 'Padaria Central' }),
    );

    // The agency's own scope has no company to name.
    query.mockClear();
    await service.create(
      { ...scope, agencyClientId: null, companyContextId: null },
      'social',
      'report-1',
      agency,
      null,
    );
    expect(query).not.toHaveBeenCalledWith(
      expect.stringContaining('FROM agency_clients'),
      expect.anything(),
    );
  });
});

describe('AnalyticsReportSharesService — assertMayShareFrom (POST share)', () => {
  it('is a no-op for the agency', async () => {
    const { service, query } = fixture();

    await expect(
      service.assertMayShareFrom(scope, 'social', null, agency),
    ).resolves.toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  it('on the Client Area, only from a report of their own', async () => {
    const { service, sql } = fixture();

    await expect(
      service.assertMayShareFrom(scope, 'social', null, clientUser),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.assertMayShareFrom(scope, 'social', 'dashboard-1', clientUser),
    ).rejects.toBeInstanceOf(ForbiddenException);

    sql.ownedDashboards = [{ '?column?': 1 }];
    await expect(
      service.assertMayShareFrom(scope, 'social', 'dashboard-1', clientUser),
    ).resolves.toBeUndefined();
  });
});

describe('AnalyticsReportSharesService — list and revoke', () => {
  it('lists without tokens or hashes, newest first, with the issuer name', async () => {
    const { service, shares, profiles } = fixture();
    shares.findAndCount.mockResolvedValue([
      [
        share(),
        share({
          id: 'share-2',
          createdById: 'ca-user',
          clientAreaUserId: 'ca-user',
          revokedAt: new Date('2026-10-03T00:00:00Z'),
        }),
      ],
      2,
    ]);
    profiles.find.mockResolvedValue([
      { userId: 'agency-user', displayName: 'Ana Silva', email: null },
    ]);

    const { items, total } = await service.list(
      scope,
      'social',
      'report-1',
      agency,
    );

    expect(shares.findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ...scopeWhere, product: 'social', reportId: 'report-1' },
        // Live links first: all of them fit (MAX_LIVE_SHARES_PER_REPORT).
        order: {
          revokedAt: { direction: 'DESC', nulls: 'FIRST' },
          createdAt: 'DESC',
        },
      }),
    );
    expect(total).toBe(2);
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

    expect(shares.findAndCount).toHaveBeenCalledWith(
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
    expect(shares.findAndCount).not.toHaveBeenCalled();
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
});

describe('AnalyticsReportSharesService — deleteReport and pruneReports (D-AR-10)', () => {
  it('deletes an emission with its live links, under the scope lock', async () => {
    const { service, shares, leadflowReports, query } = fixture();
    leadflowReports.findOne.mockResolvedValue(report());

    await expect(
      service.deleteReport(scope, 'leadflow', 'report-1'),
    ).resolves.toMatchObject({ id: 'report-1' });

    expect(query.mock.calls[0][1]).toEqual([
      LOCK_KEY.replace(':social:', ':leadflow:'),
    ]);
    expect(leadflowReports.findOne).toHaveBeenCalledWith({
      where: { ...scopeWhere, id: 'report-1' },
    });
    expect(shares.update).toHaveBeenCalledWith(
      {
        ...scopeWhere,
        product: 'leadflow',
        reportId: 'report-1',
        revokedAt: IsNull(),
      },
      { revokedAt: expect.any(Date) as unknown },
    );
    expect(leadflowReports.delete).toHaveBeenCalledWith({ id: 'report-1' });
  });

  it('a report outside the scope is left alone', async () => {
    const { service, shares, leadflowReports } = fixture();

    await expect(
      service.deleteReport(scope, 'leadflow', 'report-1'),
    ).resolves.toBeNull();
    expect(shares.update).not.toHaveBeenCalled();
    expect(leadflowReports.delete).not.toHaveBeenCalled();
  });

  it('below the limit nothing is read or deleted', async () => {
    const { service, socialReports, shares } = fixture();
    socialReports.count.mockResolvedValue(200);

    await expect(
      service.pruneReports(scope, 'social', 'new', 200),
    ).resolves.toEqual([]);
    expect(shares.find).not.toHaveBeenCalled();
    expect(socialReports.delete).not.toHaveBeenCalled();
  });

  it('deletes the oldest excess, never the new emission nor a live-linked one', async () => {
    const { service, socialReports, shares, query } = fixture();
    socialReports.count.mockResolvedValue(202);
    shares.find.mockResolvedValue([{ reportId: 'a' }, { reportId: 'a' }]);
    const victims = [report({ id: 'old-1' }), report({ id: 'old-2' })];
    socialReports.find.mockResolvedValue(victims);

    await expect(
      service.pruneReports(scope, 'social', 'new', 200),
    ).resolves.toEqual(victims);

    expect(query.mock.calls[0][1]).toEqual([LOCK_KEY]);
    expect(shares.find).toHaveBeenCalledWith({
      where: [
        expect.objectContaining({
          ...scopeWhere,
          product: 'social',
          revokedAt: IsNull(),
          expiresAt: IsNull(),
        }),
        expect.objectContaining({ product: 'social', revokedAt: IsNull() }),
      ],
      select: { reportId: true },
    });
    expect(socialReports.find).toHaveBeenCalledWith({
      where: { ...scopeWhere, id: Not(In(['new', 'a'])) },
      order: { createdAt: 'ASC' },
      take: 2,
    });
    expect(socialReports.delete).toHaveBeenCalledWith({
      id: In(['old-1', 'old-2']),
    });
  });

  it('with every older emission protected, the new one survives and nothing goes', async () => {
    const { service, socialReports, shares } = fixture();
    socialReports.count.mockResolvedValue(201);
    shares.find.mockResolvedValue(
      Array.from({ length: 200 }, (_v, i) => ({ reportId: `shared-${i}` })),
    );
    socialReports.find.mockResolvedValue([]);

    await expect(
      service.pruneReports(scope, 'social', 'new', 200),
    ).resolves.toEqual([]);
    const [{ where }] = socialReports.find.mock.calls[0] as [
      { where: { id: unknown } },
    ];
    expect(where.id).toEqual(
      Not(
        In(['new', ...Array.from({ length: 200 }, (_v, i) => `shared-${i}`)]),
      ),
    );
    expect(socialReports.delete).not.toHaveBeenCalled();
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

  it('a link to an emission with no stored PDF resolves to null', async () => {
    const { service, shares, socialReports } = fixture();
    shares.findOne.mockResolvedValue(share());
    socialReports.findOne.mockResolvedValue(report({ storageKey: null }));

    await expect(service.resolve(TOKEN)).resolves.toBeNull();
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

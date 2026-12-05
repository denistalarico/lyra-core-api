import { BadRequestException } from '@nestjs/common';
import { Readable } from 'stream';
import { In, Not } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { REPORT_SNAPSHOT_VERSION } from '../../analytics-reports/report-snapshot.contract';
import { LeadFlowAnalyticsSnapshotReportService } from './leadflow-analytics-snapshot-report.service';

const TENANT = '10000000-0000-4000-8000-000000000001';
const WORKSPACE = '20000000-0000-4000-8000-000000000001';
const CLIENT = '30000000-0000-4000-8000-000000000001';
const COMPANY = '31000000-0000-4000-8000-000000000001';
const USER = '50000000-0000-4000-8000-000000000001';

const companyCtx: RequestContext = {
  tenantId: TENANT,
  workspaceId: WORKSPACE,
  userId: USER,
  role: 'operator',
  managedContext: {
    productKey: 'leadflow',
    operatingMode: 'client',
    clientId: CLIENT,
    companyContextId: COMPANY,
    managedTenantId: null,
    companyName: 'Padaria Central',
  },
} as RequestContext;

const companyScope = {
  tenantId: TENANT,
  workspaceId: WORKSPACE,
  agencyClientId: CLIENT,
  companyContextId: COMPANY,
};

const snapshot = {
  version: REPORT_SNAPSHOT_VERSION,
  width: 1200,
  html: '<section data-report-channel="overview">Cards</section><section data-report-channel="commercial">Mais</section>',
  css: '.social-analytics-card { border-radius: 12px; }',
  rootAttributes: {},
};

function request(overrides: Record<string, unknown> = {}) {
  return {
    title: '  Resultados de setembro  ',
    dashboardId: '60000000-0000-4000-8000-000000000001',
    channels: ['overview', 'commercial'],
    since: '2026-09-01',
    until: '2026-09-30',
    pageMode: 'paginated',
    orientation: 'landscape',
    issuedTimezone: 'America/Sao_Paulo',
    snapshot,
    persist: true,
    ...overrides,
  } as never;
}

function fixture() {
  const dashboards = { find: jest.fn().mockResolvedValue([]) };
  const reports = {
    create: jest.fn((value: unknown) => value),
    save: jest.fn((value: Record<string, unknown>) =>
      Promise.resolve({
        ...value,
        createdAt: new Date('2026-10-01T12:00:00Z'),
      }),
    ),
    count: jest.fn().mockResolvedValue(1),
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn(),
    remove: jest.fn().mockResolvedValue(undefined),
    manager: { getRepository: jest.fn().mockReturnValue(dashboards) },
  };
  const profiles = {
    findOne: jest
      .fn()
      .mockResolvedValue({ displayName: 'Ana Silva', email: 'ana@lyra.dev' }),
  };
  const letterheads = {
    resolve: jest.fn().mockResolvedValue({
      logoUrl: 'https://api.lyra.dev/logo.png',
      letterhead: {
        layoutType: 'essence',
        layoutCss: '',
        headerHtml: '<header class="doc-header">Agência</header>',
        footerHtml: '<footer class="doc-footer">Rodapé</footer>',
        footerText: 'Agência',
        fontFamily: 'Inter',
        headingFontFamily: 'Sora',
        clientName: 'Padaria Central',
        clientLogoUrl: null,
      },
    }),
  };
  const pdfRenderer = {
    renderHtmlToPdf: jest.fn().mockResolvedValue(Buffer.from('%PDF-1.7')),
  };
  const files = {
    uploadPrivateBuffer: jest.fn().mockResolvedValue({ path: 'stored.pdf' }),
    getPrivateAsset: jest.fn(),
    deleteObject: jest.fn().mockResolvedValue(undefined),
  };
  const shares = {
    pruneReports: jest.fn().mockResolvedValue([]),
    deleteReport: jest.fn().mockResolvedValue(null),
  };
  const service = new LeadFlowAnalyticsSnapshotReportService(
    reports as never,
    profiles as never,
    letterheads as never,
    pdfRenderer as never,
    files as never,
    shares as never,
  );

  return {
    service,
    reports,
    dashboards,
    profiles,
    letterheads,
    pdfRenderer,
    files,
    shares,
  };
}

describe('LeadFlowAnalyticsSnapshotReportService — validation', () => {
  it('refuses a blank title before rendering', async () => {
    const { service, pdfRenderer } = fixture();

    await expect(
      service.renderPdf(companyCtx, request({ title: '   ' })),
    ).rejects.toThrow(
      new BadRequestException('Informe um título para o relatório.'),
    );
    expect(pdfRenderer.renderHtmlToPdf).not.toHaveBeenCalled();
  });

  it('refuses an inverted period', async () => {
    const { service, pdfRenderer } = fixture();

    await expect(
      service.renderPdf(
        companyCtx,
        request({ since: '2026-09-30', until: '2026-09-01' }),
      ),
    ).rejects.toThrow('O início do período não pode ser posterior ao fim.');
    expect(pdfRenderer.renderHtmlToPdf).not.toHaveBeenCalled();
  });

  it.each([
    ['not an object', 'x'],
    ['wrong version', { ...snapshot, version: 1 }],
    ['empty html', { ...snapshot, html: '   ' }],
    ['script tag', { ...snapshot, html: '<script>alert(1)</script>' }],
  ])('turns an invalid snapshot (%s) into a 400', async (_label, value) => {
    const { service, pdfRenderer } = fixture();

    await expect(
      service.renderPdf(companyCtx, request({ snapshot: value })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(pdfRenderer.renderHtmlToPdf).not.toHaveBeenCalled();
  });
});

describe('LeadFlowAnalyticsSnapshotReportService — rendering and archive', () => {
  it('a preview renders the same document and stores nothing', async () => {
    const { service, reports, files, pdfRenderer, letterheads } = fixture();

    const result = await service.renderPdf(
      companyCtx,
      request({ persist: false }),
    );

    expect(result.filename).toBe(
      'resultados-de-setembro-2026-09-01-2026-09-30.pdf',
    );
    expect(letterheads.resolve).toHaveBeenCalledWith(companyCtx, companyScope);
    const [html, options] = pdfRenderer.renderHtmlToPdf.mock.calls[0] as [
      string,
      { untrusted: { allowRequest: (url: string) => boolean } },
    ];
    expect(html).toContain('data-report-channel="commercial"');
    expect(html).toContain('<title>Resultados de setembro</title>');
    expect(
      options.untrusted.allowRequest('https://api.lyra.dev/logo.png'),
    ).toBe(true);
    expect(options.untrusted.allowRequest('http://169.254.169.254/')).toBe(
      false,
    );
    expect(files.uploadPrivateBuffer).not.toHaveBeenCalled();
    expect(reports.save).not.toHaveBeenCalled();
  });

  it('an export uploads the PDF under the LeadFlow prefix, then records it in the company scope', async () => {
    const { service, reports, files } = fixture();

    await service.renderPdf(companyCtx, request());

    const [upload] = files.uploadPrivateBuffer.mock.calls[0] as [
      { path: string; contentType: string },
    ];
    expect(upload.contentType).toBe('application/pdf');
    expect(upload.path).toMatch(
      new RegExp(
        `^leadflow-analytics-reports/${TENANT}/${WORKSPACE}/${CLIENT}/${COMPANY}/[\\w-]+\\.pdf$`,
      ),
    );
    expect(reports.save).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        workspaceId: WORKSPACE,
        agencyClientId: CLIENT,
        companyContextId: COMPANY,
        title: 'Resultados de setembro',
        channels: ['overview', 'commercial'],
        createdById: USER,
        issuedByName: 'Ana Silva',
        issuedTimezone: 'America/Sao_Paulo',
        fileName: 'resultados-de-setembro-2026-09-01-2026-09-30.pdf',
      }),
    );
  });

  it('agency root keys the file under agency/root', async () => {
    const { service, files } = fixture();
    const agencyCtx = {
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      userId: USER,
      role: 'operator',
    } as RequestContext;

    await service.renderPdf(agencyCtx, request());

    const [upload] = files.uploadPrivateBuffer.mock.calls[0] as [
      { path: string },
    ];
    expect(upload.path).toMatch(
      new RegExp(
        `^leadflow-analytics-reports/${TENANT}/${WORKSPACE}/agency/root/`,
      ),
    );
  });

  it('AR-2: stores, next to the PDF, the exact HTML it was printed from', async () => {
    const { service, reports, files, pdfRenderer } = fixture();

    const result = await service.renderPdf(companyCtx, request());

    const [printed] = pdfRenderer.renderHtmlToPdf.mock.calls[0] as [string];
    const [pdf, html] = (
      files.uploadPrivateBuffer.mock.calls as Array<
        [{ path: string; body: Buffer; contentType: string }]
      >
    ).map(([upload]) => upload);
    expect(html.contentType).toBe('text/html; charset=utf-8');
    expect(html.body.equals(Buffer.from(printed, 'utf8'))).toBe(true);
    expect(html.path).toBe(pdf.path.replace(/\.pdf$/, '.html'));
    expect(reports.save).toHaveBeenCalledWith(
      expect.objectContaining({
        storageKey: pdf.path,
        htmlStorageKey: html.path,
      }),
    );
    expect(result.report).toEqual(
      expect.objectContaining({
        title: 'Resultados de setembro',
        createdAt: '2026-10-01T12:00:00.000Z',
        fileAvailable: true,
      }),
    );
  });

  it('a preview returns no archived report', async () => {
    const { service } = fixture();

    await expect(
      service.renderPdf(companyCtx, request({ persist: false })),
    ).resolves.toEqual(expect.objectContaining({ report: null }));
  });

  it('removes both stored objects when the row cannot be saved', async () => {
    const { service, reports, files } = fixture();
    reports.save.mockRejectedValueOnce(new Error('db down'));

    await expect(service.renderPdf(companyCtx, request())).rejects.toThrow(
      'db down',
    );
    for (const [upload] of files.uploadPrivateBuffer.mock.calls as Array<
      [{ path: string }]
    >)
      expect(files.deleteObject).toHaveBeenCalledWith({
        bucket: 'private',
        path: upload.path,
      });
    expect(files.deleteObject).toHaveBeenCalledTimes(2);
  });

  it('AR-2: prunes under the shares lock, sparing the new emission, then deletes the objects', async () => {
    const { service, reports, files, shares } = fixture();
    shares.pruneReports.mockResolvedValue([
      {
        id: 'old-1',
        storageKey: 'leadflow-analytics-reports/old-1.pdf',
        htmlStorageKey: 'leadflow-analytics-reports/old-1.html',
      },
      { id: 'old-2', storageKey: null, htmlStorageKey: null },
    ]);

    await service.renderPdf(companyCtx, request());

    const [saved] = reports.save.mock.calls[0] as [{ id: string }];
    expect(shares.pruneReports).toHaveBeenCalledWith(
      companyScope,
      'leadflow',
      saved.id,
      200,
    );
    expect(files.deleteObject).toHaveBeenCalledWith({
      bucket: 'private',
      path: 'leadflow-analytics-reports/old-1.pdf',
    });
    expect(files.deleteObject).toHaveBeenCalledWith({
      bucket: 'private',
      path: 'leadflow-analytics-reports/old-1.html',
    });
    expect(files.deleteObject).toHaveBeenCalledTimes(2);
  });

  it('AR-2: a failed object deletion after pruning never fails the emission', async () => {
    const { service, files, shares } = fixture();
    shares.pruneReports.mockResolvedValue([
      {
        id: 'old-1',
        storageKey: 'leadflow-analytics-reports/old-1.pdf',
        htmlStorageKey: 'leadflow-analytics-reports/old-1.html',
      },
    ]);
    files.deleteObject.mockRejectedValueOnce(new Error('s3 down'));

    await expect(
      service.renderPdf(companyCtx, request()),
    ).resolves.toMatchObject({ report: expect.anything() as unknown });
    expect(files.deleteObject).toHaveBeenCalledTimes(2);
  });
});

describe('LeadFlowAnalyticsSnapshotReportService — scope', () => {
  it('lists up to the retention limit in the agency scope, newest first', async () => {
    const { service, reports } = fixture();
    reports.find.mockResolvedValue([
      {
        id: 'r1',
        title: 'T',
        dashboardId: null,
        channels: ['service'],
        periodSince: '2026-09-01',
        periodUntil: '2026-09-30',
        pageMode: 'continuous',
        createdAt: new Date('2026-10-01T12:00:00Z'),
        issuedByName: 'Ana',
        issuedTimezone: 'UTC',
        storageKey: null,
      },
    ]);

    await expect(service.list(companyScope)).resolves.toEqual([
      expect.objectContaining({
        id: 'r1',
        createdAt: '2026-10-01T12:00:00.000Z',
        fileAvailable: false,
      }),
    ]);
    expect((reports.find.mock.calls[0] as unknown[])[0]).toMatchObject({
      where: {
        tenantId: TENANT,
        agencyClientId: CLIENT,
        companyContextId: COMPANY,
      },
      order: { createdAt: 'DESC' },
      take: 200,
    });
    expect(reports.manager.getRepository).not.toHaveBeenCalled();
  });

  it('excludes another Client Area user’s private source, preserving the issuer and shared reports', async () => {
    const { service, reports, dashboards } = fixture();
    const rows = [
      { id: 'hidden', dashboardId: 'private-other', createdById: 'other' },
      { id: 'issued-here', dashboardId: 'private-other', createdById: USER },
      { id: 'own', dashboardId: 'private-mine', createdById: 'other' },
      { id: 'shared', dashboardId: 'agency', createdById: 'agency' },
      { id: 'legacy', dashboardId: null, createdById: 'agency' },
    ];
    reports.find.mockResolvedValue(
      rows.map((row) => ({
        ...row,
        createdAt: new Date('2026-10-01T12:00:00Z'),
      })),
    );
    dashboards.find.mockResolvedValue([{ id: 'private-other' }]);

    const visible = await service.list(companyScope, {
      clientAreaUserId: USER,
    });

    expect(visible.map(({ id }) => id)).toEqual([
      'issued-here',
      'own',
      'shared',
      'legacy',
    ]);
    expect(dashboards.find).toHaveBeenCalledWith({
      where: {
        ...companyScope,
        id: In(['private-other', 'private-mine', 'agency']),
        clientAreaOwnerUserId: Not(USER),
      },
      select: { id: true },
    });
  });

  it('does not open private storage for a different Client Area user', async () => {
    const { service, reports, dashboards, files } = fixture();
    reports.findOne.mockResolvedValue({
      dashboardId: 'private-source',
      createdById: 'issuer',
      storageKey: 'private.pdf',
      fileName: 'relatorio.pdf',
    });
    dashboards.find.mockResolvedValue([{ id: 'private-source' }]);

    await expect(
      service.getFile(companyScope, 'r1', { clientAreaUserId: USER }),
    ).rejects.toThrow('O arquivo deste relatório não está disponível.');
    expect(files.getPrivateAsset).not.toHaveBeenCalled();

    files.getPrivateAsset.mockResolvedValue({
      body: Readable.from('%PDF'),
      contentType: 'application/pdf',
    });
    await expect(
      service.getFile(companyScope, 'r1', { clientAreaUserId: 'issuer' }),
    ).resolves.toMatchObject({ filename: 'relatorio.pdf' });
  });

  it('serves a file only from the resolved scope', async () => {
    const { service, reports, files } = fixture();
    const stream = Readable.from(Buffer.from('%PDF-1.7'));
    reports.findOne.mockResolvedValue({
      id: 'r1',
      title: 'Resultados',
      periodSince: '2026-09-01',
      periodUntil: '2026-09-30',
      storageKey: 'leadflow-analytics-reports/r1.pdf',
      fileName: null,
    });
    files.getPrivateAsset.mockResolvedValue({
      body: stream,
      contentType: 'application/pdf',
    });

    await expect(service.getFile(companyScope, 'r1')).resolves.toEqual({
      body: stream,
      contentType: 'application/pdf',
      filename: 'resultados-2026-09-01-2026-09-30.pdf',
    });
    expect((reports.findOne.mock.calls[0] as unknown[])[0]).toMatchObject({
      where: { id: 'r1', agencyClientId: CLIENT, companyContextId: COMPANY },
    });
  });

  it('answers 404 for a report of another scope', async () => {
    const { service, reports } = fixture();
    reports.findOne.mockResolvedValue(null);

    await expect(service.getFile(companyScope, 'r1')).rejects.toThrow(
      'O arquivo deste relatório não está disponível.',
    );
  });

  it('removes the row with its links (shares lock) before both objects; unknown ids do nothing', async () => {
    const { service, files, shares } = fixture();
    const row = {
      id: 'r1',
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      storageKey: 'leadflow-analytics-reports/r1.pdf',
      htmlStorageKey: 'leadflow-analytics-reports/r1.html',
    };
    shares.deleteReport.mockResolvedValueOnce(row);

    await service.remove(companyScope, 'r1');
    expect(shares.deleteReport).toHaveBeenCalledWith(
      companyScope,
      'leadflow',
      'r1',
    );
    expect(shares.deleteReport.mock.invocationCallOrder[0]).toBeLessThan(
      files.deleteObject.mock.invocationCallOrder[0],
    );
    expect(files.deleteObject).toHaveBeenCalledWith({
      bucket: 'private',
      path: 'leadflow-analytics-reports/r1.pdf',
    });
    expect(files.deleteObject).toHaveBeenCalledWith({
      bucket: 'private',
      path: 'leadflow-analytics-reports/r1.html',
    });

    await service.remove(companyScope, 'other');
    expect(files.deleteObject).toHaveBeenCalledTimes(2);
  });

  it('a failed PDF deletion still deletes the HTML and never fails the removal', async () => {
    const { service, files, shares } = fixture();
    shares.deleteReport.mockResolvedValueOnce({
      id: 'r1',
      storageKey: 'leadflow-analytics-reports/r1.pdf',
      htmlStorageKey: 'leadflow-analytics-reports/r1.html',
    });
    files.deleteObject.mockRejectedValueOnce(new Error('s3 down'));

    await expect(service.remove(companyScope, 'r1')).resolves.toBeUndefined();
    expect(files.deleteObject).toHaveBeenLastCalledWith({
      bucket: 'private',
      path: 'leadflow-analytics-reports/r1.html',
    });
  });
});

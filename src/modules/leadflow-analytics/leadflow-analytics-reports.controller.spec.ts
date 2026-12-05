import 'reflect-metadata';
import {
  ForbiddenException,
  ServiceUnavailableException,
  ValidationPipe,
} from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { CLIENT_AREA_EXPOSED_METADATA } from '../../common/client-area-bridge/client-area-bridge.registry';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PdfEngineUnavailableError } from '../document-layouts/document-pdf-renderer.service';
import {
  ANY_PERMISSION_KEYS_METADATA,
  PERMISSION_KEY_METADATA,
  PermissionsGuard,
  PRODUCT_ENTITLEMENT_METADATA,
} from '../permissions';
import { CreateLeadFlowAnalyticsReportDto } from './dto/leadflow-analytics-report.dto';
import { LeadFlowAnalyticsReportsController } from './leadflow-analytics-reports.controller';

const TENANT = '10000000-0000-4000-8000-000000000001';
const WORKSPACE = '20000000-0000-4000-8000-000000000001';
const CLIENT = '30000000-0000-4000-8000-000000000001';
const COMPANY = '31000000-0000-4000-8000-000000000001';
const REPORT = '70000000-0000-4000-8000-000000000001';

const READ_KEYS = [
  'leadflow.analytics.reports.view.operational',
  'leadflow.analytics.reports.view.full',
];

type Handler =
  | 'list'
  | 'preview'
  | 'renderPdf'
  | 'file'
  | 'remove'
  | 'emitAndShare'
  | 'createShare'
  | 'listShares'
  | 'revokeShare';

function handler(name: Handler): object {
  return Object.getOwnPropertyDescriptor(
    LeadFlowAnalyticsReportsController.prototype,
    name,
  )?.value as object;
}

function build() {
  const service = {
    list: jest.fn().mockResolvedValue([]),
    renderPdf: jest
      .fn()
      .mockResolvedValue({ buffer: Buffer.from('%PDF'), filename: 'r.pdf' }),
    getFile: jest.fn(),
    remove: jest.fn().mockResolvedValue(undefined),
  };
  const shares = {
    create: jest.fn().mockResolvedValue({
      share: { id: 'share-1', createdAt: '2026-10-01T12:00:00.000Z' },
      token: 'token',
    }),
    list: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    revoke: jest.fn().mockResolvedValue(undefined),
    assertMayShareFrom: jest.fn().mockResolvedValue(undefined),
  };
  const response = { set: jest.fn(), send: jest.fn() };
  return {
    controller: new LeadFlowAnalyticsReportsController(
      service as never,
      shares as never,
    ),
    service,
    shares,
    response,
  };
}

const companyCtx = {
  tenantId: TENANT,
  workspaceId: WORKSPACE,
  userId: 'u',
  role: 'operator',
  managedContext: {
    productKey: 'leadflow',
    operatingMode: 'client',
    clientId: CLIENT,
    companyContextId: COMPANY,
    managedTenantId: null,
  },
} as RequestContext;

const dto = {
  title: 'Relatório',
  channels: ['overview'],
  since: '2026-09-01T03:00:00.000Z',
  until: '2026-09-30',
  pageMode: 'continuous',
  snapshot: { version: 2 },
} as CreateLeadFlowAnalyticsReportDto;

describe('LeadFlowAnalyticsReportsController — route metadata', () => {
  it('replaces the legacy path under leadflow/analytics/reports', () => {
    expect(
      Reflect.getMetadata(PATH_METADATA, LeadFlowAnalyticsReportsController),
    ).toBe('leadflow/analytics/reports');
    expect(Reflect.getMetadata(PATH_METADATA, handler('renderPdf'))).toBe(
      'pdf',
    );
  });

  it('runs behind JwtAuthGuard + PermissionsGuard and the LeadFlow entitlement', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, LeadFlowAnalyticsReportsController),
    ).toEqual([JwtAuthGuard, PermissionsGuard]);
    expect(
      Reflect.getMetadata(
        PRODUCT_ENTITLEMENT_METADATA,
        LeadFlowAnalyticsReportsController,
      ),
    ).toBe('leadflow');
  });

  it.each(['list', 'preview', 'renderPdf', 'file'] as const)(
    '%s accepts either LeadFlow read key',
    (name) => {
      expect(
        Reflect.getMetadata(ANY_PERMISSION_KEYS_METADATA, handler(name)),
      ).toEqual(READ_KEYS);
      expect(
        Reflect.getMetadata(PERMISSION_KEY_METADATA, handler(name)),
      ).toBeUndefined();
    },
  );

  it('remove requires the full key only', () => {
    expect(
      Reflect.getMetadata(PERMISSION_KEY_METADATA, handler('remove')),
    ).toBe('leadflow.analytics.reports.view.full');
    expect(
      Reflect.getMetadata(ANY_PERMISSION_KEYS_METADATA, handler('remove')),
    ).toBeUndefined();
  });

  it.each(['list', 'preview', 'renderPdf', 'file'] as const)(
    '%s is exposed to the Client Area Analytics module (CA-AN1)',
    (name) => {
      expect(
        Reflect.getMetadata(CLIENT_AREA_EXPOSED_METADATA, handler(name)),
      ).toEqual(['analytics']);
    },
  );

  it.each(['emitAndShare', 'createShare', 'revokeShare'] as const)(
    'AR-2: %s takes the full key (D-AR-11) and is exposed to the Client Area',
    (name) => {
      expect(Reflect.getMetadata(PERMISSION_KEY_METADATA, handler(name))).toBe(
        'leadflow.analytics.reports.view.full',
      );
      expect(
        Reflect.getMetadata(CLIENT_AREA_EXPOSED_METADATA, handler(name)),
      ).toEqual(['analytics']);
    },
  );

  it('AR-2: listing links is a read', () => {
    expect(
      Reflect.getMetadata(ANY_PERMISSION_KEYS_METADATA, handler('listShares')),
    ).toEqual(READ_KEYS);
    expect(
      Reflect.getMetadata(CLIENT_AREA_EXPOSED_METADATA, handler('listShares')),
    ).toEqual(['analytics']);
  });

  it('AR-2: share routes keep their paths', () => {
    expect(Reflect.getMetadata(PATH_METADATA, handler('emitAndShare'))).toBe(
      'share',
    );
    expect(Reflect.getMetadata(PATH_METADATA, handler('createShare'))).toBe(
      ':id/shares',
    );
    expect(Reflect.getMetadata(PATH_METADATA, handler('listShares'))).toBe(
      ':id/shares',
    );
    expect(Reflect.getMetadata(PATH_METADATA, handler('revokeShare'))).toBe(
      'shares/:shareId',
    );
  });

  it('remove stays agency-only (CA-AN1, Q-AN-9)', () => {
    expect(
      Reflect.getMetadata(CLIENT_AREA_EXPOSED_METADATA, handler('remove')),
    ).toBeUndefined();
  });
});

describe('LeadFlowAnalyticsReportsController — scope and requests', () => {
  it('lists the company-aware scope for the authenticated Client Area user', async () => {
    const { controller, service } = build();
    const request = { clientAreaContext: { userId: 'client-user' } } as never;

    await expect(controller.list(companyCtx, request)).resolves.toEqual({
      items: [],
      total: 0,
    });
    expect(service.list).toHaveBeenCalledWith(
      {
        tenantId: TENANT,
        workspaceId: WORKSPACE,
        agencyClientId: CLIENT,
        companyContextId: COMPANY,
      },
      { clientAreaUserId: 'client-user' },
    );
  });

  it('passes the same authenticated Client Area user when opening a file', async () => {
    const { controller, service, response } = build();
    const request = { clientAreaContext: { userId: 'client-user' } } as never;
    const pipe = jest.fn();
    service.getFile.mockResolvedValue({ body: { pipe }, filename: 'r.pdf' });

    await controller.file(
      companyCtx,
      REPORT,
      'inline',
      request,
      response as never,
    );

    expect(service.getFile).toHaveBeenCalledWith(
      expect.objectContaining({ companyContextId: COMPANY }),
      REPORT,
      { clientAreaUserId: 'client-user' },
    );
    expect(pipe).toHaveBeenCalledWith(response);
  });

  it('removes inside the company-aware scope', async () => {
    const { controller, service } = build();

    await controller.remove(companyCtx, REPORT);

    expect(service.remove).toHaveBeenCalledWith(
      expect.objectContaining({
        agencyClientId: CLIENT,
        companyContextId: COMPANY,
      }),
      REPORT,
    );
  });

  it('preview never persists; pdf does; dates are cut to the calendar day', async () => {
    const { controller, service, response } = build();

    await controller.preview(companyCtx, dto, response as never);
    await controller.renderPdf(companyCtx, dto, response as never);

    expect(service.renderPdf).toHaveBeenNthCalledWith(
      1,
      companyCtx,
      expect.objectContaining({
        persist: false,
        since: '2026-09-01',
        until: '2026-09-30',
        orientation: 'landscape',
        dashboardId: null,
      }),
    );
    expect(service.renderPdf).toHaveBeenNthCalledWith(
      2,
      companyCtx,
      expect.objectContaining({ persist: true }),
    );
    expect(response.set).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        'Content-Disposition': 'inline; filename="r.pdf"',
      }),
    );
    expect(response.set).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        'Content-Disposition': 'attachment; filename="r.pdf"',
      }),
    );
  });

  it('AR-2: emits, then shares that emission in the company scope', async () => {
    const { controller, service, shares } = build();
    const report = { id: REPORT, title: 'Relatório' };
    service.renderPdf.mockResolvedValueOnce({
      buffer: Buffer.from('%PDF'),
      filename: 'r.pdf',
      report,
    });
    const clientCtx = {
      ...companyCtx,
      managedContext: {
        ...companyCtx.managedContext!,
        companyName: ' Padaria Central ',
      },
    } as RequestContext;

    await expect(
      controller.emitAndShare(
        clientCtx,
        { clientAreaContext: { userId: 'ca-user' } } as never,
        dto,
      ),
    ).resolves.toEqual({
      report,
      share: { id: 'share-1', createdAt: '2026-10-01T12:00:00.000Z' },
      token: 'token',
    });
    expect(service.renderPdf).toHaveBeenCalledWith(
      clientCtx,
      expect.objectContaining({ persist: true }),
    );
    expect(shares.create).toHaveBeenCalledWith(
      expect.objectContaining({
        agencyClientId: CLIENT,
        companyContextId: COMPANY,
      }),
      'leadflow',
      REPORT,
      { userId: 'u', clientAreaUserId: 'ca-user' },
      'Padaria Central',
    );
    // D-AR-11 is checked before anything is emitted.
    expect(shares.assertMayShareFrom).toHaveBeenCalledWith(
      expect.objectContaining({ companyContextId: COMPANY }),
      'leadflow',
      null,
      { userId: 'u', clientAreaUserId: 'ca-user' },
    );
    expect(shares.assertMayShareFrom.mock.invocationCallOrder[0]).toBeLessThan(
      service.renderPdf.mock.invocationCallOrder[0],
    );
  });

  it('AR-2: a refused share emits nothing', async () => {
    const { controller, service, shares } = build();
    shares.assertMayShareFrom.mockRejectedValueOnce(
      new ForbiddenException('no'),
    );

    await expect(
      controller.emitAndShare(
        companyCtx,
        { clientAreaContext: { userId: 'ca-user' } } as never,
        dto,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.renderPdf).not.toHaveBeenCalled();
    expect(shares.create).not.toHaveBeenCalled();
  });

  it('AR-2: lists and revokes as the Agency (no Client Area principal)', async () => {
    const { controller, shares } = build();

    await expect(
      controller.listShares(companyCtx, {} as never, REPORT),
    ).resolves.toEqual({ items: [], total: 0 });
    await controller.revokeShare(companyCtx, {} as never, 'share-1');

    const actor = { userId: 'u', clientAreaUserId: null };
    expect(shares.list).toHaveBeenCalledWith(
      expect.objectContaining({ companyContextId: COMPANY }),
      'leadflow',
      REPORT,
      actor,
    );
    expect(shares.revoke).toHaveBeenCalledWith(
      expect.objectContaining({ companyContextId: COMPANY }),
      'leadflow',
      'share-1',
      actor,
    );
  });

  it('answers 503 with a sentence when the PDF engine is absent', async () => {
    const { controller, service, response } = build();
    service.renderPdf.mockRejectedValueOnce(
      new PdfEngineUnavailableError(new Error('no chromium')),
    );

    await expect(
      controller.renderPdf(companyCtx, dto, response as never),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('CreateLeadFlowAnalyticsReportDto', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const metadata = {
    type: 'body' as const,
    metatype: CreateLeadFlowAnalyticsReportDto,
  };

  it('accepts LeadFlow section ids', async () => {
    await expect(
      pipe.transform(
        { ...dto, channels: ['overview', 'lead_quality'] },
        metadata,
      ),
    ).resolves.toBeInstanceOf(CreateLeadFlowAnalyticsReportDto);
  });

  it.each([
    ['a Social channel', { channels: ['meta_ads'] }],
    ['no channel', { channels: [] }],
    ['a blank title', { title: '' }],
    ['an unknown page mode', { pageMode: 'booklet' }],
    ['the legacy body', { channels: undefined, reportType: 'overview' }],
  ])('refuses %s', async (_label, patch) => {
    await expect(
      pipe.transform({ ...dto, ...patch }, metadata),
    ).rejects.toBeDefined();
  });
});

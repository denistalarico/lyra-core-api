import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { CLIENT_AREA_EXPOSED_METADATA } from '../../common/client-area-bridge/client-area-bridge.registry';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  PERMISSION_KEY_METADATA,
  PermissionsGuard,
  PRODUCT_ENTITLEMENT_METADATA,
} from '../permissions';
import type { CreateSocialAnalyticsReportDto } from './dto/social-analytics-report.dto';
import { SocialAnalyticsReportsController } from './social-analytics-reports.controller';

const READ = 'social.analytics.reports.view.operational';
const MANAGE = 'social.analytics.dashboards.manage.admin_or_explicit';
const REPORT = '70000000-0000-4000-8000-000000000001';

const handler = (name: keyof SocialAnalyticsReportsController) =>
  Object.getOwnPropertyDescriptor(
    SocialAnalyticsReportsController.prototype,
    name,
  )?.value as object;

const ctx = {
  tenantId: 't',
  workspaceId: 'w',
  userId: 'u',
  role: 'operator',
  managedContext: {
    productKey: 'social',
    operatingMode: 'client',
    clientId: 'c',
    companyContextId: 'co',
    managedTenantId: null,
    clientName: 'Cliente',
  },
} as RequestContext;

describe('SocialAnalyticsReportsController — AR-2 share routes', () => {
  it.each([
    ['emitAndShare', 'share', MANAGE],
    ['createShare', ':id/shares', MANAGE],
    ['listShares', ':id/shares', READ],
    ['revokeShare', 'shares/:shareId', MANAGE],
  ] as const)(
    '%s: path %s, guarded, key %s, exposed to the Client Area',
    (name, path, key) => {
      const target = handler(name);
      expect(Reflect.getMetadata(PATH_METADATA, target)).toBe(path);
      expect(Reflect.getMetadata(GUARDS_METADATA, target)).toEqual([
        JwtAuthGuard,
        PermissionsGuard,
      ]);
      expect(Reflect.getMetadata(PRODUCT_ENTITLEMENT_METADATA, target)).toBe(
        'social',
      );
      expect(Reflect.getMetadata(PERMISSION_KEY_METADATA, target)).toBe(key);
      expect(Reflect.getMetadata(CLIENT_AREA_EXPOSED_METADATA, target)).toEqual(
        ['analytics'],
      );
    },
  );

  it('report deletion stays agency-only', () => {
    expect(
      Reflect.getMetadata(CLIENT_AREA_EXPOSED_METADATA, handler('remove')),
    ).toBeUndefined();
  });

  it('emits (persisted) and shares that emission, returning the token once', async () => {
    const report = { id: REPORT };
    const service = {
      renderPdf: jest.fn().mockResolvedValue({
        buffer: Buffer.from('%PDF'),
        filename: 'r.pdf',
        report,
      }),
    };
    const shares = {
      assertMayShareFrom: jest.fn().mockResolvedValue(undefined),
      create: jest.fn().mockResolvedValue({
        share: { id: 's', createdAt: 'x' },
        token: 'tok',
      }),
    };
    const controller = new SocialAnalyticsReportsController(
      service as never,
      shares as never,
    );

    await expect(
      controller.emitAndShare(
        ctx,
        {} as never,
        {
          title: 'R',
          dashboardId: 'dashboard-1',
          channels: ['meta_ads'],
          since: '2026-09-01',
          until: '2026-09-30',
          pageMode: 'paginated',
          snapshot: {},
        } as unknown as CreateSocialAnalyticsReportDto,
      ),
    ).resolves.toEqual({
      report,
      share: { id: 's', createdAt: 'x' },
      token: 'tok',
    });
    expect(service.renderPdf).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ persist: true }),
    );
    expect(shares.create).toHaveBeenCalledWith(
      {
        tenantId: 't',
        workspaceId: 'w',
        agencyClientId: 'c',
        companyContextId: 'co',
      },
      'social',
      REPORT,
      { userId: 'u', clientAreaUserId: null },
      'Cliente',
    );
    expect(shares.assertMayShareFrom).toHaveBeenCalledWith(
      expect.objectContaining({ companyContextId: 'co' }),
      'social',
      'dashboard-1',
      { userId: 'u', clientAreaUserId: null },
    );
  });

  it('a share refused on the Client Area (D-AR-11) emits nothing', async () => {
    const service = { renderPdf: jest.fn() };
    const shares = {
      assertMayShareFrom: jest
        .fn()
        .mockRejectedValue(new ForbiddenException('no')),
      create: jest.fn(),
    };
    const controller = new SocialAnalyticsReportsController(
      service as never,
      shares as never,
    );

    await expect(
      controller.emitAndShare(
        ctx,
        { clientAreaContext: { userId: 'ca-user' } } as never,
        {
          title: 'R',
          dashboardId: 'agency-dashboard',
          channels: ['meta_ads'],
          since: '2026-09-01',
          until: '2026-09-30',
          pageMode: 'paginated',
          snapshot: {},
        } as unknown as CreateSocialAnalyticsReportDto,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.renderPdf).not.toHaveBeenCalled();
    expect(shares.create).not.toHaveBeenCalled();
  });
});

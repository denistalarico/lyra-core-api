import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import request from 'supertest';
import { AdminAccessGuard } from '../guards/admin-access.guard';
import { AdminAuthenticationGuard } from '../guards/admin-authentication.guard';
import { AdminBrowserOriginGuard } from '../guards/admin-browser-origin.guard';
import { AdminAccessService } from '../services/admin-access.service';
import { AdminAuditQueryService } from '../services/admin-audit-query.service';
import { AdminAuditService } from '../services/admin-audit.service';
import { AdminCustomersService } from '../services/admin-customers.service';
import { AdminProductsService } from '../services/admin-products.service';
import {
  PLATFORM_ADMIN_ROLE_KEYS,
  PLATFORM_ADMIN_ROLE_PERMISSIONS,
  type AdminPrincipal,
  type PlatformAdminRoleKey,
} from '../types/admin-access.types';
import { AdminAuditEventsController } from './admin-audit-events.controller';
import { AdminCustomersController } from './admin-customers.controller';
import { AdminProductsController } from './admin-products.controller';

jest.mock('otplib', () => ({
  generateSecret: jest.fn(),
  generateURI: jest.fn(),
  verify: jest.fn(),
}));
jest.mock('qrcode', () => ({
  __esModule: true,
  default: { toDataURL: jest.fn() },
}));

const TENANT = '5f0c3f0e-7c1d-4a4b-8f43-2a3c2a8f9d11';

// role -> [customers, products, audit]
const ENDPOINT_ACCESS: Record<
  PlatformAdminRoleKey,
  [boolean, boolean, boolean]
> = {
  super_admin: [true, true, true],
  admin: [true, true, true],
  support_admin: [true, true, false],
  billing_admin: [true, true, false],
  operations_admin: [true, true, true],
  read_only: [true, true, true],
};

describe('Admin read contracts over HTTP (real access guard)', () => {
  let app: INestApplication;
  const customers = {
    list: jest.fn().mockResolvedValue({ items: [] }),
    detail: jest.fn().mockResolvedValue({ account: {} }),
  };
  const products = { list: jest.fn().mockResolvedValue({ items: [] }) };
  const auditQuery = { list: jest.fn().mockResolvedValue({ items: [] }) };
  const auditService = { record: jest.fn().mockResolvedValue({}) };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [
        AdminCustomersController,
        AdminProductsController,
        AdminAuditEventsController,
      ],
      providers: [
        AdminAccessGuard,
        {
          provide: AdminAccessService,
          useValue: new AdminAccessService({} as never, {} as never),
        },
        { provide: AdminCustomersService, useValue: customers },
        { provide: AdminProductsService, useValue: products },
        { provide: AdminAuditQueryService, useValue: auditQuery },
        { provide: AdminAuditService, useValue: auditService },
      ],
    })
      .overrideGuard(AdminBrowserOriginGuard)
      .useValue({ canActivate: () => true })
      // Stands in for token verification (covered by its own spec): the role
      // comes from a header and permissions from the real role catalog.
      .overrideGuard(AdminAuthenticationGuard)
      .useValue({
        canActivate: (context: {
          switchToHttp: () => {
            getRequest: () => Request & { adminPrincipal?: AdminPrincipal };
          };
        }) => {
          const req = context.switchToHttp().getRequest();
          const role = req.headers['x-test-role'] as
            | PlatformAdminRoleKey
            | undefined;
          if (!role) return false;
          req.adminPrincipal = {
            adminId: 'admin-1',
            userId: 'user-1',
            identityTenantId: null,
            email: 'a@example.com',
            displayName: 'A',
            roleKey: role,
            permissions: PLATFORM_ADMIN_ROLE_PERMISSIONS[role],
            sessionId: 's',
            sessionContext: 'admin',
          };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  afterAll(() => app.close());
  beforeEach(() => jest.clearAllMocks());

  it.each(PLATFORM_ADMIN_ROLE_KEYS)(
    '%s: endpoint access follows the matrix',
    async (role) => {
      const [c, p, a] = ENDPOINT_ACCESS[role];
      const status = (allowed: boolean) => (allowed ? 200 : 403);
      const get = (path: string) =>
        request(app.getHttpServer()).get(path).set('x-test-role', role);
      expect((await get('/admin/customers')).status).toBe(status(c));
      expect((await get(`/admin/customers/${TENANT}`)).status).toBe(status(c));
      expect((await get('/admin/products')).status).toBe(status(p));
      expect((await get('/admin/audit-events')).status).toBe(status(a));
    },
  );

  it('records a denial (actor + required permission) without breaking the 403', async () => {
    const res = await request(app.getHttpServer())
      .get('/admin/audit-events')
      .set('x-test-role', 'support_admin');
    expect(res.status).toBe(403);
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorAdminId: 'admin-1',
        action: 'admin.access.denied',
        outcome: 'denied',
        metadata: {
          reason: 'missing_permission',
          requiredPermissions: ['admin.audit.read'],
        },
      }),
    );
    expect(auditQuery.list).not.toHaveBeenCalled();
  });

  it('still answers 403 when the denial cannot be audited', async () => {
    auditService.record.mockRejectedValueOnce(new Error('db down'));
    const res = await request(app.getHttpServer())
      .get('/admin/audit-events')
      .set('x-test-role', 'billing_admin');
    expect(res.status).toBe(403);
  });

  it.each([
    '/admin/customers/not-a-uuid',
    '/admin/customers?limit=101',
    '/admin/customers?type=hacker',
    '/admin/customers?foo=bar',
    '/admin/audit-events?outcome=maybe',
    '/admin/audit-events?from=ontem',
    '/admin/audit-events?limit=0',
    '/admin/audit-events?actorAdminId=1',
  ])('validates %s with 400 before reaching a service', async (path) => {
    const res = await request(app.getHttpServer())
      .get(path)
      .set('x-test-role', 'super_admin');
    expect(res.status).toBe(400);
    expect(customers.list).not.toHaveBeenCalled();
    expect(customers.detail).not.toHaveBeenCalled();
    expect(auditQuery.list).not.toHaveBeenCalled();
  });

  it('hands the admin principal and client context to the ficha read', async () => {
    await request(app.getHttpServer())
      .get(`/admin/customers/${TENANT}`)
      .set('x-test-role', 'support_admin')
      .set('user-agent', 'jest-agent')
      .expect(200);
    expect(customers.detail).toHaveBeenCalledWith(
      expect.objectContaining({ adminId: 'admin-1', roleKey: 'support_admin' }),
      TENANT,
      expect.objectContaining({ userAgent: 'jest-agent' }),
    );
  });
});

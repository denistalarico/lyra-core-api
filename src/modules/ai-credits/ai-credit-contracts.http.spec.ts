import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AdminAiCreditsController } from '../admin/controllers/admin-ai-credits.controller';
import { AdminAccessGuard } from '../admin/guards/admin-access.guard';
import { AdminAuthenticationGuard } from '../admin/guards/admin-authentication.guard';
import { AdminBrowserOriginGuard } from '../admin/guards/admin-browser-origin.guard';
import { AdminAccessService } from '../admin/services/admin-access.service';
import { AdminAiCreditsService } from '../admin/services/admin-ai-credits.service';
import { AdminAuditService } from '../admin/services/admin-audit.service';
import {
  PLATFORM_ADMIN_ROLE_KEYS,
  PLATFORM_ADMIN_ROLE_PERMISSIONS,
  type PlatformAdminRoleKey,
} from '../admin/types/admin-access.types';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ClientAreaAiCreditsController } from '../client-area/controllers/client-area-ai-credits.controller';
import {
  ClientAreaAuthGuard,
  ClientAreaEnabledGuard,
  ClientAreaMembershipGuard,
} from '../client-area/guards/client-area.guards';
import { CreateClientDto } from '../clients/dto/create-client.dto';
import { UpdateClientDto } from '../clients/dto/update-client.dto';
import { PermissionsGuard } from '../permissions';
import { PERMISSION_KEY_METADATA } from '../permissions/decorators/permissions.decorators';
import { AgencyAiCreditsController } from './agency-ai-credits.controller';
import { AiCreditWalletService } from './ai-credit-wallet.service';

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
const OTHER = '6f0c3f0e-7c1d-4a4b-8f43-2a3c2a8f9d22';
const COMPANY = '7f0c3f0e-7c1d-4a4b-8f43-2a3c2a8f9d33';

// role -> [read, manage]
const ACCESS: Record<PlatformAdminRoleKey, [boolean, boolean]> = {
  super_admin: [true, true],
  admin: [true, true],
  support_admin: [false, false],
  billing_admin: [true, false],
  operations_admin: [false, false],
  read_only: [false, false],
};

type TestContext = {
  switchToHttp: () => {
    getRequest: () => Record<string, unknown> & {
      headers: Record<string, string>;
    };
  };
};

describe('AI credit contracts over HTTP', () => {
  let app: INestApplication;
  const ok = () => jest.fn().mockResolvedValue({});
  const wallets = {
    balance: ok(),
    statement: ok(),
    consumption: ok(),
    beneficiaryOfClient: jest.fn().mockResolvedValue(OTHER),
  };
  const credits = { wallet: ok(), grant: ok(), adjust: ok(), reverse: ok() };
  const pass = { canActivate: () => true };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [
        AdminAiCreditsController,
        AgencyAiCreditsController,
        ClientAreaAiCreditsController,
      ],
      providers: [
        AdminAccessGuard,
        {
          provide: AdminAccessService,
          useValue: new AdminAccessService({} as never, {} as never),
        },
        { provide: AdminAuditService, useValue: { record: ok() } },
        { provide: AdminAiCreditsService, useValue: credits },
        { provide: AiCreditWalletService, useValue: wallets },
      ],
    })
      .overrideGuard(AdminBrowserOriginGuard)
      .useValue(pass)
      .overrideGuard(AdminAuthenticationGuard)
      .useValue({
        canActivate: (context: TestContext) => {
          const req = context.switchToHttp().getRequest();
          const role = req.headers['x-test-role'] as PlatformAdminRoleKey;
          req.adminPrincipal = {
            adminId: 'admin-1',
            userId: null,
            permissions: PLATFORM_ADMIN_ROLE_PERMISSIONS[role],
            sessionContext: 'admin',
          };
          return Boolean(role);
        },
      })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: TestContext) => {
          context.switchToHttp().getRequest().user = { tenantId: TENANT };
          return true;
        },
      })
      .overrideGuard(PermissionsGuard)
      .useValue(pass)
      .overrideGuard(ClientAreaEnabledGuard)
      .useValue(pass)
      .overrideGuard(ClientAreaAuthGuard)
      .useValue(pass)
      .overrideGuard(ClientAreaMembershipGuard)
      .useValue({
        canActivate: (context: TestContext) => {
          const req = context.switchToHttp().getRequest();
          req.clientAreaContext = {
            tenantId: TENANT,
            agencyClientId: 'client-1',
            role: req.headers['x-client-role'],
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

  const http = () => request(app.getHttpServer());
  const wallet = `/admin/ai-credits/wallets/${TENANT}`;
  const grant = {
    credits: 10,
    category: 'included',
    reason: 'pilot credits',
    idempotencyKey: 'screen-0001',
  };

  it.each(PLATFORM_ADMIN_ROLE_KEYS)(
    'admin %s follows the matrix',
    async (role) => {
      const [read, manage] = ACCESS[role];
      const status = (allowed: boolean) => (allowed ? 200 : 403);
      for (const path of ['', '/entries', '/consumption'])
        expect(
          (await http().get(`${wallet}${path}`).set('x-test-role', role))
            .status,
        ).toBe(status(read));
      const post = await http()
        .post(`${wallet}/grants`)
        .set('x-test-role', role)
        .send(grant);
      expect(post.status).toBe(status(manage));
      expect(credits.grant).toHaveBeenCalledTimes(manage ? 1 : 0);
    },
  );

  it('admin: refuses purchased, fractions, missing key and unknown fields', async () => {
    for (const body of [
      { ...grant, category: 'purchased' },
      { ...grant, credits: 1.5 },
      { ...grant, credits: -1 },
      { ...grant, credits: '10' },
      { ...grant, idempotencyKey: undefined },
      { ...grant, reason: '   ' },
      { ...grant, kind: 'grant_purchase' },
    ]) {
      const response = await http()
        .post(`${wallet}/grants`)
        .set('x-test-role', 'super_admin')
        .send(body);
      expect([body, response.status]).toEqual([body, 400]);
    }
    expect(credits.grant).not.toHaveBeenCalled();
  });

  it('agency: reads only the wallet of the token, with no way to name another', async () => {
    await http().get('/agency/ai-credits').expect(200);
    expect(wallets.balance).toHaveBeenCalledWith(TENANT);
    await http()
      .get(`/agency/ai-credits/entries?tenantId=${OTHER}`)
      .expect(400);
    await http().post('/agency/ai-credits').expect(404);
    for (const method of ['balance', 'entries', 'consumption'] as const)
      expect(
        Reflect.getMetadata(
          PERMISSION_KEY_METADATA,
          AgencyAiCreditsController.prototype[method],
        ),
      ).toBe('agency.settings.billing.view.owner_only');
    expect(
      Reflect.getMetadata('__guards__', AgencyAiCreditsController),
    ).toEqual([JwtAuthGuard, PermissionsGuard]);
  });

  it('client area: the Owner of the company, beneficiary from the membership', async () => {
    const base = `/client-area/companies/${COMPANY}/ai-credits`;
    for (const role of ['client_manager', 'client_member'])
      await http().get(base).set('x-client-role', role).expect(403);
    expect(wallets.balance).not.toHaveBeenCalled();
    await http().get(base).set('x-client-role', 'client_owner').expect(200);
    expect(wallets.beneficiaryOfClient).toHaveBeenCalledWith(
      TENANT,
      'client-1',
    );
    expect(wallets.balance).toHaveBeenCalledWith(OTHER);
    await http()
      .get(`${base}/entries?limit=5`)
      .set('x-client-role', 'client_owner')
      .expect(200);
    // The product statement never asks for the audit columns.
    expect(wallets.statement).toHaveBeenCalledWith(OTHER, {
      before: undefined,
      limit: 5,
    });
  });

  it('a request cannot choose which wallet a client has', async () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    });
    for (const metatype of [CreateClientDto, UpdateClientDto]) {
      const body = (extra: object) =>
        pipe.transform(
          { displayName: 'Fictitious', ...extra },
          { type: 'body', metatype },
        );
      for (const managedTenantId of [OTHER, null])
        await expect(body({ managedTenantId })).rejects.toMatchObject({
          response: {
            message: ['managedTenantId is assigned by the platform'],
          },
        });
      await expect(body({})).resolves.toBeInstanceOf(metatype);
    }
  });
});

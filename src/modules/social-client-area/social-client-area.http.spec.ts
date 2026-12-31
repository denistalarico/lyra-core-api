import { SOCIAL_CLIENT_AREA_ROUTES } from './social-client-area.routes';
import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import {
  ClientAreaBridgeRegistry,
  ClientAreaBridgeRegistryModule,
} from '../../common/client-area-bridge/client-area-bridge.registry';
import { CompanyProductWriteInterceptor } from '../../common/company-products/company-product-write.interceptor';
import { OperationalContextResolver } from '../../common/context/operational-context.resolver';
import { TenantContextAuthority } from '../../common/context/tenant-context-authority.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { resolveMemberAccess } from '../client-area/client-area-permissions.catalog';
import type {
  ClientAreaAccessLevel,
  ClientAreaContext,
} from '../client-area/client-area.types';
import { ClientAreaAuthGuard } from '../client-area/guards/client-area.guards';
import { ClientAreaBridgeAuthenticator } from '../client-area/services/client-area-bridge-authenticator';
import { ClientAreaAuthorizationService } from '../client-area/services/client-area-authorization.service';
import { ClientAreaManagementService } from '../client-area/services/client-area-management.service';
import { ClientAreaSessionService } from '../client-area/services/client-area-session.service';
import { ClientAreaJwtStrategy } from '../client-area/strategies/client-area-jwt.strategy';
import { AgencyClient } from '../clients/entities/agency-client.entity';
import { AgencyClientCompanyProduct } from '../clients/entities/agency-client-company-product.entity';
import { AgencyClientStatus } from '../clients/enums';
import { PermissionsGuard } from '../permissions/guards/permissions.guard';
import { PermissionScopeEvaluatorService } from '../permissions/services/permission-scope-evaluator.service';
import { PlatformPermissionService } from '../permissions/services/platform-permission.service';
import { SocialPlannerService } from '../social-planner/services/social-planner.service';
import { CreativeProductionService } from '../social-creative-studio/creative-production.service';
import { SocialContentLifecycleService } from '../social-planner/services/social-content-lifecycle.service';
import { SocialClientAreaScopeService } from './social-client-area-scope.service';
import { SocialClientAreaInterceptor } from './social-client-area.interceptor';
import {
  SOCIAL_CLIENT_AREA_CONTROLLERS,
  socialRoutes,
} from './social-client-area.routes.inventory';

const tenant = randomUUID(),
  workspace = randomUUID(),
  company = randomUUID(),
  client = randomUUID(),
  user = randomUUID(),
  session = randomUUID();
/** One row id the fake database answers for every table, in this company. */
const own = randomUUID(),
  alien = randomUUID(),
  foreign = randomUUID(),
  // CA-AN1: a private dashboard of another Owner of the same company.
  otherOwned = randomUUID();
const clientSecret = 'ca10-client-secret-012345678901234567890';
const agencySecret = 'ca10-agency-secret-012345678901234567890';

/** Any service method resolves to a view carrying internal keys. */
const view = () => ({
  id: own,
  title: 'Post',
  createdById: user,
  tenantId: tenant,
  agencyClientId: client,
  costCents: 120,
  nested: { workspaceId: workspace, effectivePrompt: 'brand rules', ok: 1 },
});
const serviceProxy = () => {
  const methods = new Map<string | symbol, jest.Mock>();
  return new Proxy(
    {},
    {
      get: (_target, name) => {
        if (name === 'then') return undefined;
        if (!methods.has(name))
          methods.set(
            name,
            jest.fn(() => Promise.resolve(view())),
          );
        return methods.get(name);
      },
    },
  );
};
/** Every constructor dependency of the controllers, by its Nest token. */
function controllerDependencies() {
  const tokens = new Set<unknown>();
  for (const controller of SOCIAL_CLIENT_AREA_CONTROLLERS) {
    const types =
      (Reflect.getMetadata('design:paramtypes', controller) as unknown[]) ?? [];
    const injected =
      (Reflect.getMetadata('self:paramtypes', controller) as {
        index: number;
        param: unknown;
      }[]) ?? [];
    types.forEach((type, index) =>
      tokens.add(injected.find((item) => item.index === index)?.param ?? type),
    );
  }
  return [...tokens].map((provide) => ({
    provide: provide as string,
    useValue: serviceProxy(),
  }));
}

// The route sweeps below make ~300 sequential HTTP calls (1.5 s alone). Under
// the full deploy suite they outgrew Jest's 5 s default and the timed-out sweep
// kept firing into the next test (ECONNRESET), so the budget is explicit.
jest.setTimeout(30_000);

const PAID_IMAGE_HANDLERS = [
  'CreativeImageGenerationController.generateImages',
  'CreativeImageGenerationController.regenerate',
  'CreativeImageGenerationController.varyOutput',
  'CreativeVersionVariationController.varyVersion',
];

describe('CA10 Social controllers through the real HTTP bridge', () => {
  let app: INestApplication, jwt: JwtService;
  const saved = { ...process.env };
  const authorize = jest.fn(),
    authenticate = jest.fn();
  let context: ClientAreaContext;
  let productStatus = 'active';
  let planner: Record<string, jest.Mock>;
  let production: Record<string, jest.Mock>;
  // G3: GA4 property ids are numeric, not uuids.
  const GA4_OWN = '111';
  const GA4_FOREIGN = '999';
  // F2: whether the addressed rows were created by the company's people, and
  // whether content rows sit inside a plan.
  let clientAuthored = false;
  let inPlan = false;
  let authorless = false;
  let linkedPlanning = false;
  const fakeQuery = jest.fn(
    (sql: string, values: [string, string, string[]]) => {
      const [t, w, ids] = values;
      if (sql.startsWith('WITH members'))
        return Promise.resolve(
          ids.map((id) => ({
            id,
            kind: 'content',
            authored: clientAuthored,
            deletable: clientAuthored,
          })),
        );
      if (t !== tenant || w !== workspace) return Promise.resolve([]);
      return Promise.resolve(
        ids.flatMap((id) =>
          (
            [own, alien, foreign, otherOwned, GA4_OWN, GA4_FOREIGN] as string[]
          ).includes(id)
            ? [
                {
                  id,
                  client,
                  company:
                    id === foreign || id === GA4_FOREIGN
                      ? randomUUID()
                      : company,
                  creator: authorless
                    ? null
                    : id === alien
                      ? randomUUID()
                      : user,
                  parent: own,
                  owner: id === otherOwned ? randomUUID() : null,
                  planning: inPlan,
                  linkedPlanning,
                },
              ]
            : [],
        ),
      );
    },
  );

  beforeAll(async () => {
    Object.assign(process.env, {
      CLIENT_AREA_ENABLED: 'true',
      CLIENT_AREA_BRIDGE_ENABLED: 'true',
      JWT_CLIENT_AREA_ACCESS_SECRET: clientSecret,
      JWT_ACCESS_SECRET: agencySecret,
    });
    const registry = new ClientAreaBridgeRegistry();
    const dependencies = Array(
      (
        Reflect.getMetadata(
          'design:paramtypes',
          PermissionScopeEvaluatorService,
        ) as unknown[]
      ).length,
    ).fill({ findOne: () => Promise.resolve(null) });
    dependencies[dependencies.length - 1] = registry;
    const evaluator = Reflect.construct(
      PermissionScopeEvaluatorService,
      dependencies,
    ) as PermissionScopeEvaluatorService;
    const repositories = {
      getRepository: (entity: unknown) => ({
        findOne: () =>
          Promise.resolve(
            entity === AgencyClient
              ? {
                  id: client,
                  tenantId: tenant,
                  workspaceId: workspace,
                  status: AgencyClientStatus.Active,
                  archivedAt: null,
                  archiveStatus: 'none',
                }
              : entity === AgencyClientCompanyProduct
                ? { status: productStatus }
                : null,
          ),
      }),
    };
    const mod = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true }),
        PassportModule,
        JwtModule.register({}),
        ClientAreaBridgeRegistryModule,
      ],
      controllers: SOCIAL_CLIENT_AREA_CONTROLLERS,
      providers: [
        ...controllerDependencies(),
        SocialClientAreaScopeService,
        { provide: APP_INTERCEPTOR, useClass: SocialClientAreaInterceptor },
        { provide: APP_INTERCEPTOR, useClass: CompanyProductWriteInterceptor },
        {
          provide: getDataSourceToken('agency'),
          useValue: { query: fakeQuery, manager: repositories },
        },
        JwtStrategy,
        ClientAreaJwtStrategy,
        ClientAreaAuthGuard,
        ClientAreaBridgeAuthenticator,
        PermissionsGuard,
        {
          provide: TenantContextAuthority,
          useValue: new TenantContextAuthority({
            getRepository: () => ({
              findOne: () => Promise.resolve({ role: 'owner' }),
            }),
          } as never),
        },
        { provide: ClientAreaSessionService, useValue: { authenticate } },
        {
          provide: ClientAreaManagementService,
          useValue: {
            assertIdentityAgencyEnabled: jest
              .fn()
              .mockResolvedValue({ enabled: true }),
          },
        },
        { provide: ClientAreaAuthorizationService, useValue: { authorize } },
        { provide: PlatformPermissionService, useValue: serviceProxy() },
        {
          provide: OperationalContextResolver,
          useValue: { resolve: jest.fn().mockResolvedValue(null) },
        },
        { provide: PermissionScopeEvaluatorService, useValue: evaluator },
        {
          provide: getRepositoryToken(AgencyClient, 'agency'),
          useValue: {
            findOne: () => Promise.resolve({ managedTenantId: randomUUID() }),
          },
        },
      ],
    })
      .overrideProvider(ClientAreaBridgeRegistry)
      .useValue(registry)
      .compile();
    app = mod.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    await app.init();
    jwt = mod.get(JwtService);
    registry.register(mod.get(ClientAreaBridgeAuthenticator));
    planner = mod.get(SocialPlannerService);
    production = mod.get(CreativeProductionService);
  });

  const levels = (
    level: ClientAreaAccessLevel,
    toggles: { ai?: boolean; media?: boolean } = {},
  ) => {
    const modules = {
      social_planner: true,
      social_creative_studio: true,
      social_campaigns: true,
    };
    context.memberAccess = resolveMemberAccess('client_member', modules, {
      social_planner: level,
      social_creative_studio: level,
      social_campaigns: level,
    });
    context.allowAiCostActions = toggles.ai === true;
    context.allowMediaSpendActions = toggles.media === true;
  };
  beforeEach(() => {
    process.env.CLIENT_AREA_BRIDGE_ENABLED = 'true';
    productStatus = 'active';
    clientAuthored = false;
    inPlan = false;
    authorless = false;
    linkedPlanning = false;
    context = {
      surface: 'client_area',
      tenantId: tenant,
      workspaceId: workspace,
      agencyClientId: client,
      companyContextId: company,
      membershipId: randomUUID(),
      userId: user,
      sessionId: session,
      companyDisplayName: 'Company',
      role: 'client_member',
      permissions: new Set(),
      modules: { approvals: false, conversations: false },
    };
    levels('operator');
    authenticate.mockReset().mockImplementation(() =>
      Promise.resolve({
        tenantId: tenant,
        userId: user,
        sessionId: session,
        email: 'client@example.com',
      }),
    );
    authorize
      .mockReset()
      .mockImplementation(
        ({ companyContextId }: { companyContextId: string }) => {
          if (companyContextId !== company) throw new NotFoundException();
          return Promise.resolve(context);
        },
      );
  });
  afterAll(async () => {
    if (app) await app.close();
    process.env = { ...saved };
  });

  const token = () =>
    jwt.signAsync(
      { sub: user, tenantId: tenant, sessionId: session, typ: 'client_area' },
      { secret: clientSecret, expiresIn: '5m' },
    );
  const call = async (
    verb: 'get' | 'post' | 'put' | 'patch' | 'delete',
    path: string,
    body: object = {},
    companyId = company,
  ) =>
    request(app.getHttpServer() as Server)
      [verb](`/api${path}`)
      .set('Authorization', `Bearer ${await token()}`)
      .set('x-lyra-client-area-company', companyId)
      .set('x-tenant-id', randomUUID())
      .send(body);
  const fill = (path: string, id = own) => path.replace(/:[a-zA-Z]+/g, id);
  const batchBody = {
    contentIds: [own],
    proposalIds: [own],
    referenceIds: [own],
    connectionId: own,
  };
  // CA10 modules; the Analytics module has its own block below (CA-AN1).
  const exposed = socialRoutes().filter(
    (route) => route.exposed && route.module !== 'analytics',
  );
  const verb = (route: { verb: string }) =>
    route.verb.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
  const url = (route: { verb: string; path: string }) =>
    route.verb === 'GET'
      ? `${fill(route.path)}?connectionId=${own}`
      : fill(route.path);

  it('checks company, live session and Viewer mutation level on every Social opt-in', async () => {
    // +2 (2026-11-17): calendar/content list + create (view.client / create.manager, like plans/:id/content).
    // +1 (2026-11-20, GA-DET): Google campaign details (view.client, read-only).
    // +7 (2026-11-24, F2): Planner deletes (Owner only) and Studio archive/delete/restore.
    // +2 (2026-11-24, F3): Studio retention GET/PUT (Settings › Armazenamento, level manager).
    // +2 (2026-12-03): Campaigns settings — action policy and monitor policy (Manager).
    // +2 (2026-12-28, F5): one piece's approval state and its send (Planner).
    // +1 (2026-12-29, F5): TikTok's creator options for who publishes.
    expect(exposed).toHaveLength(145);
    levels('viewer');
    for (const route of exposed) {
      const at = `${route.verb} ${route.path}`;
      const status = async (companyId = company) =>
        (await call(verb(route), url(route), batchBody, companyId)).status;
      expect([at, await status(randomUUID())]).toEqual([at, 404]);
      authenticate.mockRejectedValueOnce(new UnauthorizedException());
      expect([at, await status()]).toEqual([at, 401]);
      if (route.verb !== 'GET') expect([at, await status()]).toEqual([at, 403]);
    }
  });

  it('lets a Manager with both D-13 toggles through the guards on every opt-in', async () => {
    levels('manager', { ai: true, media: true });
    // Superseded by F2 (2026-11-24): the Planner deletes are Danger Zone
    // routes, so the Manager here is the company's Owner (`manager` everywhere).
    context.accountRole = 'client_owner';
    for (const route of exposed) {
      const at = `${route.verb} ${route.path}`;
      const { status, body } = await call(verb(route), url(route), batchBody);
      // AI-ECO-E2: paid Social AI is closed to the client, toggles or not.
      if (SOCIAL_CLIENT_AREA_ROUTES[at]?.cost === 'ai')
        expect([at, status, body.code]).toEqual([
          at,
          403,
          'client_area_cost_action_disabled',
        ]);
      // AI-ECO-E0: paid image generation is internal, whatever the toggles.
      else if (PAID_IMAGE_HANDLERS.includes(route.handler))
        expect([at, status, body.code]).toEqual([
          at,
          403,
          'image_generation_internal_only',
        ]);
      else expect([at, [401, 403, 404].includes(status)]).toEqual([at, false]);
    }
  });

  it('F2: a non-Owner Manager deletes only what the company created; the Owner deletes all', async () => {
    const deletes = [
      ['delete', `/social/planner/content/${own}`],
      ['delete', `/social/planner/content/${own}/discard`],
      ['delete', `/social/planner/plans/${own}`],
      ['delete', `/social/creative-studio/assets/${own}`],
    ] as const;
    const batch = ['post', '/social/planner/content/batch/delete'] as const;
    const ownerOnly = [
      ['post', `/social/creative-studio/assets/${own}/archive`],
      ['post', `/social/creative-studio/assets/${own}/restore`],
      ['put', '/social/creative-studio/retention'],
    ] as const;
    const passes = async (verbName: 'post' | 'delete' | 'put', path: string) =>
      (await call(verbName, path, batchBody)).status < 300;
    const lifecycle = app.get<unknown, Record<string, jest.Mock>>(
      SocialContentLifecycleService,
    );
    // Who the services are told to refuse agency pieces for.
    const restriction = async () => {
      lifecycle.removeMany.mockClear();
      lifecycle.removePlan.mockClear();
      await call(...batch, batchBody);
      await call('delete', `/social/planner/plans/${own}`);
      return [
        lifecycle.removeMany.mock.calls[0]?.[3],
        lifecycle.removePlan.mock.calls[0]?.[3],
      ];
    };
    levels('manager', { ai: true, media: true });
    context.accountRole = 'client_member';
    for (const [verbName, path] of deletes) {
      const refused = await call(verbName, path, batchBody);
      expect([path, refused.status, refused.body.code]).toEqual([
        path,
        403,
        'client_area_agency_content',
      ]);
    }
    for (const [verbName, path] of ownerOnly)
      expect([path, await passes(verbName, path)]).toEqual([path, false]);
    // The batch is refused item by item, by the lifecycle service.
    clientAuthored = true;
    expect(await restriction()).toEqual([
      { onlyClientAuthored: true },
      { onlyClientAuthored: true },
    ]);
    for (const [verbName, path] of [...deletes, batch])
      expect([path, await passes(verbName, path)]).toEqual([path, true]);
    levels('operator');
    for (const [verbName, path] of [...deletes, batch])
      expect([path, await passes(verbName, path)]).toEqual([path, false]);
    levels('manager');
    clientAuthored = false;
    context.accountRole = 'client_owner';
    for (const [verbName, path] of [...deletes, batch, ...ownerOnly])
      expect([path, await passes(verbName, path)]).toEqual([path, true]);
    expect(await restriction()).toEqual([
      { onlyClientAuthored: false },
      { onlyClientAuthored: false },
    ]);
  });

  it('F2: an Operator never writes to a plan or to a piece inside one', async () => {
    const planWrites = [
      ['patch', `/social/planner/plans/${own}`],
      ['post', `/social/planner/plans/${own}/archive`],
      ['post', `/social/planner/plans/${own}/content`],
      ['post', `/social/planner/ideas/${own}/convert`],
    ] as const;
    const pieceWrites = [
      ['patch', `/social/planner/content/${own}`],
      ['put', `/social/planner/content/${own}/destinations`],
      ['post', `/social/planner/content/${own}/duplicate`],
      ['post', `/social/planner/content/${own}/archive`],
      ['post', '/social/planner/content/batch/archive'],
    ] as const;
    const status = async (
      verbName: 'post' | 'patch' | 'put' | 'get',
      path: string,
    ) =>
      (await call(verbName, path, { contentIds: [own], planId: own })).status;
    levels('operator');
    // Standalone calendar pieces stay theirs; planning is read-only.
    for (const [verbName, path] of planWrites)
      expect([path, await status(verbName, path)]).toEqual([path, 403]);
    for (const [verbName, path] of pieceWrites)
      expect([path, (await status(verbName, path)) < 300]).toEqual([
        path,
        true,
      ]);
    inPlan = true;
    for (const [verbName, path] of pieceWrites)
      expect([path, await status(verbName, path)]).toEqual([path, 403]);
    expect(await status('get', `/social/planner/content/${own}`)).toBe(200);
    levels('manager');
    for (const [verbName, path] of [...planWrites, ...pieceWrites])
      expect([path, (await status(verbName, path)) < 300]).toEqual([
        path,
        true,
      ]);
  });

  it('F2: an authorless piece is not an Operator’s own, and a planned one takes no new media', async () => {
    levels('operator');
    authorless = true;
    expect((await call('patch', `/social/planner/content/${own}`)).status).toBe(
      404,
    );
    expect((await call('get', `/social/planner/content/${own}`)).status).toBe(
      200,
    );
    authorless = false;
    const version = () =>
      call('post', `/social/creative-studio/assets/${own}/versions`);
    expect((await version()).status).toBeLessThan(300);
    linkedPlanning = true;
    expect((await version()).status).toBe(403);
    levels('manager');
    expect((await version()).status).toBeLessThan(300);
  });

  it('F5: publishing takes a Manager or a Publicador; any Operator may send a piece', async () => {
    const tiktok = async () =>
      (
        await call(
          'get',
          `/social/organic/assets/${own}/tiktok/publish-options`,
        )
      ).status;
    const publishing = [
      '/social/publishing/publications',
      `/social/publishing/publications/${own}/publish-now`,
      `/social/publishing/publications/${own}/cancel`,
      `/social/publishing/publications/${own}/retry`,
    ];
    const send = `/social/planner/content/${own}/send-for-approval`;
    const refused = async (path: string) =>
      [401, 403, 404].includes((await call('post', path, batchBody)).status);

    levels('operator');
    for (const path of publishing)
      expect([path, await refused(path)]).toEqual([path, true]);
    expect(await refused(send)).toBe(false);
    expect(await tiktok()).toBe(403);
    // A colleague's piece and a planned one: sending edits nothing.
    authorless = true;
    inPlan = true;
    expect(await refused(send)).toBe(false);
    authorless = false;

    context.responsibilities = {
      financeiro: false,
      aprovador: false,
      publicador: true,
    };
    for (const path of publishing)
      expect([path, await refused(path)]).toEqual([path, false]);
    expect(await tiktok()).toBe(200);
    // Another company's account, and the agency's own route, stay closed.
    expect(
      (
        await call(
          'get',
          `/social/organic/assets/${foreign}/tiktok/publish-options`,
        )
      ).status,
    ).toBe(404);
    expect(
      (await call('get', `/social/organic/assets/${own}/tiktok/creator-info`))
        .status,
    ).toBe(401);
    levels('viewer');
    expect(await tiktok()).toBe(403);
    for (const path of [...publishing, send])
      expect([path, await refused(path)]).toEqual([path, true]);
  });

  it('keeps unexposed routes and a disabled bridge at 401', async () => {
    levels('manager', { ai: true, media: true });
    // Superseded by F2 (2026-11-24): Planner content delete and Studio asset
    // archive are exposed now; folder delete and empty trash stay out.
    expect(
      (await call('delete', `/social/creative-studio/folders/${own}`)).status,
    ).toBe(401);
    expect(
      (
        await call(
          'post',
          `/social/planner/content/${own}/revisions/${own}/send-for-approval`,
        )
      ).status,
    ).toBe(401);
    expect(
      (await call('post', `/social/campaigns/meta/boost/${own}/confirm`))
        .status,
    ).toBe(401);
    expect(
      (await call('post', '/social/creative-studio/trash/empty')).status,
    ).toBe(401);
    process.env.CLIENT_AREA_BRIDGE_ENABLED = 'false';
    expect((await call('get', '/social/planner/plans')).status).toBe(401);
  });

  it('confines resources to the membership company and an Operator to their own rows', async () => {
    expect(
      (await call('get', `/social/planner/content/${foreign}`)).status,
    ).toBe(404);
    // Batches (D-CA10-BE-3 fixed): one row of another company, or one foreign row for an Operator, denies it all.
    for (const contentIds of [
      [own, foreign],
      [own, alien],
    ])
      expect(
        (
          await call('post', '/social/planner/content/batch/archive', {
            contentIds,
          })
        ).status,
      ).toBe(404);
    expect(
      (
        await call('post', '/social/planner/content/batch/archive', {
          contentIds: [own],
        })
      ).status,
    ).toBe(201);
    // A list of ids in the body: one row of another company denies the call.
    expect(
      (
        await call('put', `/social/planner/content/${own}/references/order`, {
          referenceIds: [own, foreign],
        })
      ).status,
    ).toBe(404);
    expect(
      (await call('patch', `/social/planner/content/${alien}`, { title: 'x' }))
        .status,
    ).toBe(404);
    expect(
      (await call('patch', `/social/planner/content/${own}`, { title: 'x' }))
        .status,
    ).toBe(200);
    // Body ids that are not the company's are 404 even on the Operator's row.
    expect(
      (
        await call('patch', `/social/planner/content/${own}`, {
          campaignInstanceId: foreign,
        })
      ).status,
    ).toBe(404);
    // Creating is not authorship-bound; Manager-only creation is a 403.
    expect(
      (await call('post', '/social/planner/calendar/content', {})).status,
    ).toBe(201);
    expect(
      (await call('post', `/social/planner/plans/${own}/content`, {})).status,
    ).toBe(403);
    expect((await call('post', '/social/planner/plans', {})).status).toBe(403);
    levels('manager');
    expect(
      (await call('patch', `/social/planner/content/${alien}`, { title: 'x' }))
        .status,
    ).toBe(200);
    const [scope, , actor] = planner.updateContent.mock.calls.at(-1) as [
      Record<string, unknown>,
      string,
      string,
    ];
    expect(scope).toEqual({
      tenantId: tenant,
      workspaceId: workspace,
      agencyClientId: client,
      companyContextId: company,
    });
    expect(actor).toBe(user);
  });

  it('blocks client AI generation (AI-ECO-E2) and media spend without the toggle (D-13)', async () => {
    levels('manager');
    const generate = await call(
      'post',
      `/social/planner/plans/${own}/generate`,
      {},
    );
    expect(generate.status).toBe(403);
    expect(generate.body).toMatchObject({
      code: 'client_area_cost_action_disabled',
    });
    const image = await call(
      'post',
      '/social/creative-studio/generations/images',
      { prompt: 'x' },
    );
    expect(image.body).toMatchObject({
      code: 'client_area_cost_action_disabled',
    });
    for (const path of [
      '/social/campaigns/meta/actions/budget/preflight',
      `/social/campaigns/meta/actions/status/${own}/confirm`,
    ]) {
      const response = await call('post', path, { connectionId: own });
      expect([path, response.status, response.body.code]).toEqual([
        path,
        403,
        'client_area_cost_action_disabled',
      ]);
    }
    // Reads and ordinary writes are not cost actions.
    expect((await call('get', `/social/planner/plans/${own}`)).status).toBe(
      200,
    );
    expect(
      (await call('patch', `/social/planner/content/${own}`, {})).status,
    ).toBe(200);
    // AI-ECO-E2: not even with the company's AI-cost switch on.
    levels('manager', { ai: true });
    const withSwitch = await call(
      'post',
      `/social/planner/plans/${own}/generate`,
      {},
    );
    expect([withSwitch.status, withSwitch.body.code]).toEqual([
      403,
      'client_area_cost_action_disabled',
    ]);
    expect(
      (
        await call('post', '/social/campaigns/meta/actions/budget/preflight', {
          connectionId: own,
        })
      ).status,
    ).toBe(403);
  });

  it('answers 409 on writes while the Social product is being removed (D-15)', async () => {
    levels('manager');
    productStatus = 'removal_scheduled';
    const write = await call('patch', `/social/planner/content/${own}`, {});
    expect(write.status).toBe(409);
    expect(write.body).toMatchObject({
      code: 'company_product_removal_scheduled',
    });
    expect((await call('get', `/social/planner/content/${own}`)).status).toBe(
      200,
    );
  });

  it('projects responses without agency-internal fields and reads Production as the client actor', async () => {
    const response = await call('get', `/social/planner/content/${own}`);
    // F2: agency-created, so no author id; this Operator may not delete it.
    expect(response.body).toEqual({
      id: own,
      title: 'Post',
      createdById: null,
      createdByClient: false,
      canDelete: false,
      nested: { ok: 1 },
    });
    clientAuthored = true;
    const byClient = await call('get', `/social/planner/content/${own}`);
    expect(byClient.body).toMatchObject({
      createdById: user,
      canDelete: false,
    });
    levels('manager');
    const manager = await call('get', `/social/planner/content/${own}`);
    expect(manager.body).toMatchObject({ canDelete: true });
    levels('operator');
    await call('get', `/social/creative-studio/production/${own}`);
    const [ctx] = production.view.mock.calls.at(-1) as [{ role: string }];
    expect(ctx.role).toBe('client_area_actor');
  });

  describe('CA-AN1 Analytics module over the Social routes', () => {
    const analytics = socialRoutes().filter(
      (route) => route.exposed && route.module === 'analytics',
    );
    const access = (
      level: ClientAreaAccessLevel | null,
      role: 'client_owner' | 'client_member' = 'client_member',
      products: ('leadflow' | 'social')[] = ['leadflow', 'social'],
    ) => {
      context.role = role;
      context.accountRole = role;
      context.memberAccess = resolveMemberAccess(
        role,
        { analytics: true },
        level ? { analytics: level } : {},
      );
      context.analyticsProducts = products;
    };
    const query = (id = own) =>
      `connectionId=${id}&assetId=${id}&paidConnectionId=${id}&organicAssetId=${id}&publicationIds=${own},${id}&propertyId=${id === own || id === alien ? GA4_OWN : GA4_FOREIGN}`;
    const target = (route: { verb: string; path: string }, id = own) =>
      route.verb === 'GET'
        ? `${fill(route.path, id)}?${query(id)}`
        : fill(route.path, id);
    const isRead = (route: { verb: string; path: string }) =>
      route.verb === 'GET' || /\/reports\/(preview|pdf)$/.test(route.path);
    // AN-CRM (owner decision, 2026-11-20): "Leads e vendas" is the Owner's.
    const ownerOnlyRead = (route: { verb: string; path: string }) =>
      route.verb === 'GET' && route.path === '/social/analytics/crm-leads';
    // Through the guards: the handler may still answer 404 on its own (an ad
    // without a thumbnail), so only the evaluator's 404 counts as refusal.
    const passed = ({ status, body }: { status: number; body: unknown }) =>
      ![401, 403].includes(status) &&
      !(
        status === 404 &&
        (body as { message?: string })?.message === 'Resource is not available.'
      );

    it('refuses a Viewer on every Analytics route (D-AN-13)', async () => {
      // +4 (AR-2): public report links.
      expect(analytics).toHaveLength(40);
      access('viewer');
      expect(context.memberAccess!.analytics).toMatchObject({
        available: false,
        reason: 'level_not_allowed',
      });
      for (const route of analytics) {
        const at = `${route.verb} ${route.path}`;
        const { status } = await call(verb(route), target(route));
        expect([at, status]).toEqual([at, 403]);
      }
    });

    it('lets Operator and a non-Owner Manager read, export and write dashboards (D-AR-11)', async () => {
      for (const level of ['operator', 'manager'] as const) {
        access(level);
        for (const route of analytics) {
          const at = `${level} ${route.verb} ${route.path}`;
          const response = await call(verb(route), target(route));
          if (ownerOnlyRead(route))
            expect([at, response.status]).toEqual([at, 403]);
          else expect([at, passed(response)]).toEqual([at, true]);
        }
      }
    });

    it('lets the Owner through on every Analytics route', async () => {
      access(null, 'client_owner');
      for (const route of analytics) {
        const at = `${route.verb} ${route.path}`;
        const response = await call(verb(route), target(route));
        expect([at, passed(response)]).toEqual([at, true]);
      }
    });

    it('answers 404 for another company and for foreign ids', async () => {
      access(null, 'client_owner');
      for (const route of analytics) {
        const at = `${route.verb} ${route.path}`;
        expect([
          at,
          (await call(verb(route), target(route), {}, randomUUID())).status,
        ]).toEqual([at, 404]);
        const names =
          route.path.includes('/:') ||
          (route.verb === 'GET' &&
            !/\/(connections|assets|dashboards|reports|properties)$/.test(
              route.path,
            ));
        if (names)
          expect([
            at,
            (await call(verb(route), target(route, foreign))).status,
          ]).toEqual([at, 404]);
      }
      expect(
        (
          await call('post', '/social/analytics/reports/pdf', {
            dashboardId: foreign,
          })
        ).status,
      ).toBe(404);
    });

    it("hides another Owner's private dashboard (D-AN-14)", async () => {
      access(null, 'client_owner');
      for (const verbName of ['patch', 'delete'] as const) {
        expect(
          (await call(verbName, `/social/analytics/dashboards/${otherOwned}`))
            .status,
        ).toBe(404);
        expect(
          passed(await call(verbName, `/social/analytics/dashboards/${own}`)),
        ).toBe(true);
      }
      expect(
        (
          await call('post', '/social/analytics/reports/preview', {
            dashboardId: otherOwned,
          })
        ).status,
      ).toBe(404);
    });

    it('refuses the Social routes when Social is not active for the company', async () => {
      access('operator', 'client_member', ['leadflow']);
      for (const route of analytics.filter(isRead))
        expect([
          route.path,
          (await call(verb(route), target(route))).status,
        ]).toEqual([route.path, 403]);
    });

    it('serves a read shared with Campaigns through either module, and neither is 403', async () => {
      const path = '/social/analytics/connections';
      context.memberAccess = resolveMemberAccess(
        'client_member',
        { social_campaigns: true },
        { social_campaigns: 'viewer' },
      );
      context.analyticsProducts = [];
      expect(passed(await call('get', path))).toBe(true);
      access('operator');
      expect(passed(await call('get', path))).toBe(true);
      context.memberAccess = resolveMemberAccess('client_member', {}, {});
      expect((await call('get', path)).status).toBe(403);
    });
  });
});

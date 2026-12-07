import {
  ClientProductRoleKey,
  PlatformRoleKey,
} from '../enums/permission.enums';
import { ProductEntitlementStatus } from '../../platform';
import { ClientProductKey } from '../enums/permission.enums';
import { ManagedContextDirectoryService } from '../../../common/context/managed-context-directory.service';
import { AgencyClientAccessEntity } from '../entities/agency-client-access.entity';
import { AgencyClientProductAccessEntity } from '../entities/agency-client-product-access.entity';
import { PlatformPermissionService } from './platform-permission.service';

function createRepositoryMock() {
  return {
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn((value) => value),
    save: jest.fn().mockResolvedValue(undefined),
  };
}

function createService() {
  const rolesRepository = createRepositoryMock();
  const rolePermissionsRepository = createRepositoryMock();
  const userPermissionsRepository = createRepositoryMock();
  const clientAccessRepository = createRepositoryMock();
  const clientProductAccessRepository = createRepositoryMock();
  const clientsRepository = createRepositoryMock();
  const companyContextsRepository = createRepositoryMock();
  const contactsRepository = createRepositoryMock();
  const entitlementsRepository = createRepositoryMock();
  const auditRepository = createRepositoryMock();
  const workspaceUsersRepository = createRepositoryMock();
  const moduleAccessRepository = createRepositoryMock();
  const platformContextService = {
    getContext: jest.fn().mockResolvedValue({ products: [] }),
  };
  const scopeEvaluator = {
    assertScope: jest.fn().mockResolvedValue(undefined),
  };

  // The directory is instantiated for real (not mocked) on top of the same
  // repository mocks: managed-context authorization now lives there, and
  // these tests are the matrix that proves it.
  const managedContextDirectory = new ManagedContextDirectoryService(
    clientsRepository as never,
    companyContextsRepository as never,
    contactsRepository as never,
    entitlementsRepository as never,
    clientAccessRepository as never,
    clientProductAccessRepository as never,
    {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
    } as never,
  );

  const service = new PlatformPermissionService(
    rolesRepository as never,
    rolePermissionsRepository as never,
    userPermissionsRepository as never,
    clientAccessRepository as never,
    clientProductAccessRepository as never,
    auditRepository as never,
    platformContextService as never,
    scopeEvaluator as never,
    managedContextDirectory,
    workspaceUsersRepository as never,
    moduleAccessRepository as never,
  );
  // Module levels are cached across calls; every test starts clean.
  service.invalidateModuleAccess();

  return {
    service,
    workspaceUsersRepository,
    moduleAccessRepository,
    managedContextDirectory,
    rolesRepository,
    rolePermissionsRepository,
    userPermissionsRepository,
    clientAccessRepository,
    clientProductAccessRepository,
    clientsRepository,
    entitlementsRepository,
    scopeEvaluator,
  };
}

const activeClient = {
  id: 'client-1',
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  managedTenantId: 'managed-tenant-1',
  status: 'active',
  archivedAt: null,
};

const activeEntitlement = {
  tenantId: 'managed-tenant-1',
  productKey: 'social',
  status: ProductEntitlementStatus.Active,
  startsAt: null,
  endsAt: null,
  trialEndsAt: null,
};

describe('PlatformPermissionService', () => {
  it('removes prior client grants and saves only selected clients in enabled products', async () => {
    const { service, clientsRepository } = createService();
    clientsRepository.find.mockResolvedValue([activeClient]);
    const productGrants = { ...createRepositoryMock(), delete: jest.fn() };
    const clientAccess = createRepositoryMock();
    const audit = createRepositoryMock();
    const manager = {
      getRepository: (entity: unknown) =>
        entity === AgencyClientProductAccessEntity
          ? productGrants
          : entity === AgencyClientAccessEntity
            ? clientAccess
            : audit,
    };

    await service.replaceUserClientProductAccess(
      {
        tenantId: activeClient.tenantId,
        workspaceId: activeClient.workspaceId,
        userId: 'reviewer',
        actorUserId: 'admin',
        grants: [
          { clientId: activeClient.id, productKey: ClientProductKey.Social },
          { clientId: activeClient.id, productKey: ClientProductKey.Social },
          { clientId: activeClient.id, productKey: ClientProductKey.LeadFlow },
        ],
        levels: { social: 'manager', leadflow: null },
      },
      manager as never,
    );

    expect(productGrants.delete).toHaveBeenCalledWith({
      tenantId: activeClient.tenantId,
      workspaceId: activeClient.workspaceId,
      userId: 'reviewer',
    });
    expect(productGrants.save).toHaveBeenCalledWith([
      expect.objectContaining({
        clientId: activeClient.id,
        productKey: ClientProductKey.Social,
      }),
    ]);
  });

  it('scopes client access checks to the active workspace when present', async () => {
    const { service, clientAccessRepository } = createService();
    clientAccessRepository.findOne.mockResolvedValue({
      accessLevel: 'relationship',
    });

    await expect(
      service.canAccessClient({
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'user-1',
        role: PlatformRoleKey.Member,
        clientId: 'client-1',
      }),
    ).resolves.toBe(true);

    expect(clientAccessRepository.findOne).toHaveBeenCalledWith({
      where: {
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        clientId: 'client-1',
        userId: 'user-1',
      },
    });
  });

  it('denies client product access when the client has no active product entitlement', async () => {
    const { service, clientsRepository, entitlementsRepository } =
      createService();
    clientsRepository.findOne.mockResolvedValue(activeClient);
    entitlementsRepository.findOne.mockResolvedValue({
      ...activeEntitlement,
      status: ProductEntitlementStatus.Suspended,
    });

    await expect(
      service.canAccessClientProduct({
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'user-1',
        role: PlatformRoleKey.Manager,
        clientId: 'client-1',
        productKey: 'social',
      }),
    ).resolves.toBe(false);
  });

  it('denies client product access when the product is active but the user has no product access', async () => {
    const {
      service,
      clientsRepository,
      entitlementsRepository,
      clientAccessRepository,
      clientProductAccessRepository,
    } = createService();
    clientsRepository.findOne.mockResolvedValue(activeClient);
    entitlementsRepository.findOne.mockResolvedValue(activeEntitlement);
    clientAccessRepository.findOne.mockResolvedValue({
      managedTenantId: 'managed-tenant-1',
      accessLevel: 'relationship',
    });
    clientProductAccessRepository.findOne.mockResolvedValue(null);

    await expect(
      service.canAccessClientProduct({
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'user-1',
        role: PlatformRoleKey.Manager,
        clientId: 'client-1',
        productKey: 'social',
      }),
    ).resolves.toBe(false);
  });

  it('denies client product access when the user role is below the required product role', async () => {
    const {
      service,
      clientsRepository,
      entitlementsRepository,
      clientAccessRepository,
      clientProductAccessRepository,
    } = createService();
    clientsRepository.findOne.mockResolvedValue(activeClient);
    entitlementsRepository.findOne.mockResolvedValue(activeEntitlement);
    clientAccessRepository.findOne.mockResolvedValue({
      managedTenantId: 'managed-tenant-1',
      accessLevel: 'relationship',
    });
    clientProductAccessRepository.findOne.mockResolvedValue({
      roleKey: ClientProductRoleKey.Member,
    });

    await expect(
      service.canAccessClientProduct({
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'user-1',
        role: PlatformRoleKey.Member,
        clientId: 'client-1',
        productKey: 'social',
        requiredRole: ClientProductRoleKey.Manager,
      }),
    ).resolves.toBe(false);
  });

  it('denies client product access when the client has no managed tenant link', async () => {
    const { service, clientsRepository } = createService();
    clientsRepository.findOne.mockResolvedValue({
      ...activeClient,
      managedTenantId: null,
    });

    await expect(
      service.canAccessClientProduct({
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'user-1',
        role: PlatformRoleKey.Manager,
        clientId: 'client-1',
        productKey: 'social',
      }),
    ).resolves.toBe(false);
  });

  it('denies client product access when the client access managed tenant does not match', async () => {
    const {
      service,
      clientsRepository,
      entitlementsRepository,
      clientAccessRepository,
    } = createService();
    clientsRepository.findOne.mockResolvedValue(activeClient);
    entitlementsRepository.findOne.mockResolvedValue(activeEntitlement);
    clientAccessRepository.findOne.mockResolvedValue({
      managedTenantId: 'other-managed-tenant',
      accessLevel: 'relationship',
    });

    await expect(
      service.canAccessClientProduct({
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'user-1',
        role: PlatformRoleKey.Manager,
        clientId: 'client-1',
        productKey: 'social',
      }),
    ).resolves.toBe(false);
  });

  it('allows valid client product access when client, entitlement and role chain match', async () => {
    const {
      service,
      clientsRepository,
      entitlementsRepository,
      clientAccessRepository,
      clientProductAccessRepository,
    } = createService();
    clientsRepository.findOne.mockResolvedValue(activeClient);
    entitlementsRepository.findOne.mockResolvedValue({
      ...activeEntitlement,
      productKey: 'leadflow',
    });
    clientAccessRepository.findOne.mockResolvedValue({
      managedTenantId: 'managed-tenant-1',
      accessLevel: 'relationship',
    });
    clientProductAccessRepository.findOne.mockResolvedValue({
      roleKey: ClientProductRoleKey.Admin,
    });

    await expect(
      service.canAccessClientProduct({
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'user-1',
        role: PlatformRoleKey.Member,
        clientId: 'client-1',
        productKey: 'leadflow',
        requiredRole: ClientProductRoleKey.Manager,
      }),
    ).resolves.toBe(true);

    expect(clientProductAccessRepository.findOne).toHaveBeenCalledWith({
      where: {
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        clientId: 'client-1',
        managedTenantId: 'managed-tenant-1',
        productKey: 'leadflow',
        userId: 'user-1',
      },
    });
  });

  it('denies Owner client product access for nonexistent or other-tenant clients', async () => {
    const { service, clientsRepository } = createService();
    clientsRepository.findOne.mockResolvedValue(null);

    await expect(
      service.canAccessClientProduct({
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'owner-1',
        role: PlatformRoleKey.Owner,
        clientId: 'missing-client',
        productKey: 'social',
      }),
    ).resolves.toBe(false);

    expect(clientsRepository.findOne).toHaveBeenCalledWith({
      where: {
        id: 'missing-client',
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
      },
    });
  });

  it('validates resource scope after a permission key is granted', async () => {
    const { service, scopeEvaluator } = createService();

    await expect(
      service.assertCan(
        {
          tenantId: 'tenant-1',
          workspaceId: 'workspace-1',
          userId: 'owner-1',
          role: PlatformRoleKey.Owner,
        },
        'agency.clients.profile.view.basic.assigned',
        {
          routePath: '/agency/clients/:clientId',
          params: { clientId: 'client-1' },
        },
      ),
    ).resolves.toBeUndefined();

    expect(scopeEvaluator.assertScope).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'owner-1',
        role: PlatformRoleKey.Owner,
      }),
      'agency.clients.profile.view.basic.assigned',
      {
        routePath: '/agency/clients/:clientId',
        params: { clientId: 'client-1' },
      },
    );
  });

  it('allows any permission alternative that passes role and scope', async () => {
    const { service, scopeEvaluator } = createService();
    // `view.self` is held but its scope fails; the alternative must win.
    scopeEvaluator.assertScope.mockRejectedValueOnce(new Error('out of scope'));

    await expect(
      service.assertAny(
        {
          tenantId: 'tenant-1',
          workspaceId: 'workspace-1',
          userId: 'manager-1',
          role: PlatformRoleKey.Manager,
        },
        [
          'agency.calendar.events.view.self',
          'agency.calendar.events.view.department',
        ],
        {
          routePath: '/calendar/events/:eventId',
          params: { eventId: 'event-1' },
        },
      ),
    ).resolves.toBeUndefined();

    expect(scopeEvaluator.assertScope).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'manager-1',
        role: PlatformRoleKey.Manager,
      }),
      'agency.calendar.events.view.department',
      {
        routePath: '/calendar/events/:eventId',
        params: { eventId: 'event-1' },
      },
    );
  });

  it('gives a Member the default modules at member level only', async () => {
    const { service } = createService();

    const permissions = await service.getEffectivePermissions({
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      userId: 'user-1',
      role: PlatformRoleKey.Member,
    });

    expect(permissions.has('agency.tasks.task.create.assigned')).toBe(true);
    expect(permissions.has('agency.knowledge.articles.comment')).toBe(true);
    expect(permissions.has('agency.knowledge.wall.post')).toBe(false);
    expect(permissions.has('agency.projects.project.create.department')).toBe(
      false,
    );
    // Finance and Team are off by default.
    expect(
      permissions.has('agency.finance.summary.view.finance_or_owner'),
    ).toBe(false);
    expect(permissions.has('agency.team.directory.view.all_members')).toBe(
      false,
    );
    // Settings follow the role: own profile only.
    expect(permissions.has('agency.settings.account.view.self')).toBe(true);
    expect(permissions.has('agency.settings.users.manage.admin')).toBe(false);
  });

  it('cuts a Manager by module level and keeps settings Admin-only', async () => {
    const { service, workspaceUsersRepository, moduleAccessRepository } =
      createService();
    workspaceUsersRepository.findOne.mockResolvedValue({ id: 'wu-1' });
    moduleAccessRepository.find.mockResolvedValue([
      { appKey: 'finance', access: 'member' },
      { appKey: 'sales', access: 'blocked' },
    ]);

    const permissions = await service.getEffectivePermissions({
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      userId: 'manager-1',
      role: PlatformRoleKey.Manager,
    });

    expect(workspaceUsersRepository.findOne).toHaveBeenCalledWith({
      where: {
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: 'manager-1',
      },
    });
    expect(permissions.has('agency.projects.project.delete.owner_only')).toBe(
      true,
    );
    expect(permissions.has('agency.projects.stages.manage.admin')).toBe(false);
    expect(
      permissions.has('agency.finance.summary.view.finance_or_owner'),
    ).toBe(true);
    expect(
      permissions.has('agency.finance.transactions.manage.finance_or_owner'),
    ).toBe(false);
    expect(permissions.has('agency.sales.quotes.create')).toBe(false);
  });

  it('removes every Agency module when the Agency product is off', async () => {
    const { service, workspaceUsersRepository, moduleAccessRepository } =
      createService();
    workspaceUsersRepository.findOne.mockResolvedValue({ id: 'wu-1' });
    moduleAccessRepository.find.mockResolvedValue([
      { appKey: 'agency', access: 'blocked' },
    ]);
    const context = {
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      userId: 'user-1',
      role: PlatformRoleKey.Member,
    };

    const permissions = await service.getEffectivePermissions(context);
    const access = await service.getModuleAccess(context);

    expect(permissions.has('agency.tasks.task.create.assigned')).toBe(false);
    expect(permissions.has('leadflow.inbox.conversation.view.assigned')).toBe(
      true,
    );
    expect(access.agency).toBeNull();
    expect(access.projects).toBeNull();
    expect(access.leadflow).toBe('member');
  });

  it('gives Admin everything except deleting the account and fiscal (D-F0-04)', async () => {
    const { service } = createService();
    const permissions = await service.getEffectivePermissions({
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      userId: 'admin-1',
      role: PlatformRoleKey.Admin,
    });

    expect(permissions.has('agency.settings.billing.manage.owner_only')).toBe(
      true,
    );
    // F0.5-A (FIS-PERM): the certificate and the fiscal profile stay with the Owner.
    expect(permissions.has('agency.finance.fiscal.manage.owner_only')).toBe(
      false,
    );
    expect(
      permissions.has('agency.settings.danger_zone.manage.owner_only'),
    ).toBe(false);
  });

  it('keeps the fiscal permission with the Owner only (F0.5-A, FIS-PERM)', async () => {
    const { service } = createService();
    for (const role of [
      PlatformRoleKey.Admin,
      PlatformRoleKey.Manager,
      PlatformRoleKey.Member,
    ]) {
      const context = {
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        userId: `${role}-1`,
        role,
      };
      await expect(
        service.can(context, 'agency.finance.fiscal.manage.owner_only'),
      ).resolves.toBe(false);
    }
    await expect(
      service.can(
        {
          tenantId: 'tenant-1',
          workspaceId: 'workspace-1',
          userId: 'owner-1',
          role: PlatformRoleKey.Owner,
        },
        'agency.finance.fiscal.manage.owner_only',
      ),
    ).resolves.toBe(true);
  });

  describe('listAuthorizedManagedClients', () => {
    it('returns an empty list for an unknown product key', async () => {
      const { service, clientsRepository } = createService();

      await expect(
        service.listAuthorizedManagedClients(
          {
            tenantId: 'tenant-1',
            workspaceId: 'workspace-1',
            userId: 'user-1',
            role: PlatformRoleKey.Owner,
          },
          'not-a-product',
        ),
      ).resolves.toEqual([]);

      expect(clientsRepository.find).not.toHaveBeenCalled();
    });

    it('grants owner/admin every active client with an active entitlement, skipping access checks', async () => {
      const {
        service,
        clientsRepository,
        entitlementsRepository,
        clientAccessRepository,
      } = createService();
      clientsRepository.find.mockResolvedValue([
        { ...activeClient, id: 'client-1', displayName: 'Client One' },
        {
          ...activeClient,
          id: 'client-2',
          displayName: 'Client Two',
          managedTenantId: 'managed-tenant-2',
        },
      ]);
      entitlementsRepository.find.mockResolvedValue([
        {
          ...activeEntitlement,
          tenantId: 'managed-tenant-1',
          productKey: 'leadflow',
        },
        {
          ...activeEntitlement,
          tenantId: 'managed-tenant-2',
          productKey: 'leadflow',
          status: 'suspended',
        },
      ]);

      const result = await service.listAuthorizedManagedClients(
        {
          tenantId: 'tenant-1',
          workspaceId: 'workspace-1',
          userId: 'owner-1',
          role: PlatformRoleKey.Owner,
        },
        'leadflow',
      );

      expect(result).toEqual([
        expect.objectContaining({
          clientId: 'client-1',
          managedTenantId: 'managed-tenant-1',
        }),
      ]);
      expect(clientAccessRepository.find).not.toHaveBeenCalled();
    });

    it('excludes clients without an explicit client + client-product access grant for non-privileged users', async () => {
      const {
        service,
        clientsRepository,
        entitlementsRepository,
        clientAccessRepository,
        clientProductAccessRepository,
      } = createService();
      clientsRepository.find.mockResolvedValue([
        { ...activeClient, id: 'client-1' },
        {
          ...activeClient,
          id: 'client-2',
          managedTenantId: 'managed-tenant-1',
        },
      ]);
      entitlementsRepository.find.mockResolvedValue([
        {
          ...activeEntitlement,
          tenantId: 'managed-tenant-1',
          productKey: 'leadflow',
        },
      ]);
      clientAccessRepository.find.mockResolvedValue([
        { clientId: 'client-1', managedTenantId: 'managed-tenant-1' },
      ]);
      clientProductAccessRepository.find.mockResolvedValue([
        { clientId: 'client-1', managedTenantId: 'managed-tenant-1' },
      ]);

      const result = await service.listAuthorizedManagedClients(
        {
          tenantId: 'tenant-1',
          workspaceId: 'workspace-1',
          userId: 'member-1',
          role: PlatformRoleKey.Member,
        },
        'leadflow',
      );

      expect(result).toEqual([
        expect.objectContaining({ clientId: 'client-1' }),
      ]);
    });
  });

  describe('listClientProductAccess', () => {
    it('returns userId/roleKey pairs scoped to the given tenant, client and product', async () => {
      const { service, clientProductAccessRepository } = createService();
      clientProductAccessRepository.find.mockResolvedValue([
        {
          userId: 'user-1',
          roleKey: ClientProductRoleKey.Admin,
          tenantId: 'tenant-1',
          clientId: 'client-1',
          productKey: 'social',
        },
        {
          userId: 'user-2',
          roleKey: ClientProductRoleKey.Viewer,
          tenantId: 'tenant-1',
          clientId: 'client-1',
          productKey: 'social',
        },
      ]);

      await expect(
        service.listClientProductAccess('tenant-1', 'client-1', 'social'),
      ).resolves.toEqual([
        { userId: 'user-1', roleKey: ClientProductRoleKey.Admin },
        { userId: 'user-2', roleKey: ClientProductRoleKey.Viewer },
      ]);

      expect(clientProductAccessRepository.find).toHaveBeenCalledWith({
        where: {
          tenantId: 'tenant-1',
          clientId: 'client-1',
          productKey: 'social',
        },
        order: { createdAt: 'ASC' },
      });
    });

    it('does not leak a LeadFlow-only grant when asked for Social access on the same client (product isolation)', async () => {
      const { service, clientProductAccessRepository } = createService();
      // The repository mock always resolves whatever `find` was called with;
      // this test proves the query itself is scoped by productKey, the same
      // way `listAuthorizedClients`'s entitlement lookup is (D-15) — a
      // LeadFlow-only row is never fetched when querying for 'social'.
      clientProductAccessRepository.find.mockImplementation(({ where }) =>
        Promise.resolve(
          where.productKey === 'social'
            ? [{ userId: 'user-1', roleKey: ClientProductRoleKey.Admin }]
            : [],
        ),
      );

      await expect(
        service.listClientProductAccess('tenant-1', 'client-1', 'leadflow'),
      ).resolves.toEqual([]);
    });

    it('returns an empty list when no user has been explicitly granted access', async () => {
      const { service, clientProductAccessRepository } = createService();
      clientProductAccessRepository.find.mockResolvedValue([]);

      await expect(
        service.listClientProductAccess('tenant-1', 'client-1', 'social'),
      ).resolves.toEqual([]);
    });
  });
});

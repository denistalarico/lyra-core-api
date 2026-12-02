import { HttpStatus } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { DEFAULT_ROLE_PERMISSION_MATRIX } from '../../permissions/catalog/role-permission-matrix.catalog';
import { PlatformRoleKey } from '../../permissions/enums/permission.enums';
import * as purge from './client-data-purge';
import { ClientDataPurgeService } from './client-data-purge.service';

const ctx = { tenantId: 'tenant-1', workspaceId: 'workspace-1', userId: 'u-1' };

function setup(client: Record<string, unknown> | null) {
  const repository = {
    findOne: jest.fn().mockResolvedValue(client),
    find: jest.fn().mockResolvedValue([]),
  };
  const db = {
    getRepository: jest.fn().mockReturnValue(repository),
    transaction: jest.fn((run: (manager: unknown) => unknown) => run({})),
  } as unknown as DataSource;
  const companyProducts = { archive: jest.fn().mockResolvedValue({}) };
  const files = { deleteObject: jest.fn().mockResolvedValue(undefined) };
  const service = new ClientDataPurgeService(
    db,
    companyProducts as never,
    files as never,
  );
  return { service, companyProducts, files };
}

const report: purge.ClientPurgeReport = {
  deletedRows: { agency_clients: 1 },
  unlinkedRows: {},
  storagePaths: ['a/one.webp', 'a/two.webp'],
  deletedContacts: 0,
  deletedIdentities: 0,
  deletedManagedTenant: false,
  retainedIntelligenceContexts: 0,
};

describe('ClientDataPurgeService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('archives an active client first (no offboarding), purges and removes its files', async () => {
    const { service, companyProducts, files } = setup({
      id: 'client-1',
      archivedAt: null,
      managedTenantId: null,
    });
    const run = jest
      .spyOn(purge, 'purgeAgencyClientData')
      .mockResolvedValue(report);

    await expect(service.deletePermanently(ctx, 'client-1')).resolves.toEqual({
      deleted: true,
      retainedIntelligenceCompanies: 0,
      removedFiles: 2,
    });
    expect(companyProducts.archive).toHaveBeenCalledWith(
      ctx,
      'client-1',
      'immediate',
    );
    expect(run).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        clientId: 'client-1',
        tenantId: 'tenant-1',
        retainedIntelligenceContextIds: [],
      }),
    );
    expect(files.deleteObject).toHaveBeenCalledTimes(2);
  });

  it('does not archive again an archived client', async () => {
    const { service, companyProducts } = setup({
      id: 'client-1',
      archivedAt: new Date(),
      managedTenantId: null,
    });
    jest.spyOn(purge, 'purgeAgencyClientData').mockResolvedValue(report);
    await service.deletePermanently(ctx, 'client-1');
    expect(companyProducts.archive).not.toHaveBeenCalled();
  });

  it('answers 409 and deletes nothing when a dependent row belongs to another scope', async () => {
    const { service, files } = setup({
      id: 'client-1',
      archivedAt: new Date(),
      managedTenantId: null,
    });
    jest
      .spyOn(purge, 'purgeAgencyClientData')
      .mockRejectedValue(new purge.ClientPurgeScopeError('inbox_channels', 1));
    await expect(
      service.deletePermanently(ctx, 'client-1'),
    ).rejects.toMatchObject({
      status: HttpStatus.CONFLICT,
      response: { code: 'client_purge_out_of_scope', table: 'inbox_channels' },
    });
    expect(files.deleteObject).not.toHaveBeenCalled();
  });

  it('answers 404 for a client outside the workspace', async () => {
    const { service } = setup(null);
    await expect(
      service.deletePermanently(ctx, 'client-1'),
    ).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });
  });

  it('refuses ids that are not UUIDs before building any SQL', async () => {
    const manager = { query: jest.fn().mockResolvedValue([]) };
    await expect(
      purge.purgeAgencyClientData(manager as never, {
        tenantId: "x' OR '1'='1",
        workspaceId: 'w',
        clientId: 'c',
        managedTenantId: null,
        retainedIntelligenceContextIds: [],
      }),
    ).rejects.toThrow('client_purge_invalid_uuid');
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('permanent deletion belongs to the agency Owner alone', () => {
    const key = 'agency.clients.profile.delete.owner_only';
    expect(DEFAULT_ROLE_PERMISSION_MATRIX[PlatformRoleKey.Owner]).toContain(
      key,
    );
    for (const role of [
      PlatformRoleKey.Admin,
      PlatformRoleKey.Manager,
      PlatformRoleKey.Member,
    ])
      expect(DEFAULT_ROLE_PERMISSION_MATRIX[role]).not.toContain(key);
  });
});

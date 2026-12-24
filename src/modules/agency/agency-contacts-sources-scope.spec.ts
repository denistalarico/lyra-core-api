import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { RequestContext } from '../../common/context/request-context.interface';
import type { AgencyContactSourceEntity } from './entities/agency-contact-details.entities';
import { CLIENT_AREA_ACTOR_ROLE } from '../client-area/client-area.types';
import { AgencyContactsService } from './agency-contacts.service';

/**
 * Offline: custom contact/lead origins are exclusive to the client that owns
 * them; system origins are shared. An in-memory repository stands in for
 * `agency_contact_sources`.
 */
const TENANT = '00000000-0000-4000-8000-000000000001';
const WORKSPACE = '00000000-0000-4000-8000-000000000002';
const CLIENT_A = '00000000-0000-4000-8000-00000000000a';
const CLIENT_B = '00000000-0000-4000-8000-00000000000b';
const COMPANY = '00000000-0000-4000-8000-0000000000c1';

function clientCtx(clientId: string) {
  return {
    tenantId: TENANT,
    workspaceId: WORKSPACE,
    userId: 'user-1',
    managedContext: {
      productKey: 'leadflow',
      operatingMode: 'client',
      clientId,
      companyContextId: COMPANY,
      managedTenantId: null,
      companyName: 'Acme',
    },
  } as unknown as RequestContext;
}
const agencyCtx = {
  tenantId: TENANT,
  workspaceId: WORKSPACE,
  userId: 'user-1',
} as unknown as RequestContext;

/** Minimal TypeORM `where` matcher: equality, IsNull() and an OR list. */
function matches(item: Record<string, unknown>, where: Record<string, unknown>) {
  return Object.entries(where).every(([key, value]) => {
    const actual = item[key];
    if (value && typeof value === 'object' && '_type' in value)
      return actual === null || actual === undefined; // IsNull()
    return actual === value;
  });
}

function setup() {
  const store: AgencyContactSourceEntity[] = [];
  let seq = 0;
  const all = (where: unknown) =>
    (Array.isArray(where) ? where : [where]) as Record<string, unknown>[];
  const repo = {
    find: jest.fn((options: { where: unknown }) =>
      Promise.resolve(
        store.filter((item) =>
          all(options.where).some((w) =>
            matches(item as unknown as Record<string, unknown>, w),
          ),
        ),
      ),
    ),
    findOne: jest.fn((options: { where: unknown }) =>
      Promise.resolve(
        store.find((item) =>
          all(options.where).some((w) =>
            matches(item as unknown as Record<string, unknown>, w),
          ),
        ) ?? null,
      ),
    ),
    create: jest.fn((value: Partial<AgencyContactSourceEntity>) => ({
      agencyClientId: null,
      ...value,
    })),
    save: jest.fn((value: AgencyContactSourceEntity) => {
      if (!value.id) {
        seq += 1;
        value.id = `20000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
        store.push(value);
      }
      return Promise.resolve(value);
    }),
    delete: jest.fn((where: { id: string }) => {
      const index = store.findIndex((item) => item.id === where.id);
      if (index >= 0) store.splice(index, 1);
      return Promise.resolve({});
    }),
  };
  const none = {} as never;
  const service = new AgencyContactsService(
    none, // dataSource
    none, // contactsRepo
    none, // listsRepo
    none, // listMembersRepo
    none, // methodsRepo
    none, // addressesRepo
    none, // tagsRepo
    none, // segmentsRepo
    none, // tagAssignmentsRepo
    none, // companyLinksRepo
    none, // profilesRepo
    none, // identificationTypesRepo
    repo as never, // contactSourcesRepo
    none, // banksRepo
    none, // bankAccountsRepo
    none, // filesService
  );
  return { service, store, repo };
}

describe('contact sources scope (custom origins per client)', () => {
  it('a client sees system origins plus only its own custom ones', async () => {
    const { service } = setup();
    await service.createContactSource(clientCtx(CLIENT_A), {
      name: 'Feira',
      code: 'feira',
    });
    await service.createContactSource(clientCtx(CLIENT_B), {
      name: 'Parceiro B',
      code: 'parceiro',
    });
    await service.createContactSource(agencyCtx, {
      name: 'Agência',
      code: 'agencia',
    });

    const a = (await service.listContactSources(clientCtx(CLIENT_A))).map(
      (item) => item.code,
    );
    expect(a).toContain('manual'); // system, shared
    expect(a).toContain('FEIRA');
    expect(a).not.toContain('PARCEIRO');
    expect(a).not.toContain('AGENCIA');

    const agency = (await service.listContactSources(agencyCtx)).map(
      (item) => item.code,
    );
    expect(agency).toContain('AGENCIA');
    expect(agency).not.toContain('FEIRA');
    expect(agency).not.toContain('PARCEIRO');
  });

  it('two clients may reuse the same custom code, but nobody shadows a system origin', async () => {
    const { service } = setup();
    await service.createContactSource(clientCtx(CLIENT_A), {
      name: 'Feira',
      code: 'feira',
    });
    await expect(
      service.createContactSource(clientCtx(CLIENT_B), {
        name: 'Feira B',
        code: 'feira',
      }),
    ).resolves.toMatchObject({ agencyClientId: CLIENT_B });
    await expect(
      service.createContactSource(clientCtx(CLIENT_A), {
        name: 'Feira de novo',
        code: 'Feira',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      service.createContactSource(clientCtx(CLIENT_A), {
        name: 'WhatsApp',
        code: 'WhatsApp',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('a client edits and deletes only its own origins', async () => {
    const { service } = setup();
    const own = await service.createContactSource(clientCtx(CLIENT_A), {
      name: 'Feira',
      code: 'feira',
    });
    const [system] = (
      await service.listContactSources(clientCtx(CLIENT_A))
    ).filter((item) => item.isSystem);

    await expect(
      service.updateContactSource(clientCtx(CLIENT_B), own.id, {
        name: 'Hack',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.deleteContactSource(clientCtx(CLIENT_B), own.id),
    ).rejects.toBeInstanceOf(NotFoundException);
    // System origins live at agency scope: invisible to a client's writes.
    await expect(
      service.deleteContactSource(clientCtx(CLIENT_A), system.id),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.deleteContactSource(agencyCtx, own.id),
    ).rejects.toBeInstanceOf(NotFoundException);

    await expect(
      service.updateContactSource(clientCtx(CLIENT_A), own.id, {
        name: 'Feira 2026',
      }),
    ).resolves.toMatchObject({ name: 'Feira 2026' });
    await expect(
      service.deleteContactSource(clientCtx(CLIENT_A), own.id),
    ).resolves.toEqual({ deleted: true });
  });

  it('keeps the system origins protected for the Agency', async () => {
    const { service } = setup();
    const [system] = (await service.listContactSources(agencyCtx)).filter(
      (item) => item.isSystem,
    );
    await expect(
      service.deleteContactSource(agencyCtx, system.id),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('the client surface never falls back to the Agency origins', async () => {
    const { service } = setup();
    const noClient = {
      ...agencyCtx,
      role: CLIENT_AREA_ACTOR_ROLE,
    } as unknown as RequestContext;
    await expect(service.listContactSources(noClient)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

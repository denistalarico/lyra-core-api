import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { RequestContext } from '../../common/context/request-context.interface';
import type { ContactListEntity } from '../contacts/entities/contact-list.entity';
import { AgencyContactsService } from './agency-contacts.service';

/**
 * Offline: the company folder rules of LeadFlow contacts. A tiny in-memory
 * repository stands in for `contact_lists`; nothing touches a database.
 */
const TENANT = '00000000-0000-4000-8000-000000000001';
const WORKSPACE = '00000000-0000-4000-8000-000000000002';
const CLIENT = '00000000-0000-4000-8000-000000000003';
const COMPANY = '00000000-0000-4000-8000-0000000000a1';
const OTHER_COMPANY = '00000000-0000-4000-8000-0000000000b2';

const ctx = {
  tenantId: TENANT,
  workspaceId: WORKSPACE,
  userId: 'user-1',
  managedContext: {
    productKey: 'leadflow',
    operatingMode: 'client',
    clientId: CLIENT,
    companyContextId: COMPANY,
    managedTenantId: null,
    companyName: 'Acme',
  },
} as unknown as RequestContext;

let seq = 0;
function list(
  name: string,
  sourceContext: string,
  parentListId: string | null,
  extra: Partial<ContactListEntity> = {},
) {
  seq += 1;
  return {
    id: `10000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    tenantId: TENANT,
    workspaceId: WORKSPACE,
    name,
    description: null,
    color: '#2563EB',
    parentListId,
    visibility: 'workspace',
    createdByUserId: null,
    isSystem: true,
    isProtected: true,
    sourceProduct: 'leadflow',
    sourceContext,
    ...extra,
  } as ContactListEntity;
}

function setup() {
  const root = list('Acme', `company:${COMPANY}`, null);
  const forms = list('Forms', `company:${COMPANY}:forms`, root.id);
  const formList = list('Contato', `company:${COMPANY}:form:f1`, forms.id);
  const mine = list('Campanhas', `company:${COMPANY}:folder`, root.id, {
    isSystem: false,
    isProtected: false,
  });
  const nested = list('2026', `company:${COMPANY}:folder`, mine.id, {
    isSystem: false,
    isProtected: false,
  });
  const foreign = list('Beta', `company:${OTHER_COMPANY}`, null);
  const store: ContactListEntity[] = [
    root,
    forms,
    formList,
    mine,
    nested,
    foreign,
  ];

  const matches = (item: ContactListEntity, where: Record<string, unknown>) =>
    Object.entries(where).every(
      ([key, value]) =>
        (item as unknown as Record<string, unknown>)[key] === value,
    );
  const repo = {
    findOne: jest.fn((options: { where: Record<string, unknown> }) =>
      Promise.resolve(
        store.find((item) => matches(item, options.where)) ?? null,
      ),
    ),
    create: jest.fn((value: Partial<ContactListEntity>) =>
      list(
        String(value.name),
        String(value.sourceContext),
        value.parentListId ?? null,
        {
          ...value,
        },
      ),
    ),
    save: jest.fn((value: ContactListEntity) => {
      if (!store.includes(value)) store.push(value);
      return Promise.resolve(value);
    }),
    manager: {
      transaction: jest.fn(),
      getRepository: jest.fn(),
    },
  };
  const builder = {
    where: () => builder,
    andWhere: () => builder,
    orderBy: () => builder,
    getMany: () =>
      Promise.resolve(
        store.filter(
          (item) =>
            item.sourceProduct === 'leadflow' &&
            (item.sourceContext === `company:${COMPANY}` ||
              item.sourceContext?.startsWith(`company:${COMPANY}:`)),
        ),
      ),
  };
  repo.manager.getRepository.mockReturnValue({
    ...repo,
    createQueryBuilder: () => builder,
  });
  const none = {} as never;
  const service = new AgencyContactsService(
    none, // dataSource
    none, // contactsRepo
    repo as never, // listsRepo
    none, // listMembersRepo
    none, // methodsRepo
    none, // addressesRepo
    none, // tagsRepo
    none, // segmentsRepo
    none, // tagAssignmentsRepo
    none, // companyLinksRepo
    none, // profilesRepo
    none, // identificationTypesRepo
    none, // contactSourcesRepo
    none, // banksRepo
    none, // bankAccountsRepo
    none, // filesService
  );
  return { service, repo, store, root, forms, formList, mine, nested, foreign };
}

describe('LeadFlow company folders', () => {
  it('creates a folder inside the company main folder by default', async () => {
    const { service, root, repo } = setup();
    const created = await service.createLeadFlowCompanyList(ctx, {
      name: 'Eventos',
    });
    expect(created.parentListId).toBe(root.id);
    expect(created.isProtected).toBe(false);
    expect(created.sourceContext).toBe(`company:${COMPANY}:folder`);
    expect(repo.save).toHaveBeenCalled();
  });

  it('allows a subfolder of the client own folder', async () => {
    const { service, mine } = setup();
    const created = await service.createLeadFlowCompanyList(ctx, {
      name: 'Maio',
      parentListId: mine.id,
    });
    expect(created.parentListId).toBe(mine.id);
  });

  it('refuses folders inside Forms and form lists', async () => {
    const { service, forms, formList } = setup();
    for (const parent of [forms, formList])
      await expect(
        service.createLeadFlowCompanyList(ctx, {
          name: 'Nova',
          parentListId: parent.id,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('treats another company list as missing', async () => {
    const { service, foreign } = setup();
    await expect(
      service.createLeadFlowCompanyList(ctx, {
        name: 'Nova',
        parentListId: foreign.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.patchLeadFlowCompanyList(ctx, foreign.id, { name: 'X' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.deleteLeadFlowCompanyList(ctx, foreign.id),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('never renames or deletes the main folder, Forms or a form list', async () => {
    const { service, root, forms, formList } = setup();
    for (const target of [root, forms, formList]) {
      await expect(
        service.patchLeadFlowCompanyList(ctx, target.id, { name: 'Outro' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.deleteLeadFlowCompanyList(ctx, target.id),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('renames a free folder and blocks moving it into its own subfolder', async () => {
    const { service, mine, nested } = setup();
    const renamed = await service.patchLeadFlowCompanyList(ctx, mine.id, {
      name: 'Campanhas 2026',
    });
    expect(renamed.name).toBe('Campanhas 2026');
    await expect(
      service.patchLeadFlowCompanyList(ctx, mine.id, {
        parentListId: nested.id,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('does not fill Forms lists by hand', async () => {
    const { service, formList } = setup();
    await expect(
      service.addLeadFlowCompanyListMember(ctx, formList.id, 'contact-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('requires a company context', async () => {
    const { service } = setup();
    const agencyCtx = {
      tenantId: TENANT,
      workspaceId: WORKSPACE,
    } as RequestContext;
    await expect(
      service.createLeadFlowCompanyList(agencyCtx, { name: 'Nova' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

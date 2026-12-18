import { IsNull, QueryFailedError, type EntityManager } from 'typeorm';
import { ContactListEntity } from './entities/contact-list.entity';

/**
 * Folder tree of one LeadFlow company inside the shared contact lists:
 *
 *   LeadFlow (system)
 *   └─ <Company>           company:<id>                (protected: the client's "main")
 *      ├─ Forms            company:<id>:forms          (protected)
 *      │  └─ <Form name>   company:<id>:form:<formId>  (protected, one per form)
 *      └─ <free folders>   company:<id>:folder         (the client's own, editable)
 *
 * `source_context` is the ownership proof: every list of the company starts
 * with `company:<id>`, so a list can never be borrowed across companies.
 * Names only need to be unique among siblings (migration 1807200000000).
 */
export type CompanyListScope = {
  tenantId: string;
  workspaceId: string;
  companyContextId: string;
};

export const LEADFLOW_LIST_NAME = 'LeadFlow';
export const COMPANY_FORMS_LIST_NAME = 'Forms';

export const companyRootContext = (companyContextId: string) =>
  `company:${companyContextId}`;
export const companyFormsContext = (companyContextId: string) =>
  `company:${companyContextId}:forms`;
export const companyFormContext = (companyContextId: string, formId: string) =>
  `company:${companyContextId}:form:${formId}`;
export const companyFolderContext = (companyContextId: string) =>
  `company:${companyContextId}:folder`;

export function isUniqueViolation(error: unknown) {
  return (
    error instanceof QueryFailedError &&
    (error.driverError as { code?: string }).code === '23505'
  );
}

/** True when the list belongs to the company's tree (root included). */
export function belongsToCompany(
  list: Pick<ContactListEntity, 'sourceProduct' | 'sourceContext'>,
  companyContextId: string,
) {
  const root = companyRootContext(companyContextId);
  return (
    list.sourceProduct === 'leadflow' &&
    (list.sourceContext === root ||
      !!list.sourceContext?.startsWith(`${root}:`))
  );
}

/** Lists a client may open a new folder in: its root or one of its own folders. */
export function canHoldCompanyFolders(
  list: ContactListEntity,
  companyContextId: string,
) {
  return (
    list.sourceContext === companyRootContext(companyContextId) ||
    list.sourceContext === companyFolderContext(companyContextId)
  );
}

async function createWithNameFallback(
  manager: EntityManager,
  scope: CompanyListScope,
  parentListId: string | null,
  sourceContext: string,
  baseName: string,
  suffix: string,
  build: (name: string) => ContactListEntity,
) {
  const repo = manager.getRepository(ContactListEntity);
  const find = () =>
    repo.findOne({
      where: {
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        sourceProduct: 'leadflow',
        sourceContext,
      },
    });
  try {
    return await repo.save(build(baseName));
  } catch (error) {
    // A concurrent creator may have committed the same list.
    const raced = await find();
    if (raced) return raced;
    if (!isUniqueViolation(error)) throw error;
    const tail = ` (${suffix})`;
    const name = `${baseName.slice(0, 120 - tail.length)}${tail}`;
    try {
      return await repo.save(build(name));
    } catch (fallbackError) {
      const racedFallback = await find();
      if (racedFallback) return racedFallback;
      throw fallbackError;
    }
  }
}

/** The root "LeadFlow" system list. */
export async function ensureLeadFlowParentList(
  manager: EntityManager,
  scope: Pick<CompanyListScope, 'tenantId' | 'workspaceId'>,
  createdByUserId: string | null = null,
) {
  const repo = manager.getRepository(ContactListEntity);
  const where = {
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    name: LEADFLOW_LIST_NAME,
    parentListId: IsNull(),
  };
  const existing = await repo.findOne({ where });
  if (existing) return existing;
  try {
    return await repo.save(
      repo.create({
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        name: LEADFLOW_LIST_NAME,
        description:
          'Lista protegida para contatos compartilhados ou espelhados do Lyra LeadFlow.',
        color: '#2563EB',
        parentListId: null,
        visibility: 'workspace',
        isSystem: true,
        isProtected: true,
        sourceProduct: 'leadflow',
        sourceContext: 'shared_contacts',
        createdByUserId,
      }),
    );
  } catch (error) {
    const raced = await repo.findOne({ where });
    if (raced) return raced;
    throw error;
  }
}

async function companyDisplayName(
  manager: EntityManager,
  scope: CompanyListScope,
) {
  const rows = await manager.query<Array<{ name: string | null }>>(
    `SELECT c.display_name AS name
       FROM agency_client_company_contexts x
       JOIN contacts c ON c.id = x.company_contact_id
        AND c.tenant_id = x.tenant_id AND c.workspace_id = x.workspace_id
      WHERE x.id = $1 AND x.tenant_id = $2 AND x.workspace_id = $3`,
    [scope.companyContextId, scope.tenantId, scope.workspaceId],
  );
  return rows[0]?.name?.trim() || null;
}

/** The client's "main" folder, under the "LeadFlow" system list. Idempotent. */
export async function ensureCompanyRootList(
  manager: EntityManager,
  scope: CompanyListScope,
  options: { name?: string | null; createdByUserId?: string | null } = {},
) {
  const sourceContext = companyRootContext(scope.companyContextId);
  const repo = manager.getRepository(ContactListEntity);
  const existing = await repo.findOne({
    where: {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      sourceProduct: 'leadflow',
      sourceContext,
    },
  });
  if (existing) return existing;
  const parent = await ensureLeadFlowParentList(
    manager,
    scope,
    options.createdByUserId ?? null,
  );
  const baseName = (
    options.name?.trim() ||
    (await companyDisplayName(manager, scope)) ||
    `Empresa ${scope.companyContextId.slice(0, 8)}`
  ).slice(0, 120);
  return createWithNameFallback(
    manager,
    scope,
    parent.id,
    sourceContext,
    baseName,
    scope.companyContextId,
    (name) =>
      repo.create({
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        name,
        description: 'Contatos do LeadFlow desta empresa.',
        color: '#2563EB',
        parentListId: parent.id,
        visibility: 'workspace',
        isSystem: true,
        isProtected: true,
        sourceProduct: 'leadflow',
        sourceContext,
        createdByUserId: options.createdByUserId ?? null,
      }),
  );
}

/** "Forms": protected folder that receives one list per form of the company. */
export async function ensureCompanyFormsFolder(
  manager: EntityManager,
  scope: CompanyListScope,
  root: ContactListEntity,
) {
  const sourceContext = companyFormsContext(scope.companyContextId);
  const repo = manager.getRepository(ContactListEntity);
  const existing = await repo.findOne({
    where: {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      sourceProduct: 'leadflow',
      sourceContext,
    },
  });
  if (existing) return existing;
  return createWithNameFallback(
    manager,
    scope,
    root.id,
    sourceContext,
    COMPANY_FORMS_LIST_NAME,
    scope.companyContextId.slice(0, 8),
    (name) =>
      repo.create({
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        name,
        description:
          'Contatos que chegam pelos formulários configurados. Uma lista por formulário.',
        color: '#7C3AED',
        parentListId: root.id,
        visibility: 'workspace',
        isSystem: true,
        isProtected: true,
        sourceProduct: 'leadflow',
        sourceContext,
        createdByUserId: null,
      }),
  );
}

/** One protected list per form, named after it (kept in sync when the form is renamed). */
export async function ensureCompanyFormList(
  manager: EntityManager,
  scope: CompanyListScope,
  forms: ContactListEntity,
  form: { id: string; name: string },
) {
  const sourceContext = companyFormContext(scope.companyContextId, form.id);
  const repo = manager.getRepository(ContactListEntity);
  const baseName = (form.name.trim() || 'Formulário').slice(0, 120);
  const existing = await repo.findOne({
    where: {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      sourceProduct: 'leadflow',
      sourceContext,
    },
  });
  if (existing) {
    if (
      existing.name !== baseName &&
      !existing.name.startsWith(`${baseName} (`)
    ) {
      existing.name = baseName;
      // Two forms with the same name under one folder keep the suffixed name.
      return repo.save(existing).catch((error: unknown) => {
        if (isUniqueViolation(error)) return existing;
        throw error;
      });
    }
    return existing;
  }
  return createWithNameFallback(
    manager,
    scope,
    forms.id,
    sourceContext,
    baseName,
    form.id.slice(0, 8),
    (name) =>
      repo.create({
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        name,
        description: 'Contatos recebidos por este formulário.',
        color: '#7C3AED',
        parentListId: forms.id,
        visibility: 'workspace',
        isSystem: true,
        isProtected: true,
        sourceProduct: 'leadflow',
        sourceContext,
        createdByUserId: null,
      }),
  );
}

/**
 * Root + Forms folder + one list per non-archived form of the company.
 * Retroactive by construction: forms that already existed get their list on
 * the first call.
 */
export async function syncCompanyListTree(
  manager: EntityManager,
  scope: CompanyListScope & { agencyClientId: string },
  options: { name?: string | null; createdByUserId?: string | null } = {},
) {
  const root = await ensureCompanyRootList(manager, scope, options);
  const forms = await ensureCompanyFormsFolder(manager, scope, root);
  const rows = await manager.query<Array<{ id: string; name: string }>>(
    `SELECT id, name FROM forms
      WHERE tenant_id = $1 AND workspace_id = $2
        AND agency_client_id = $3 AND company_context_id = $4
        AND status <> 'archived'
      ORDER BY created_at`,
    [
      scope.tenantId,
      scope.workspaceId,
      scope.agencyClientId,
      scope.companyContextId,
    ],
  );
  for (const form of rows)
    await ensureCompanyFormList(manager, scope, forms, form);
  return { root, forms };
}

/** Every list of the company: root, Forms tree and free folders. */
export function loadCompanyLists(
  manager: EntityManager,
  scope: CompanyListScope,
) {
  const root = companyRootContext(scope.companyContextId);
  return manager
    .getRepository(ContactListEntity)
    .createQueryBuilder('list')
    .where('list.tenantId = :tenantId', { tenantId: scope.tenantId })
    .andWhere('list.workspaceId = :workspaceId', {
      workspaceId: scope.workspaceId,
    })
    .andWhere("list.sourceProduct = 'leadflow'")
    .andWhere(
      '(list.sourceContext = :root OR list.sourceContext LIKE :prefix)',
      {
        root,
        prefix: `${root}:%`,
      },
    )
    .orderBy('list.name', 'ASC')
    .getMany();
}

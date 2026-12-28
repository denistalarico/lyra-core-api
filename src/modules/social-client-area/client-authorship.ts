/**
 * F2 (§1.1) — what "created by the client" means: the author has a membership
 * in this company, active or revoked. Anything else, including no author, is
 * the agency's. Derived on every call; there is no column for it.
 */
export const CLIENT_AREA_AGENCY_CONTENT = {
  code: 'client_area_agency_content',
  message:
    'Este item tem conteúdo criado pela agência. Peça a exclusão ao Owner da sua empresa ou à agência.',
} as const;

export type ClientAuthorship = {
  kind: 'plan' | 'content' | 'asset';
  /** The row itself was created by the company's people. */
  authored: boolean;
  /** For a plan, also every live piece inside it. */
  deletable: boolean;
};

type Queryable = {
  query<T>(sql: string, parameters?: unknown[]): Promise<T>;
};

const byClient = (column: string) =>
  `COALESCE(${column} IN (SELECT user_id FROM members), false)`;

export const CLIENT_AUTHORSHIP_SQL = `WITH members AS (
  SELECT user_id FROM client_area_memberships WHERE tenant_id=$1 AND company_context_id=$2
)
SELECT p.id, 'plan' AS kind, ${byClient('p.created_by_id')} AS authored,
  ${byClient('p.created_by_id')} AND NOT EXISTS (
    SELECT 1 FROM social_content_items c
    WHERE c.tenant_id=p.tenant_id AND c.plan_id=p.id AND c.deleted_at IS NULL
      AND NOT ${byClient('c.created_by_id')}
  ) AS deletable
FROM social_plans p WHERE p.tenant_id=$1 AND p.id = ANY($3::uuid[])
UNION ALL
SELECT i.id, 'content', ${byClient('i.created_by_id')}, ${byClient('i.created_by_id')}
FROM social_content_items i WHERE i.tenant_id=$1 AND i.id = ANY($3::uuid[])
UNION ALL
SELECT a.id, 'asset', ${byClient('a.created_by_id')}, ${byClient('a.created_by_id')}
FROM social_creative_assets a WHERE a.tenant_id=$1 AND a.id = ANY($3::uuid[])`;

/** Ids that are not a plan, a content item or a Library asset are absent. */
export async function clientAuthorship(
  db: Queryable,
  scope: { tenantId: string; companyContextId: string | null },
  ids: readonly string[],
): Promise<Map<string, ClientAuthorship>> {
  if (!ids.length) return new Map();
  const rows = await db.query<(ClientAuthorship & { id: string })[]>(
    CLIENT_AUTHORSHIP_SQL,
    [scope.tenantId, scope.companyContextId, [...ids]],
  );
  return new Map(rows.map(({ id, ...row }) => [id, row]));
}

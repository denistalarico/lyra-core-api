// Permanent deletion of an agency client and everything that belongs to it.
//
// Every product table carries `agency_client_id`, so the purge is driven by
// the live schema instead of a hand-kept list: a table added tomorrow with
// that column is purged without touching this file. Rows that only point at
// purged rows (a foreign key, or the `conversation_id`/`channel_id`/... soft
// links the Inbox and LeadFlow use without a constraint) go first, children
// before parents, inside ONE transaction owned by the caller.
//
// Fail-closed rules:
//   - a dependent row that belongs to ANOTHER client (or to the agency itself)
//     aborts the whole purge instead of being deleted with it;
//   - append-only ledgers are only bypassed when nothing references them, and
//     never for finance;
//   - ids are validated as UUIDs before they are inlined in SQL.
//
// What stays on purpose (agency records, not client data): CRM contacts of the
// client and of its companies (unless `includeClientContacts`), finance,
// contracts, quotes, sales, projects/tasks/calendar (unlinked from the
// client), Team chat and the immutable AI cost ledger. Intelligence
// contributions (pseudonymous facts, identity link, consent history) stay for
// the companies listed in `retainedIntelligenceContextIds`.

import type { EntityManager } from 'typeorm';

export type ClientPurgeInput = {
  tenantId: string;
  workspaceId: string;
  clientId: string;
  managedTenantId: string | null;
  /** Companies whose optional data-collection terms were accepted. */
  retainedIntelligenceContextIds: string[];
  /** Also delete the client's own CRM contacts (person + companies). */
  includeClientContacts?: boolean;
};

export type ClientPurgeReport = {
  deletedRows: Record<string, number>;
  unlinkedRows: Record<string, number>;
  /** Private-bucket objects no remaining row references. Delete after commit. */
  storagePaths: string[];
  deletedContacts: number;
  deletedIdentities: number;
  deletedManagedTenant: boolean;
  retainedIntelligenceContexts: number;
};

export class ClientPurgeScopeError extends Error {
  constructor(
    readonly table: string,
    readonly rows: number,
  ) {
    super(
      `client_purge_out_of_scope: ${rows} row(s) of ${table} depend on this client but belong to another scope`,
    );
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENT = /^[a-z_][a-z0-9_]*$/;

function lit(id: string): string {
  if (!UUID.test(id)) throw new Error(`client_purge_invalid_uuid: ${id}`);
  return `'${id.toLowerCase()}'`;
}
function list(ids: Iterable<string>): string {
  const values = [...new Set(ids)].map(lit);
  return values.length ? values.join(',') : 'NULL';
}
function q(name: string): string {
  if (!IDENT.test(name)) throw new Error(`client_purge_invalid_ident: ${name}`);
  return `"${name}"`;
}

/** Intelligence contributions: kept for companies that accepted the terms. */
export const CLIENT_PURGE_INTELLIGENCE_TABLES = [
  'leadflow_telemetry_identity_links',
  'leadflow_telemetry_consents',
  'leadflow_telemetry_audit_events',
] as const;

/** Never purged even though they carry `agency_client_id`. */
const UNTOUCHED_TABLES = new Set([
  // Immutable cost ledger of the agency (UPDATE/DELETE guarded).
  'ai_operational_costs',
  // AI spend control and credit ledger: the money and the beneficiary's
  // credits outlive the client record (AI-ECO-E2/E3).
  'ai_spend_reservations',
  'ai_credit_reservations',
]);

/** Agency-side records: the client link is cleared, the record stays. */
const UNLINK_COLUMNS: Array<[table: string, column: string]> = [
  ['agency_projects', 'client_id'],
  ['agency_tasks', 'client_id'],
  ['calendar_events', 'client_id'],
  ['agency_chat_channels', 'related_client_id'],
  ['agency_meeting_rooms', 'related_client_id'],
];

/** Pre-company tables keyed by `client_id`. */
const LEGACY_CLIENT_TABLES = [
  'agency_client_access',
  'agency_client_product_access',
  'client_lifecycle_steps',
  'client_lifecycle_processes',
  'agency_knowledge_vault_items',
  'agency_knowledge_articles',
];

/** Parent table → column its dependents use without a foreign key. */
const SOFT_LINKS: Array<[parent: string, column: string]> = [
  ['inbox_conversations', 'conversation_id'],
  ['client_conversations', 'conversation_id'],
  ['inbox_channels', 'channel_id'],
  ['crm_opportunities', 'opportunity_id'],
  ['crm_pipelines', 'pipeline_id'],
  ['leadflow_client_settings', 'settings_id'],
  ['leadflow_agents', 'agent_id'],
  ['leadflow_automations', 'automation_id'],
  ['social_approval_requests', 'approval_request_id'],
  ['social_creative_generations', 'generation_id'],
  ['social_creative_video_generations', 'generation_id'],
  ['leadflow_analytics_dashboards', 'dashboard_id'],
  ['social_analytics_dashboards', 'dashboard_id'],
  ['client_area_analytics_dashboards', 'dashboard_id'],
  ['forms', 'form_id'],
  ['social_plans', 'plan_id'],
  ['social_content_items', 'content_item_id'],
  ['social_publications', 'publication_id'],
];

/** Agency records a soft link must never reach (a quote may cite a lead). */
const PROTECTED_TABLE =
  /^(finance_|quotes$|agency_sales_|agency_contract|agency_chat_|agency_meeting_|team_)/;

/** Append-only ledgers whose rows may go with the client that owns them. */
const LEDGER_BYPASS = new Set([
  'audit_change_events',
  'agency_client_company_product_events',
  'leadflow_telemetry_consents',
  'crm_opportunity_events',
  'crm_lead_score_snapshots',
  'social_approval_comments',
  'social_approval_stage_decisions',
  'social_approval_snapshots',
  'social_approval_events',
  'social_creative_generation_references',
  'social_creative_video_generation_references',
]);

/** Columns that hold a private-bucket object key. */
const STORAGE_COLUMNS: Record<string, string> = {
  media_assets: 'storage_path',
  brand_kit_assets: 'storage_path',
  client_conversation_attachments: 'storage_key',
  inbox_media_assets: 'object_key',
  leadflow_analytics_reports: 'storage_key',
  social_analytics_reports: 'storage_key',
  leadflow_briefing_source_versions: 'object_key',
  agency_contact_profiles: 'avatar_object_key',
};

/** Rows owned by a contact: they never keep a contact alive. */
const CONTACT_OWNED_TABLES = new Set([
  'contacts',
  'contact_methods',
  'contact_addresses',
  'contact_custom_field_values',
  'contact_tag_assignments',
  'contact_list_members',
  'agency_contact_profiles',
  'agency_contact_bank_accounts',
  'inbox_channel_contact_identities',
]);
const CONTACT_REFERENCE =
  /(^|_)(contact_id|customer_id|vendor_id|supplier_id|payee_id|counterparty_id)$/;

/** Personal tables of a Client Area login (no agency membership). */
const IDENTITY_TABLES = [
  'client_area_identity_contacts',
  'client_area_identity_preferences',
  'notification_recipients',
  'user_sessions',
  'user_trusted_devices',
  'user_login_events',
  'password_resets',
  'auth_email_2fa_codes',
  'user_notification_preferences',
  'user_preferences',
  'user_profile',
  'user_security_settings',
];

type ForeignKey = {
  child: string;
  parent: string;
  deleteAction: string;
  childColumns: string[];
  parentColumns: string[];
};

type Schema = {
  columns: Map<string, Set<string>>;
  children: Map<string, ForeignKey[]>;
  deleteTriggers: Set<string>;
};

async function loadSchema(manager: EntityManager): Promise<Schema> {
  const columnRows: Array<{ table_name: string; column_name: string }> =
    await manager.query(
      `SELECT c.table_name, c.column_name
         FROM information_schema.columns c
         JOIN information_schema.tables t
           ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'`,
    );
  const columns = new Map<string, Set<string>>();
  for (const row of columnRows) {
    if (!columns.has(row.table_name)) columns.set(row.table_name, new Set());
    columns.get(row.table_name)!.add(row.column_name);
  }
  const fkRows: Array<{
    child: string;
    parent: string;
    delete_action: string;
    child_columns: string[];
    parent_columns: string[];
  }> = await manager.query(
    `SELECT cc.relname AS child, pc.relname AS parent, c.confdeltype AS delete_action,
            ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(n, i)
                    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.i) AS child_columns,
            ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(n, i)
                    JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.i) AS parent_columns
       FROM pg_constraint c
       JOIN pg_class cc ON cc.oid = c.conrelid
       JOIN pg_class pc ON pc.oid = c.confrelid
      WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace`,
  );
  const children = new Map<string, ForeignKey[]>();
  for (const row of fkRows) {
    const fk: ForeignKey = {
      child: row.child,
      parent: row.parent,
      deleteAction: row.delete_action,
      childColumns: row.child_columns,
      parentColumns: row.parent_columns,
    };
    if (!children.has(fk.parent)) children.set(fk.parent, []);
    children.get(fk.parent)!.push(fk);
  }
  const triggerRows: Array<{ relname: string }> = await manager.query(
    `SELECT DISTINCT c.relname
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal AND (t.tgtype & 8) <> 0 AND t.tgenabled <> 'D'
        AND c.relnamespace = 'public'::regnamespace`,
  );
  return {
    columns,
    children,
    deleteTriggers: new Set(triggerRows.map((row) => row.relname)),
  };
}

class ClientPurger {
  readonly deletedRows: Record<string, number> = {};
  readonly unlinkedRows: Record<string, number> = {};
  readonly storagePaths = new Set<string>();
  private readonly client: string;
  private readonly retainedCondition: string;

  constructor(
    private readonly manager: EntityManager,
    private readonly schema: Schema,
    private readonly input: ClientPurgeInput,
  ) {
    this.client = lit(input.clientId);
    this.retainedCondition = input.retainedIntelligenceContextIds.length
      ? `company_context_id IN (${list(input.retainedIntelligenceContextIds)})`
      : 'FALSE';
  }

  has(table: string, column?: string): boolean {
    const columns = this.schema.columns.get(table);
    return Boolean(columns && (!column || columns.has(column)));
  }

  private isIntelligence(table: string): boolean {
    return (CLIENT_PURGE_INTELLIGENCE_TABLES as readonly string[]).includes(
      table,
    );
  }

  private async exists(table: string, condition: string): Promise<boolean> {
    const [row] = await this.manager.query<Array<{ found: boolean }>>(
      `SELECT EXISTS (SELECT 1 FROM ${q(table)} WHERE ${condition}) AS found`,
    );
    return Boolean(row?.found);
  }

  /** A dependent row of another client (or of the agency) aborts the purge. */
  private async assertInScope(table: string, condition: string) {
    if (!this.has(table, 'agency_client_id')) return;
    const [row] = await this.manager.query<Array<{ rows: number }>>(
      `SELECT count(*)::int AS rows FROM ${q(table)}
        WHERE (${condition}) AND agency_client_id IS DISTINCT FROM ${this.client}`,
    );
    if (row && row.rows > 0) throw new ClientPurgeScopeError(table, row.rows);
  }

  /** Deletes the rows of `table` matching `condition`, dependents first. */
  async deleteWhere(table: string, condition: string, path: string[] = []) {
    if (!this.has(table) || path.includes(table)) return;
    if (!(await this.exists(table, condition))) return;
    if (PROTECTED_TABLE.test(table)) throw new ClientPurgeScopeError(table, -1);
    const scoped =
      this.isIntelligence(table) && this.has(table, 'company_context_id')
        ? `(${condition}) AND NOT (${this.retainedCondition})`
        : condition;
    const nextPath = [...path, table];
    for (const fk of this.schema.children.get(table) ?? []) {
      // Same-statement self references are fine; SET NULL/DEFAULT are the DB's.
      if (
        fk.child === table ||
        fk.deleteAction === 'n' ||
        fk.deleteAction === 'd'
      )
        continue;
      const childCondition = `(${fk.childColumns.map(q).join(', ')}) IN (SELECT ${fk.parentColumns
        .map(q)
        .join(', ')} FROM ${q(table)} WHERE ${scoped})`;
      if (this.isIntelligence(fk.child))
        throw new ClientPurgeScopeError(fk.child, -1);
      await this.assertInScope(fk.child, childCondition);
      await this.deleteWhere(fk.child, childCondition, nextPath);
    }
    await this.deleteRows(table, scoped);
  }

  private async deleteRows(table: string, condition: string) {
    const storage = STORAGE_COLUMNS[table];
    const returning =
      storage && this.has(table, storage)
        ? ` RETURNING ${q(storage)} AS path`
        : '';
    const bypass =
      this.schema.deleteTriggers.has(table) && this.canBypass(table);
    // On failure the whole transaction rolls back, and SET LOCAL with it.
    if (bypass)
      await this.manager.query(`SET LOCAL session_replication_role = replica`);
    const result: unknown = await this.manager.query(
      `DELETE FROM ${q(table)} WHERE ${condition}${returning || ' RETURNING 1 AS path'}`,
    );
    if (bypass)
      await this.manager.query(`SET LOCAL session_replication_role = origin`);
    // TypeORM's postgres driver answers a RETURNING DELETE with [rows, count].
    const rows = (
      Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result
    ) as Array<{ path: unknown }>;
    if (!rows.length) return;
    this.deletedRows[table] = (this.deletedRows[table] ?? 0) + rows.length;
    if (returning)
      for (const row of rows)
        if (typeof row.path === 'string' && row.path)
          this.storagePaths.add(row.path);
  }

  /** Replica mode skips user triggers AND foreign-key actions: only for leaves. */
  private canBypass(table: string): boolean {
    if (!LEDGER_BYPASS.has(table)) return false;
    return (this.schema.children.get(table) ?? []).every(
      (fk) => fk.child === table,
    );
  }

  async unlink(table: string, column: string) {
    if (!this.has(table, column)) return;
    const result: unknown = await this.manager.query(
      `UPDATE ${q(table)} SET ${q(column)} = NULL WHERE ${q(column)} = ${this.client} RETURNING 1`,
    );
    const rows = (
      Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result
    ) as unknown[];
    if (rows.length) this.unlinkedRows[`${table}.${column}`] = rows.length;
  }

  tablesWith(column: string): string[] {
    return [...this.schema.columns.entries()]
      .filter(([, columns]) => columns.has(column))
      .map(([table]) => table)
      .sort();
  }

  async ids(sql: string): Promise<string[]> {
    const rows: Array<{ id: string | null }> = await this.manager.query(sql);
    return rows
      .map((row) => row.id)
      .filter((id): id is string => typeof id === 'string' && UUID.test(id));
  }
}

export async function purgeAgencyClientData(
  manager: EntityManager,
  input: ClientPurgeInput,
): Promise<ClientPurgeReport> {
  const tenant = lit(input.tenantId);
  const workspace = lit(input.workspaceId);
  const client = lit(input.clientId);
  await manager.query(`SET LOCAL lock_timeout = '10s'`);

  const schema = await loadSchema(manager);
  const purger = new ClientPurger(manager, schema, input);

  const [row] = await manager.query<
    Array<{ contact_id: string | null; meta_contact: string | null }>
  >(
    `SELECT id, contact_id, metadata->>'contactId' AS meta_contact
       FROM agency_clients
      WHERE id = ${client} AND tenant_id = ${tenant} AND workspace_id = ${workspace}
      FOR UPDATE`,
  );
  if (!row) throw new Error('client_purge_client_not_found');

  const contexts = await purger.ids(
    `SELECT id FROM agency_client_company_contexts WHERE agency_client_id = ${client}`,
  );
  const retained = input.retainedIntelligenceContextIds.filter((id) =>
    contexts.includes(id),
  );

  // ── Collected before anything is deleted ────────────────────────────────
  const clientContacts = new Set<string>(
    [row.contact_id, row.meta_contact].filter(
      (id): id is string => typeof id === 'string' && UUID.test(id),
    ),
  );
  for (const id of await purger.ids(
    `SELECT company_contact_id AS id FROM agency_client_company_contexts WHERE agency_client_id = ${client}`,
  ))
    clientContacts.add(id);
  // People of the client's companies stay with them in the CRM.
  if (purger.has('contact_company_links') && clientContacts.size)
    for (const id of await purger.ids(
      `SELECT person_contact_id AS id FROM contact_company_links
        WHERE company_contact_id IN (${list(clientContacts)})`,
    ))
      clientContacts.add(id);

  const leadflowLists = purger.has('contact_lists', 'source_context')
    ? await purger.ids(
        `SELECT id FROM contact_lists WHERE tenant_id = ${tenant}
            AND source_context = 'client:' || ${client}`,
      )
    : [];
  const contactCandidates = new Set<string>();
  for (const table of purger.tablesWith('agency_client_id'))
    if (purger.has(table, 'contact_id') && !UNTOUCHED_TABLES.has(table))
      for (const id of await purger.ids(
        `SELECT DISTINCT contact_id AS id FROM ${q(table)} WHERE agency_client_id = ${client}`,
      ))
        contactCandidates.add(id);
  for (const table of ['inbox_messages', 'inbox_conversation_participants'])
    if (purger.has(table, 'contact_id') && purger.has(table, 'conversation_id'))
      for (const id of await purger.ids(
        `SELECT DISTINCT contact_id AS id FROM ${q(table)} WHERE conversation_id IN
           (SELECT id FROM inbox_conversations WHERE agency_client_id = ${client})`,
      ))
        contactCandidates.add(id);
  if (leadflowLists.length)
    for (const id of await purger.ids(
      `SELECT DISTINCT contact_id AS id FROM contact_list_members WHERE list_id IN (${list(leadflowLists)})`,
    ))
      contactCandidates.add(id);
  for (const id of clientContacts)
    if (input.includeClientContacts) contactCandidates.add(id);
    else contactCandidates.delete(id);

  const identityCandidates = new Set<string>();
  if (purger.has('client_area_memberships'))
    for (const id of await purger.ids(
      `SELECT DISTINCT user_id AS id FROM client_area_memberships WHERE agency_client_id = ${client}`,
    ))
      identityCandidates.add(id);
  if (purger.has('client_area_invitations', 'accepted_user_id'))
    for (const id of await purger.ids(
      `SELECT DISTINCT accepted_user_id AS id FROM client_area_invitations WHERE agency_client_id = ${client}`,
    ))
      identityCandidates.add(id);

  // ── Intelligence of companies that did not accept the terms ─────────────
  if (
    purger.has('leadflow_product_telemetry_daily', 'scope_pseudonym') &&
    purger.has('leadflow_telemetry_identity_links', 'scope_pseudonym')
  )
    await purger.deleteWhere(
      'leadflow_product_telemetry_daily',
      `scope_pseudonym IN (SELECT scope_pseudonym FROM leadflow_telemetry_identity_links
          WHERE agency_client_id = ${client}
            AND NOT (${retained.length ? `company_context_id IN (${list(retained)})` : 'FALSE'}))`,
    );

  // ── Agency records: keep, drop the link ─────────────────────────────────
  for (const [table, column] of UNLINK_COLUMNS)
    await purger.unlink(table, column);

  // ── Dependents linked without a foreign key ─────────────────────────────
  for (const [parent, column] of SOFT_LINKS) {
    if (!purger.has(parent, 'agency_client_id') || !purger.has(parent, 'id'))
      continue;
    for (const child of purger.tablesWith(column)) {
      if (
        child === parent ||
        purger.has(child, 'agency_client_id') ||
        PROTECTED_TABLE.test(child)
      )
        continue;
      await purger.deleteWhere(
        child,
        `${q(column)}::text IN (SELECT id::text FROM ${q(parent)} WHERE agency_client_id = ${client})`,
      );
    }
  }

  // ── Everything keyed by the client or by one of its companies ───────────
  if (purger.has('agency_activity_links'))
    await purger.deleteWhere(
      'agency_activity_links',
      `entity_type = 'client' AND entity_id = ${client}`,
    );
  for (const table of LEGACY_CLIENT_TABLES)
    if (purger.has(table, 'client_id'))
      await purger.deleteWhere(table, `client_id = ${client}`);
  for (const table of purger.tablesWith('agency_client_id')) {
    if (
      UNTOUCHED_TABLES.has(table) ||
      table === 'agency_client_company_contexts'
    )
      continue;
    await purger.deleteWhere(table, `agency_client_id = ${client}`);
  }
  if (contexts.length)
    for (const table of purger.tablesWith('company_context_id'))
      if (
        !purger.has(table, 'agency_client_id') &&
        !UNTOUCHED_TABLES.has(table)
      )
        await purger.deleteWhere(
          table,
          `company_context_id IN (${list(contexts)})`,
        );
  await purger.deleteWhere(
    'agency_client_company_contexts',
    `agency_client_id = ${client}`,
  );
  await purger.deleteWhere('agency_clients', `id = ${client}`);

  // ── Client Area logins left without any access ──────────────────────────
  let deletedIdentities = 0;
  if (
    input.includeClientContacts &&
    purger.has('client_area_identity_contacts')
  )
    for (const id of await purger.ids(
      `SELECT DISTINCT user_id AS id FROM client_area_identity_contacts
        WHERE contact_id::text IN (${list(clientContacts)})`,
    ))
      identityCandidates.add(id);
  for (const userId of identityCandidates) {
    const user = lit(userId);
    const [usage] = await manager.query<
      Array<{ membership: boolean; staff: boolean; self_access: boolean }>
    >(
      `SELECT
         EXISTS (SELECT 1 FROM client_area_memberships WHERE user_id = ${user}) AS membership,
         EXISTS (SELECT 1 FROM workspace_users WHERE user_id = ${user}) AS staff,
         ${
           purger.has('client_area_self_access')
             ? `EXISTS (SELECT 1 FROM client_area_self_access WHERE user_id = ${user})`
             : 'FALSE'
         } AS self_access`,
    );
    if (usage.membership || usage.staff || usage.self_access) continue;
    if (purger.has('audit_change_events', 'actor_user_id'))
      await purger.deleteWhere(
        'audit_change_events',
        `actor_user_id = ${user} AND tenant_id = ${tenant}`,
      );
    if (purger.has('notifications', 'resource_type'))
      await purger.deleteWhere(
        'notifications',
        `resource_type = 'client_area_identity' AND resource_id::text = ${user}`,
      );
    for (const table of IDENTITY_TABLES)
      if (purger.has(table, 'user_id'))
        await purger.deleteWhere(
          table,
          `user_id = ${user}${purger.has(table, 'tenant_id') ? ` AND tenant_id = ${tenant}` : ''}`,
        );
    deletedIdentities += 1;
  }

  // ── Leads (and, on request, the client's own contacts) nobody else uses ──
  let deletedContacts = 0;
  if (contactCandidates.size) {
    const referenced = new Set<string>();
    const candidates = list(contactCandidates);
    // A person↔company link to a contact that stays keeps both in the CRM.
    if (purger.has('contact_company_links'))
      for (const id of await purger.ids(
        `SELECT person_contact_id AS id FROM contact_company_links
          WHERE person_contact_id IN (${candidates}) AND company_contact_id NOT IN (${candidates})
         UNION
         SELECT company_contact_id AS id FROM contact_company_links
          WHERE company_contact_id IN (${candidates}) AND person_contact_id NOT IN (${candidates})`,
      ))
        referenced.add(id);
    for (const [table, columns] of schema.columns) {
      if (CONTACT_OWNED_TABLES.has(table) || table === 'contact_company_links')
        continue;
      for (const column of columns)
        if (CONTACT_REFERENCE.test(column))
          for (const id of await purger.ids(
            `SELECT DISTINCT ${q(column)}::text AS id FROM ${q(table)}
              WHERE ${q(column)}::text IN (${candidates})`,
          ))
            referenced.add(id);
    }
    for (const id of await purger.ids(
      `SELECT DISTINCT company_contact_id AS id FROM contacts
        WHERE company_contact_id IN (${candidates}) AND id NOT IN (${candidates})`,
    ))
      referenced.add(id);
    for (const id of await purger.ids(
      `SELECT DISTINCT metadata->>'contactId' AS id FROM agency_clients
        WHERE metadata->>'contactId' IN (${candidates})`,
    ))
      referenced.add(id);
    if (purger.has('contact_list_members'))
      for (const id of await purger.ids(
        `SELECT DISTINCT m.contact_id AS id FROM contact_list_members m
           JOIN contact_lists l ON l.id = m.list_id
          WHERE m.contact_id IN (${candidates})
            ${leadflowLists.length ? `AND m.list_id NOT IN (${list(leadflowLists)})` : ''}
            AND NOT (COALESCE(l.source_product, '') = 'leadflow'
                     AND COALESCE(l.source_context, '') = 'shared_contacts')`,
      ))
        referenced.add(id);
    const orphans = [...contactCandidates].filter((id) => !referenced.has(id));
    if (orphans.length) {
      const before = purger.deletedRows.contacts ?? 0;
      await purger.deleteWhere(
        'contacts',
        `id IN (${list(orphans)}) AND tenant_id = ${tenant}`,
      );
      deletedContacts = (purger.deletedRows.contacts ?? 0) - before;
    }
  }
  if (leadflowLists.length)
    await purger.deleteWhere('contact_lists', `id IN (${list(leadflowLists)})`);

  // ── Managed tenant provisioned for this client only ─────────────────────
  let deletedManagedTenant = false;
  if (input.managedTenantId && input.managedTenantId !== input.tenantId) {
    const managed = lit(input.managedTenantId);
    const [shared] = await manager.query<
      Array<{ used: boolean; staffed: boolean }>
    >(
      `SELECT EXISTS (SELECT 1 FROM agency_clients WHERE managed_tenant_id = ${managed}) AS used,
              EXISTS (SELECT 1 FROM workspace_users WHERE tenant_id = ${managed}) AS staffed`,
    );
    if (!shared.used && !shared.staffed) {
      if (purger.has('notifications', 'managed_tenant_id'))
        await purger.deleteWhere(
          'notifications',
          `managed_tenant_id = ${managed}`,
        );
      for (const table of ['tenant_product_entitlements', 'platform_accounts'])
        if (purger.has(table, 'tenant_id'))
          await purger.deleteWhere(table, `tenant_id = ${managed}`);
      deletedManagedTenant = true;
    }
  }

  // ── Objects no surviving row still points at ────────────────────────────
  const storagePaths: string[] = [];
  for (const path of purger.storagePaths) {
    let shared = false;
    for (const [table, column] of Object.entries(STORAGE_COLUMNS)) {
      if (!purger.has(table, column)) continue;
      const [found] = await manager.query<Array<{ found: boolean }>>(
        `SELECT EXISTS (SELECT 1 FROM ${q(table)} WHERE ${q(column)} = $1) AS found`,
        [path],
      );
      if (found?.found) {
        shared = true;
        break;
      }
    }
    if (!shared) storagePaths.push(path);
  }

  return {
    deletedRows: purger.deletedRows,
    unlinkedRows: purger.unlinkedRows,
    storagePaths,
    deletedContacts,
    deletedIdentities,
    deletedManagedTenant,
    retainedIntelligenceContexts: retained.length,
  };
}

/**
 * Archival turns the client's Social integrations off: the credentials go,
 * the account bindings and the data already synced stay. Reactivating the
 * client means connecting the accounts again.
 */
export async function disconnectArchivedClientIntegrations(
  manager: EntityManager,
  scope: { tenantId: string; workspaceId: string; clientId: string },
): Promise<void> {
  const where = `tenant_id = ${lit(scope.tenantId)} AND workspace_id = ${lit(scope.workspaceId)}
    AND agency_client_id = ${lit(scope.clientId)}`;
  const tables: Array<{ table: string; sql: string }> = [
    {
      table: 'social_ad_account_connections',
      sql: `UPDATE social_ad_account_connections
               SET connection_status = 'disconnected', credential_removed_at = now(),
                   access_token_encrypted = NULL, refresh_token_encrypted = NULL,
                   token_expires_at = NULL, oauth_state_hash = NULL, oauth_expires_at = NULL,
                   updated_at = now()
             WHERE ${where} AND connection_status <> 'disconnected'`,
    },
    {
      table: 'social_organic_connections',
      sql: `UPDATE social_organic_connections
               SET connection_status = 'disconnected', credential_removed_at = now(),
                   access_token_encrypted = NULL, refresh_token_encrypted = NULL,
                   token_expires_at = NULL, oauth_state_hash = NULL, oauth_expires_at = NULL,
                   updated_at = now()
             WHERE ${where} AND connection_status <> 'disconnected'`,
    },
    {
      table: 'social_google_authorizations',
      sql: `UPDATE social_google_authorizations
               SET status = 'revoked', revoked_at = now(),
                   access_token_encrypted = NULL, refresh_token_encrypted = NULL,
                   token_expires_at = NULL, updated_at = now()
             WHERE ${where} AND status <> 'revoked'`,
    },
  ];
  const present: Array<{ table_name: string }> = await manager.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ANY($1)`,
    [tables.map((entry) => entry.table)],
  );
  const names = new Set(present.map((row) => row.table_name));
  for (const entry of tables)
    if (names.has(entry.table)) await manager.query(entry.sql);
}

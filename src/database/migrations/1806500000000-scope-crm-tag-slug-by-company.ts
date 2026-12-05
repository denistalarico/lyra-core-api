import type { MigrationInterface, QueryRunner } from 'typeorm';

const NONE = `'00000000-0000-0000-0000-000000000000'::uuid`;

/**
 * 2026-12-05 — a tag name is unique per CRM, not per workspace. Since CC2F
 * every company has its own tags (`agency_client_id`/`company_context_id`),
 * and `CrmService.assertAvailableTagSlug` already checks the company scope,
 * but the old index still compared the slug across the whole workspace: a
 * company could not create "WhatsApp" because the agency had one
 * (`CRM_TAG_NAME_CONFLICT` with an empty tag list).
 */
export class ScopeCrmTagSlugByCompany1806500000000 implements MigrationInterface {
  name = 'ScopeCrmTagSlugByCompany1806500000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(
      `DROP INDEX IF EXISTS idx_crm_tags_tenant_workspace_slug_active`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_tags_scope_slug_active
         ON crm_tags (tenant_id, workspace_id, COALESCE(agency_client_id, ${NONE}), COALESCE(company_context_id, ${NONE}), slug)
         WHERE deleted_at IS NULL`,
    );
  }

  /** Fails if two companies now share a tag name; rename one before reverting. */
  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS idx_crm_tags_scope_slug_active`);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_tags_tenant_workspace_slug_active
         ON crm_tags (tenant_id, workspace_id, slug) WHERE deleted_at IS NULL`,
    );
  }
}

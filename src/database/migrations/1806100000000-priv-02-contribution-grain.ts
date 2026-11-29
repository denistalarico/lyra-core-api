import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * PRIV-02 (2026-11-29) — Data & Intelligence Protection: contribution grain.
 * Additive and idempotent; no row is rewritten or deleted.
 *
 * 1. `leadflow_telemetry_identity_links.company_context_id` — the pseudonym is
 *    now keyed by the canonical company scope (`CompanyAwareScope`), the same
 *    grain as the privacy decision. Before, one link per managed client mixed
 *    every company of that client under one pseudonym.
 * 2. CHECK `CK_lf_telemetry_identity_company_grain` (NOT VALID): a managed
 *    client row must name its company; an own-context row names none. NOT VALID
 *    so pre-existing experimental rows stay readable for the controlled reset
 *    (docs/legal/privacy-data-protection.md §Reset) — every new or updated row
 *    is checked.
 * 3. One link per company / per own context (partial unique indexes), so two
 *    concurrent collections cannot create two pseudonyms for one company
 *    (which would also double its weight in a benchmark). The I6 index
 *    `UQ_lf_telemetry_identity_scope` — unique per CLIENT
 *    `(tenant, workspace, context_type, coalesce(agency_client_id))` — is
 *    dropped: it enforced the wrong grain (one pseudonym for every company of
 *    a client) and made a second company of the same client impossible.
 * 4. FK facts → identity link (`ON DELETE CASCADE`, NOT VALID): a fact can no
 *    longer exist without its link, so deleting a link (erasure, retention)
 *    structurally removes the facts and an orphan fact can never be counted.
 * 5. `leadflow_telemetry_audit_events.company_context_id` — audit at the same
 *    grain (NULL on history and for the own context).
 */
export class PrivacyContributionGrain1806100000000 implements MigrationInterface {
  name = 'PrivacyContributionGrain1806100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "leadflow_telemetry_identity_links" ADD COLUMN IF NOT EXISTS "company_context_id" uuid NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "leadflow_telemetry_audit_events" ADD COLUMN IF NOT EXISTS "company_context_id" uuid NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "leadflow_telemetry_identity_links" DROP CONSTRAINT IF EXISTS "CK_lf_telemetry_identity_company_grain"`,
    );
    await queryRunner.query(
      `ALTER TABLE "leadflow_telemetry_identity_links" ADD CONSTRAINT "CK_lf_telemetry_identity_company_grain" CHECK (("agency_client_id" IS NULL AND "company_context_id" IS NULL) OR ("agency_client_id" IS NOT NULL AND "company_context_id" IS NOT NULL)) NOT VALID`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_lf_telemetry_identity_company_scope" ON "leadflow_telemetry_identity_links" ("tenant_id", "workspace_id", "context_type", "agency_client_id", "company_context_id")`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "UQ_lf_telemetry_identity_scope"`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_lf_telemetry_identity_company" ON "leadflow_telemetry_identity_links" ("tenant_id", "workspace_id", "agency_client_id", "company_context_id") WHERE "company_context_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_lf_telemetry_identity_own_context" ON "leadflow_telemetry_identity_links" ("tenant_id", "workspace_id") WHERE "agency_client_id" IS NULL AND "company_context_id" IS NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "leadflow_product_telemetry_daily" DROP CONSTRAINT IF EXISTS "FK_lf_product_telemetry_daily_identity"`,
    );
    await queryRunner.query(
      `ALTER TABLE "leadflow_product_telemetry_daily" ADD CONSTRAINT "FK_lf_product_telemetry_daily_identity" FOREIGN KEY ("scope_pseudonym") REFERENCES "leadflow_telemetry_identity_links" ("scope_pseudonym") ON DELETE CASCADE NOT VALID`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "leadflow_product_telemetry_daily" DROP CONSTRAINT IF EXISTS "FK_lf_product_telemetry_daily_identity"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "UQ_lf_telemetry_identity_own_context"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "UQ_lf_telemetry_identity_company"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_lf_telemetry_identity_company_scope"`,
    );
    await queryRunner.query(
      `ALTER TABLE "leadflow_telemetry_identity_links" DROP CONSTRAINT IF EXISTS "CK_lf_telemetry_identity_company_grain"`,
    );
    await queryRunner.query(
      `ALTER TABLE "leadflow_telemetry_audit_events" DROP COLUMN IF EXISTS "company_context_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE "leadflow_telemetry_identity_links" DROP COLUMN IF EXISTS "company_context_id"`,
    );
    // Restores the I6 per-client index; fails if two companies of one client
    // already hold links (then those links must be reset first).
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_lf_telemetry_identity_scope" ON "leadflow_telemetry_identity_links" ("tenant_id", "workspace_id", "context_type", COALESCE("agency_client_id", '00000000-0000-0000-0000-000000000000'::uuid))`,
    );
  }
}

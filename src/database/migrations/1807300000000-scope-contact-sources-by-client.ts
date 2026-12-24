import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Custom contact/lead origins are exclusive to the client that created them.
 * System origins (is_system) and the Agency's own origins keep
 * `agency_client_id` NULL. The (workspace, code) uniqueness is split in two
 * partial indexes so two clients can reuse the same custom code.
 */
export class ScopeContactSourcesByClient1807300000000 implements MigrationInterface {
  name = 'ScopeContactSourcesByClient1807300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "agency_contact_sources" ADD COLUMN IF NOT EXISTS "agency_client_id" uuid NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "agency_contact_sources" DROP CONSTRAINT IF EXISTS "uq_agency_contact_sources_workspace_code"`,
    );
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_agency_contact_sources_agency_code"
      ON "agency_contact_sources" ("workspace_id", "code")
      WHERE "agency_client_id" IS NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_agency_contact_sources_client_code"
      ON "agency_contact_sources" ("workspace_id", "agency_client_id", "code")
      WHERE "agency_client_id" IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_agency_contact_sources_client"
      ON "agency_contact_sources" ("workspace_id", "agency_client_id")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_agency_contact_sources_client"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "uq_agency_contact_sources_client_code"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "uq_agency_contact_sources_agency_code"`,
    );
    // Client-owned rows cannot satisfy the old (workspace, code) constraint.
    await queryRunner.query(
      `DELETE FROM "agency_contact_sources" WHERE "agency_client_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "agency_contact_sources" ADD CONSTRAINT "uq_agency_contact_sources_workspace_code" UNIQUE ("workspace_id", "code")`,
    );
    await queryRunner.query(
      `ALTER TABLE "agency_contact_sources" DROP COLUMN IF EXISTS "agency_client_id"`,
    );
  }
}

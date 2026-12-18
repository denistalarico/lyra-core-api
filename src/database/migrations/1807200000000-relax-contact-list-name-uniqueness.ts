import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * LeadFlow gives every client company its own folder tree ("Forms", the
 * company's own folders), so two companies need folders with the same name.
 * A list name stays unique among its siblings (same workspace and parent);
 * root lists stay unique in the workspace. Only relaxes the old rule, so no
 * existing row can violate the new index.
 */
export class RelaxContactListNameUniqueness1807200000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "contact_lists" DROP CONSTRAINT IF EXISTS "uq_contact_lists_workspace_name"`,
    );
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_contact_lists_workspace_parent_name"
      ON "contact_lists" (
        "workspace_id",
        COALESCE("parent_list_id", '00000000-0000-0000-0000-000000000000'::uuid),
        "name"
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "uq_contact_lists_workspace_parent_name"`,
    );
    // Fails by design if companies already hold folders with the same name.
    await queryRunner.query(`
      ALTER TABLE "contact_lists"
      ADD CONSTRAINT "uq_contact_lists_workspace_name" UNIQUE ("workspace_id", "name")
    `);
  }
}

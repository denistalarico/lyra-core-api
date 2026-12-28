import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * F2/D1: responsibilities per membership. Members who can approve today (any
 * level but the legacy viewer on `approvals`) keep doing so as Aprovador; new
 * members start without any.
 */
export class AddClientAreaResponsibilities1807500000000 implements MigrationInterface {
  name = 'AddClientAreaResponsibilities1807500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "client_area_memberships"
        ADD COLUMN "resp_financeiro" boolean NOT NULL DEFAULT false,
        ADD COLUMN "resp_aprovador" boolean NOT NULL DEFAULT false,
        ADD COLUMN "resp_publicador" boolean NOT NULL DEFAULT false
    `);
    await queryRunner.query(`
      UPDATE "client_area_memberships" m
      SET "resp_aprovador" = true
      WHERE m."status" = 'active' AND m."role" <> 'client_owner'
        AND EXISTS (
          SELECT 1 FROM "client_area_member_module_access" a
          WHERE a."membership_id" = m."id" AND a."module_key" = 'approvals'
            AND a."level" <> 'viewer'
        )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "client_area_memberships"
        DROP COLUMN "resp_publicador",
        DROP COLUMN "resp_aprovador",
        DROP COLUMN "resp_financeiro"
    `);
  }
}

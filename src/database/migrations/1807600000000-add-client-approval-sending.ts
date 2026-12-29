import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * F5 (D5/D6): the company the agency reviews before the client approver, and
 * what was actually sent for review, so only that can be published by a Member.
 * Both default to today's behaviour; older requests keep a NULL snapshot.
 */
export class AddClientApprovalSending1807600000000 implements MigrationInterface {
  name = 'AddClientApprovalSending1807600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "social_approval_settings"
        ADD COLUMN "agency_reviews_client_content" boolean NOT NULL DEFAULT false
    `);
    await queryRunner.query(`
      ALTER TABLE "social_approval_requests" ADD COLUMN "reviewed_content" jsonb
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "social_approval_requests" DROP COLUMN "reviewed_content"
    `);
    await queryRunner.query(`
      ALTER TABLE "social_approval_settings"
        DROP COLUMN "agency_reviews_client_content"
    `);
  }
}

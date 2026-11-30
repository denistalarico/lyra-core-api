import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddInboxIgnoredContacts1806100000001
  implements MigrationInterface
{
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE inbox_settings
      ADD COLUMN ignored_contacts jsonb NOT NULL DEFAULT '{}'::jsonb
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE inbox_settings DROP COLUMN ignored_contacts
    `);
  }
}

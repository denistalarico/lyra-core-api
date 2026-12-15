import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddClientAttendanceLock1807100000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE leadflow_client_settings
      ADD COLUMN client_attendance_locked boolean NOT NULL DEFAULT false
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE leadflow_client_settings DROP COLUMN client_attendance_locked
    `);
  }
}

import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * F6 (D15): the agency can show its people to the client as "Equipe [Agência]".
 * Off by default, so nothing changes for anyone who does not turn it on.
 */
export class AddClientAreaAnonymizeTeam1807700000000 implements MigrationInterface {
  name = 'AddClientAreaAnonymizeTeam1807700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "client_area_settings"
        ADD COLUMN "anonymize_team" boolean NOT NULL DEFAULT false
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "client_area_settings" DROP COLUMN "anonymize_team"
    `);
  }
}

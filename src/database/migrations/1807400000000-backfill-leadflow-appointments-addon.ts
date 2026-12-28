import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * F1/D9: Agendamentos became an add-on that is off for new contexts. Every
 * settings row that already exists (Agency and companies) keeps it on, including
 * rows that never had the key, so nobody who uses the agenda loses it.
 */
export class BackfillLeadFlowAppointmentsAddon1807400000000 implements MigrationInterface {
  name = 'BackfillLeadFlowAppointmentsAddon1807400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      UPDATE "leadflow_client_settings"
      SET "enabled_apps" = COALESCE("enabled_apps", '{}'::jsonb) || jsonb_build_object(
        'appointments',
        '{"limit": 1, "instances": []}'::jsonb
          || COALESCE("enabled_apps" -> 'appointments', '{}'::jsonb)
          || '{"enabled": true}'::jsonb
      )
    `);
    await queryRunner.query(`
      UPDATE "leadflow_client_settings"
      SET "enabled_apps" = jsonb_set("enabled_apps", '{appointments,limit}', '1')
      WHERE "enabled_apps" -> 'appointments' ->> 'limit' = '0'
    `);
  }

  /** Data only: the previous values are not kept, and leaving it on is safe. */
  public async down(): Promise<void> {}
}

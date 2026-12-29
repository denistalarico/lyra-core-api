import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * L3/D10: one binding row per agent and channel. The old index allowed one per
 * agent and channel *type*, so an agent on two WhatsApp numbers only kept one.
 * Only relaxes uniqueness; no data changes.
 */
export class AllowAgentBindingPerChannel1808100000000 implements MigrationInterface {
  name = 'AllowAgentBindingPerChannel1808100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_lf_agent_channel_bindings_agent_channel"`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_lf_agent_channel_bindings_agent_channel"
        ON "leadflow_agent_channel_bindings"
        ("agent_id", "channel_key", "external_ref")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_lf_agent_channel_bindings_agent_channel"`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_lf_agent_channel_bindings_agent_channel"
        ON "leadflow_agent_channel_bindings" ("agent_id", "channel_key")`,
    );
  }
}

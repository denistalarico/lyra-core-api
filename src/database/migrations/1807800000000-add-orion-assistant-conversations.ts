import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * F7 (D13) — the private conversation of each client user with the Orion is a
 * `client_conversations` row of kind `assistant`, one per (company, identity).
 * The company's `default` channel keeps being one per company. `orion_turns`
 * accepts the new surface.
 */
export class AddOrionAssistantConversations1807800000000 implements MigrationInterface {
  name = 'AddOrionAssistantConversations1807800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "client_conversations" ADD COLUMN "owner_user_id" uuid NULL
    `);
    await queryRunner.query(`
      ALTER TABLE "client_conversations"
        DROP CONSTRAINT "CK_client_conversations_kind",
        ADD CONSTRAINT "CK_client_conversations_kind"
          CHECK ("kind" IN ('default','assistant')),
        ADD CONSTRAINT "CK_client_conversations_owner"
          CHECK (("kind" = 'assistant') = ("owner_user_id" IS NOT NULL))
    `);
    await queryRunner.query(
      `DROP INDEX "UQ_client_conversations_active_default"`,
    );
    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_client_conversations_active_default"
        ON "client_conversations" ("company_context_id","kind")
        WHERE "status" = 'active' AND "kind" = 'default'
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_client_conversations_active_assistant"
        ON "client_conversations" ("company_context_id","owner_user_id")
        WHERE "status" = 'active' AND "kind" = 'assistant'
    `);
    await queryRunner.query(`
      ALTER TABLE "orion_turns"
        DROP CONSTRAINT "CHK_orion_turns_surface",
        ADD CONSTRAINT "CHK_orion_turns_surface"
          CHECK ("surface" IN ('operations_room','team_chat','client_chat','assistant'))
    `);
  }

  /** Destructive: the private conversations cannot exist in the old shape. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM "client_conversation_messages" WHERE "conversation_id" IN
        (SELECT "id" FROM "client_conversations" WHERE "kind" = 'assistant')
    `);
    await queryRunner.query(
      `DELETE FROM "client_conversations" WHERE "kind" = 'assistant'`,
    );
    await queryRunner.query(
      `DROP INDEX "UQ_client_conversations_active_assistant"`,
    );
    await queryRunner.query(
      `DROP INDEX "UQ_client_conversations_active_default"`,
    );
    await queryRunner.query(`
      ALTER TABLE "client_conversations"
        DROP CONSTRAINT "CK_client_conversations_owner",
        DROP CONSTRAINT "CK_client_conversations_kind",
        ADD CONSTRAINT "CK_client_conversations_kind" CHECK ("kind" IN ('default')),
        DROP COLUMN "owner_user_id"
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_client_conversations_active_default"
        ON "client_conversations" ("company_context_id","kind")
        WHERE "status" = 'active'
    `);
    await queryRunner.query(
      `DELETE FROM "orion_turns" WHERE "surface" = 'assistant'`,
    );
    await queryRunner.query(`
      ALTER TABLE "orion_turns"
        DROP CONSTRAINT "CHK_orion_turns_surface",
        ADD CONSTRAINT "CHK_orion_turns_surface"
          CHECK ("surface" IN ('operations_room','team_chat','client_chat'))
    `);
  }
}

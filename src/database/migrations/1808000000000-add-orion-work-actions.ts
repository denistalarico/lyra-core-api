import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * F10 (D21) — tasks, appointments, Planner pieces and approvals proposed by
 * the Orion. A row is the card, the person's click and its audit trail. It is
 * apart from `leadflow_operations_actions`, which needs LeadFlow settings.
 */
export class AddOrionWorkActions1808000000000 implements MigrationInterface {
  name = 'AddOrionWorkActions1808000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "orion_work_actions" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenant_id" uuid NOT NULL,
        "workspace_id" uuid NOT NULL,
        "agency_client_id" uuid NULL,
        "company_context_id" uuid NULL,
        "user_id" uuid NOT NULL,
        "surface" varchar(24) NOT NULL,
        "agent_id" uuid NULL,
        "intent" varchar(32) NOT NULL,
        "status" varchar(24) NOT NULL DEFAULT 'pending_confirmation',
        "request_text" text NOT NULL,
        "payload" jsonb NOT NULL,
        "result" jsonb NULL,
        "request_key" varchar(200) NOT NULL,
        "revision" integer NOT NULL DEFAULT 1,
        "confirmed_at" timestamptz NULL,
        "cancelled_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CK_orion_work_actions_surface"
          CHECK ("surface" IN ('assistant','operations_room')),
        CONSTRAINT "CK_orion_work_actions_intent"
          CHECK ("intent" IN ('create_task','complete_task','reschedule_appointment','create_content','send_for_approval','schedule_publication','approve','request_changes')),
        CONSTRAINT "CK_orion_work_actions_status"
          CHECK ("status" IN ('pending_confirmation','confirmed','cancelled'))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_orion_work_actions_request"
        ON "orion_work_actions" ("tenant_id","workspace_id","user_id","request_key")
    `);
  }

  /** Destructive: the audit trail of these actions is lost. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "orion_work_actions"`);
  }
}

import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * F8 (D17) — the company's monthly quota of AI analyses and the analyses
 * themselves. A row is the proposal, its confirmation and, once `delivered`,
 * the spent credit; `result_text` is the private answer and may be erased
 * while the row keeps counting.
 */
export class AddOrionAnalyses1807900000000 implements MigrationInterface {
  name = 'AddOrionAnalyses1807900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "client_area_company_settings"
        ADD COLUMN "ai_analyses_per_month" integer NOT NULL DEFAULT 0,
        ADD CONSTRAINT "CK_client_area_company_settings_analyses"
          CHECK ("ai_analyses_per_month" BETWEEN 0 AND 10000)
    `);
    await queryRunner.query(`
      CREATE TABLE "orion_analyses" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenant_id" uuid NOT NULL,
        "workspace_id" uuid NOT NULL,
        "agency_client_id" uuid NOT NULL,
        "company_context_id" uuid NOT NULL,
        "user_id" uuid NOT NULL,
        "surface" varchar(24) NOT NULL,
        "topic" varchar(16) NOT NULL,
        "period" varchar(16) NOT NULL,
        "agent_id" uuid NULL,
        "request_key" varchar(80) NOT NULL,
        "status" varchar(16) NOT NULL DEFAULT 'proposed',
        "attempts" integer NOT NULL DEFAULT 0,
        "result_text" text NULL,
        "started_at" timestamptz NULL,
        "delivered_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CK_orion_analyses_surface"
          CHECK ("surface" IN ('assistant','operations_room')),
        CONSTRAINT "CK_orion_analyses_topic"
          CHECK ("topic" IN ('service','sales','social')),
        CONSTRAINT "CK_orion_analyses_status"
          CHECK ("status" IN ('proposed','running','delivered','cancelled'))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_orion_analyses_request"
        ON "orion_analyses" ("tenant_id","company_context_id","user_id","request_key")
    `);
    await queryRunner.query(`
      CREATE INDEX "IDX_orion_analyses_company_delivered"
        ON "orion_analyses" ("company_context_id","delivered_at")
    `);
  }

  /** Destructive: quotas and spent credits are lost. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "orion_analyses"`);
    await queryRunner.query(`
      ALTER TABLE "client_area_company_settings"
        DROP CONSTRAINT "CK_client_area_company_settings_analyses",
        DROP COLUMN "ai_analyses_per_month"
    `);
  }
}

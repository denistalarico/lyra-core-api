import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * AI-ECO-E2 — `ai_spend_reservations`, one row per paid AI attempt that was
 * authorized (or refused), written before the provider is called. It is the
 * financial control and the future credit wallet's hook; the cost ledger
 * (`ai_operational_costs`) stays the telemetry.
 *
 * Status: `reserved` → `captured` (cost known) | `released` (proven unbilled)
 * | `held` (indeterminate, keeps counting). `denied` never counts.
 *
 * Additive: no other table changes. Re-runnable.
 */
export class CreateAiSpendReservations1808200000000 implements MigrationInterface {
  name = 'CreateAiSpendReservations1808200000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_spend_reservations" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "reservation_key" varchar(200) NOT NULL,
        "tenant_id" uuid NOT NULL,
        "workspace_id" uuid NOT NULL,
        "agency_client_id" uuid,
        "company_context_id" uuid,
        "feature" varchar(60) NOT NULL,
        "source_domain" varchar(60) NOT NULL,
        "economic_class" varchar(16) NOT NULL,
        "logical_id" varchar(160) NOT NULL,
        "provider" varchar(80) NOT NULL,
        "model" varchar(160),
        "mode" varchar(8) NOT NULL,
        "status" varchar(10) NOT NULL,
        "denial_reason" varchar(40),
        "reserved_usd" numeric(18,6),
        "captured_usd" numeric(18,6),
        "overrun_usd" numeric(18,6),
        "note" varchar(40),
        "ledger_source_type" varchar(60),
        "ledger_source_id" varchar(160),
        "expires_at" timestamptz NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "settled_at" timestamptz,
        CONSTRAINT "CK_ai_spend_reservations_mode"
          CHECK ("mode" IN ('observe', 'enforce')),
        CONSTRAINT "CK_ai_spend_reservations_status"
          CHECK ("status" IN
            ('reserved', 'captured', 'released', 'held', 'denied')),
        CONSTRAINT "CK_ai_spend_reservations_captured"
          CHECK (("status" = 'captured') = ("captured_usd" IS NOT NULL))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_ai_spend_reservations_active_key"
        ON "ai_spend_reservations" ("reservation_key")
        WHERE "status" IN ('reserved', 'captured', 'held')
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_ai_spend_reservations_month"
        ON "ai_spend_reservations" ("created_at")
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_ai_spend_reservations_open"
        ON "ai_spend_reservations" ("expires_at")
        WHERE "status" IN ('reserved', 'held')
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "ai_spend_reservations"`);
  }
}

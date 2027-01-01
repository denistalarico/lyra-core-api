import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * AI-ECO-E3.1 — the AI credit wallet. Commercial units (integers), apart from
 * the providers' cost in USD (`ai_operational_costs`, `ai_spend_reservations`).
 *
 * - `ai_credit_wallets`: one per beneficiary, a stable platform tenant id (the
 *   agency's own, or the managed tenant of a client).
 * - `ai_credit_lots`: credits of one category and origin. `available` and
 *   `reserved` move only through entries, and can never go below zero.
 * - `ai_credit_entries`: the ledger. Append-only.
 * - `ai_credit_operations`: grants, adjustments and reversals, idempotent.
 * - `ai_credit_reservations`: one consumption, held before a paid attempt and
 *   settled by the immutable id of its E2 spend reservation. A debit cannot
 *   exist without its evidence.
 * - `ai_attempt_receipts`: what an asynchronous attempt cost, written apart
 *   from its settlement so a lost capture can be recovered per attempt.
 *
 * Additive: no existing table changes. No foreign key to a tenant or client:
 * the ledger outlives them. Re-runnable.
 */
export class CreateAiCreditWallet1808300000000 implements MigrationInterface {
  name = 'CreateAiCreditWallet1808300000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_credit_wallets" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "beneficiary_tenant_id" uuid NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "UQ_ai_credit_wallets_beneficiary"
          UNIQUE ("beneficiary_tenant_id")
      )
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_credit_lots" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "wallet_id" uuid NOT NULL REFERENCES "ai_credit_wallets" ("id"),
        "category" varchar(12) NOT NULL,
        "origin" varchar(8) NOT NULL,
        "expires_at" timestamptz,
        "granted" bigint NOT NULL,
        "available" bigint NOT NULL DEFAULT 0,
        "reserved" bigint NOT NULL DEFAULT 0,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "UQ_ai_credit_lots_wallet" UNIQUE ("id", "wallet_id"),
        CONSTRAINT "CK_ai_credit_lots_category"
          CHECK ("category" IN ('purchased', 'included', 'promotional')),
        CONSTRAINT "CK_ai_credit_lots_origin"
          CHECK ("origin" IN ('manual', 'plan', 'purchase')
                 AND ("category" = 'purchased') = ("origin" = 'purchase')),
        CONSTRAINT "CK_ai_credit_lots_balance"
          CHECK ("granted" > 0 AND "available" >= 0 AND "reserved" >= 0)
      )
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_credit_operations" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "operation_key" varchar(200) NOT NULL,
        "fingerprint" char(64) NOT NULL,
        "kind" varchar(20) NOT NULL,
        "wallet_id" uuid NOT NULL REFERENCES "ai_credit_wallets" ("id"),
        "actor_admin_id" uuid,
        "reason" varchar(500) NOT NULL,
        "source_reference" varchar(160),
        "payer_tenant_id" uuid,
        "contracting_tenant_id" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "UQ_ai_credit_operations_key" UNIQUE ("operation_key"),
        CONSTRAINT "CK_ai_credit_operations_kind" CHECK ("kind" IN
          ('grant_manual', 'grant_plan', 'grant_purchase', 'adjust', 'reversal'))
      )
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_credit_reservations" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "wallet_id" uuid NOT NULL REFERENCES "ai_credit_wallets" ("id"),
        "spend_reservation_id" uuid NOT NULL,
        "tenant_id" uuid NOT NULL,
        "workspace_id" uuid NOT NULL,
        "agency_client_id" uuid,
        "company_context_id" uuid,
        "executor_user_id" varchar(64),
        "feature" varchar(60) NOT NULL,
        "logical_id" varchar(160) NOT NULL,
        "rate_card_version" varchar(60) NOT NULL,
        "rate" jsonb NOT NULL,
        "amount" bigint NOT NULL,
        "captured" bigint,
        "refunded" bigint NOT NULL DEFAULT 0,
        "status" varchar(10) NOT NULL,
        "evidence" jsonb,
        "note" varchar(40),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "settled_at" timestamptz,
        CONSTRAINT "UQ_ai_credit_reservations_spend"
          UNIQUE ("spend_reservation_id"),
        CONSTRAINT "UQ_ai_credit_reservations_wallet" UNIQUE ("id", "wallet_id"),
        CONSTRAINT "CK_ai_credit_reservations_status"
          CHECK ("status" IN ('reserved', 'captured', 'released')),
        CONSTRAINT "CK_ai_credit_reservations_amounts"
          CHECK ("amount" > 0
                 AND ("status" = 'captured') = ("captured" IS NOT NULL)
                 AND ("captured" IS NULL OR "captured" BETWEEN 0 AND "amount")
                 AND "refunded" BETWEEN 0 AND COALESCE("captured", 0)),
        CONSTRAINT "CK_ai_credit_reservations_evidence"
          CHECK ("status" <> 'captured' OR "evidence" IS NOT NULL)
      )
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_credit_entries" (
        "seq" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        "wallet_id" uuid NOT NULL,
        "lot_id" uuid NOT NULL,
        "entry_type" varchar(16) NOT NULL,
        "available_delta" bigint NOT NULL,
        "reserved_delta" bigint NOT NULL,
        "operation_id" uuid REFERENCES "ai_credit_operations" ("id"),
        "reservation_id" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "FK_ai_credit_entries_lot" FOREIGN KEY ("lot_id", "wallet_id")
          REFERENCES "ai_credit_lots" ("id", "wallet_id"),
        CONSTRAINT "FK_ai_credit_entries_reservation"
          FOREIGN KEY ("reservation_id", "wallet_id")
          REFERENCES "ai_credit_reservations" ("id", "wallet_id"),
        CONSTRAINT "CK_ai_credit_entries_shape" CHECK (CASE "entry_type"
          WHEN 'grant_manual' THEN "available_delta" > 0 AND "reserved_delta" = 0
               AND "operation_id" IS NOT NULL
          WHEN 'grant_plan' THEN "available_delta" > 0 AND "reserved_delta" = 0
               AND "operation_id" IS NOT NULL
          WHEN 'grant_purchase' THEN "available_delta" > 0 AND "reserved_delta" = 0
               AND "operation_id" IS NOT NULL
          WHEN 'reserve' THEN "available_delta" < 0
               AND "reserved_delta" = -"available_delta"
               AND "reservation_id" IS NOT NULL
          WHEN 'capture' THEN "available_delta" = 0 AND "reserved_delta" < 0
               AND "reservation_id" IS NOT NULL
          WHEN 'release' THEN "available_delta" > 0
               AND "reserved_delta" = -"available_delta"
               AND "reservation_id" IS NOT NULL
          WHEN 'expire' THEN "available_delta" < 0 AND "reserved_delta" = 0
          WHEN 'reversal' THEN "available_delta" <> 0 AND "reserved_delta" = 0
               AND "operation_id" IS NOT NULL
          WHEN 'adjust' THEN "available_delta" <> 0 AND "reserved_delta" = 0
               AND "operation_id" IS NOT NULL
          ELSE false END)
      )
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_attempt_receipts" (
        "spend_reservation_id" uuid PRIMARY KEY,
        "cost_usd" numeric(18,6) NOT NULL,
        "evidence" jsonb NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);

    for (const [name, table, columns, where] of [
      ['IDX_ai_credit_lots_wallet', 'ai_credit_lots', '"wallet_id"', ''],
      [
        'IDX_ai_credit_lots_expiry',
        'ai_credit_lots',
        '"expires_at"',
        'WHERE "available" > 0 AND "expires_at" IS NOT NULL',
      ],
      [
        'IDX_ai_credit_entries_wallet',
        'ai_credit_entries',
        '"wallet_id", "seq"',
        '',
      ],
      [
        'IDX_ai_credit_entries_reservation',
        'ai_credit_entries',
        '"reservation_id"',
        'WHERE "reservation_id" IS NOT NULL',
      ],
      [
        'IDX_ai_credit_reservations_open',
        'ai_credit_reservations',
        '"created_at"',
        `WHERE "status" = 'reserved'`,
      ],
      [
        'IDX_ai_credit_reservations_wallet',
        'ai_credit_reservations',
        '"wallet_id", "settled_at"',
        '',
      ],
    ])
      await queryRunner.query(
        `CREATE INDEX IF NOT EXISTS "${name}" ON "${table}" (${columns}) ${where}`,
      );

    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION ai_credit_apply_entry() RETURNS trigger AS $$
      BEGIN
        UPDATE ai_credit_lots
           SET available = available + NEW.available_delta,
               reserved = reserved + NEW.reserved_delta
         WHERE id = NEW.lot_id AND wallet_id = NEW.wallet_id;
        RETURN NEW;
      END $$ LANGUAGE plpgsql
    `);
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION ai_credit_append_only() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
      END $$ LANGUAGE plpgsql
    `);
    // reserved -> captured | released. A captured one only gains refunds.
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION ai_credit_reservation_transition()
      RETURNS trigger AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'ai_credit_reservations is append-only';
        END IF;
        IF (NEW.id, NEW.wallet_id, NEW.spend_reservation_id, NEW.tenant_id,
            NEW.workspace_id, NEW.agency_client_id, NEW.company_context_id,
            NEW.executor_user_id, NEW.feature, NEW.logical_id,
            NEW.rate_card_version, NEW.rate, NEW.amount, NEW.created_at)
           IS DISTINCT FROM
           (OLD.id, OLD.wallet_id, OLD.spend_reservation_id, OLD.tenant_id,
            OLD.workspace_id, OLD.agency_client_id, OLD.company_context_id,
            OLD.executor_user_id, OLD.feature, OLD.logical_id,
            OLD.rate_card_version, OLD.rate, OLD.amount, OLD.created_at)
        THEN
          RAISE EXCEPTION 'ai credit reservation identity is immutable';
        END IF;
        IF OLD.status = 'released'
           OR (OLD.status = 'captured' AND (
                 NEW.status <> 'captured' OR NEW.captured <> OLD.captured
                 OR NEW.evidence IS DISTINCT FROM OLD.evidence
                 OR NEW.refunded < OLD.refunded))
        THEN
          RAISE EXCEPTION 'invalid ai credit reservation transition';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql
    `);
    for (const [trigger, table, timing, fn] of [
      [
        'TR_ai_credit_entries_apply',
        'ai_credit_entries',
        'AFTER INSERT',
        'ai_credit_apply_entry',
      ],
      [
        'TR_ai_credit_entries_immutable',
        'ai_credit_entries',
        'BEFORE UPDATE OR DELETE',
        'ai_credit_append_only',
      ],
      [
        'TR_ai_credit_operations_immutable',
        'ai_credit_operations',
        'BEFORE UPDATE OR DELETE',
        'ai_credit_append_only',
      ],
      [
        'TR_ai_credit_reservations_transition',
        'ai_credit_reservations',
        'BEFORE UPDATE OR DELETE',
        'ai_credit_reservation_transition',
      ],
    ]) {
      await queryRunner.query(
        `DROP TRIGGER IF EXISTS "${trigger}" ON "${table}"`,
      );
      await queryRunner.query(
        `CREATE TRIGGER "${trigger}" ${timing} ON "${table}"
           FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
      );
    }
  }

  /** Destroys the credit history: only where nothing was ever granted. */
  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [
      'ai_attempt_receipts',
      'ai_credit_entries',
      'ai_credit_reservations',
      'ai_credit_operations',
      'ai_credit_lots',
      'ai_credit_wallets',
    ])
      await queryRunner.query(`DROP TABLE IF EXISTS "${table}"`);
    for (const fn of [
      'ai_credit_apply_entry',
      'ai_credit_append_only',
      'ai_credit_reservation_transition',
    ])
      await queryRunner.query(`DROP FUNCTION IF EXISTS ${fn}()`);
  }
}

import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * PRIV-01 (2026-11-28) — Unified Privacy Foundations. Additive only; no row
 * is rewritten, no status renamed, no decision created or promoted.
 *
 * 1. `leadflow_telemetry_consents.actor_capacity` — the capacity the actor
 *    acted in (own context / on behalf of a managed client, Owner / Admin).
 *    NULL on every pre-existing row = unknown; never backfilled.
 * 2. `leadflow_telemetry_consent_notices.jurisdiction` — legal jurisdiction
 *    of the text, `BR` for every existing row (initial market). The unique
 *    key stays (purpose, version, locale) on purpose (see the entity).
 * 3. Append-only for EVERY decision row. Before, the trigger only protected
 *    Client Area rows (`company_context_id IS NOT NULL`), so Agency rows could
 *    be updated or deleted. The trigger name is kept (tests and tooling refer
 *    to it); only the function body changes.
 * 4. Notice immutability: the legal content of a notice (purpose, version,
 *    locale, jurisdiction, title, body, hash, categories, retention, k,
 *    effective date) can no longer change in place, and a notice referenced
 *    by any decision cannot be deleted. `legal_review_status` and `status`
 *    stay updatable: approval and retirement are data operations.
 */
export class PrivacyFoundations1806000000000 implements MigrationInterface {
  name = 'PrivacyFoundations1806000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "leadflow_telemetry_consents" ADD COLUMN IF NOT EXISTS "actor_capacity" varchar(40) NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "leadflow_telemetry_consents" DROP CONSTRAINT IF EXISTS "CK_lf_telemetry_consent_actor_capacity"`,
    );
    await queryRunner.query(
      `ALTER TABLE "leadflow_telemetry_consents" ADD CONSTRAINT "CK_lf_telemetry_consent_actor_capacity" CHECK ("actor_capacity" IS NULL OR "actor_capacity" IN ('agency_owner_own_context','agency_owner_on_behalf_of_client','agency_admin_on_behalf_of_client','client_owner_own_company'))`,
    );
    await queryRunner.query(
      `ALTER TABLE "leadflow_telemetry_consent_notices" ADD COLUMN IF NOT EXISTS "jurisdiction" varchar(8) NOT NULL DEFAULT 'BR'`,
    );

    await queryRunner.query(`CREATE OR REPLACE FUNCTION client_area_consent_append_only() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        RAISE EXCEPTION 'Privacy decisions are append-only' USING ERRCODE='23514';
      END $body$`);
    await queryRunner.query(
      `DROP TRIGGER IF EXISTS client_area_consent_append_only ON leadflow_telemetry_consents`,
    );
    await queryRunner.query(
      `CREATE TRIGGER client_area_consent_append_only BEFORE UPDATE OR DELETE ON leadflow_telemetry_consents FOR EACH ROW EXECUTE FUNCTION client_area_consent_append_only()`,
    );

    await queryRunner.query(`CREATE OR REPLACE FUNCTION privacy_notice_immutable() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          IF EXISTS (SELECT 1 FROM leadflow_telemetry_consents c WHERE c.notice_id = OLD.id) THEN
            RAISE EXCEPTION 'Privacy notices referenced by decisions are immutable' USING ERRCODE='23514';
          END IF;
          RETURN OLD;
        END IF;
        IF NEW.purpose_key IS DISTINCT FROM OLD.purpose_key
          OR NEW.version IS DISTINCT FROM OLD.version
          OR NEW.locale IS DISTINCT FROM OLD.locale
          OR NEW.jurisdiction IS DISTINCT FROM OLD.jurisdiction
          OR NEW.title IS DISTINCT FROM OLD.title
          OR NEW.body IS DISTINCT FROM OLD.body
          OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
          OR NEW.categories IS DISTINCT FROM OLD.categories
          OR NEW.retention_days IS DISTINCT FROM OLD.retention_days
          OR NEW.k_anonymity_threshold IS DISTINCT FROM OLD.k_anonymity_threshold
          OR NEW.effective_at IS DISTINCT FROM OLD.effective_at THEN
          RAISE EXCEPTION 'Privacy notice content is immutable; publish a new version' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
      END $body$`);
    await queryRunner.query(
      `DROP TRIGGER IF EXISTS privacy_notice_immutable ON leadflow_telemetry_consent_notices`,
    );
    await queryRunner.query(
      `CREATE TRIGGER privacy_notice_immutable BEFORE UPDATE OR DELETE ON leadflow_telemetry_consent_notices FOR EACH ROW EXECUTE FUNCTION privacy_notice_immutable()`,
    );
  }

  /**
   * Restores the pre-PRIV-01 trigger behaviour. The two additive columns are
   * kept: dropping them would destroy recorded evidence (actor capacity).
   */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TRIGGER IF EXISTS privacy_notice_immutable ON leadflow_telemetry_consent_notices`,
    );
    await queryRunner.query(
      `DROP FUNCTION IF EXISTS privacy_notice_immutable()`,
    );
    await queryRunner.query(`CREATE OR REPLACE FUNCTION client_area_consent_append_only() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN IF OLD.company_context_id IS NOT NULL THEN RAISE EXCEPTION 'Client Area consent is append-only' USING ERRCODE='23514'; END IF;
      IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW; END $body$`);
  }
}

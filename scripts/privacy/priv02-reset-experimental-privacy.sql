-- PRIV-02 — controlled reset of EXPERIMENTAL privacy and contribution records.
--
-- NOT TO BE RUN IN PRIV-02. Execution is a PRIV-04 decision, after checking
-- the rows listed by the inventory below and taking a verified backup.
-- Reference: docs/legal/privacy-data-protection.md §12.
--
-- Why: until the launch of the definitive notices, every privacy decision in
-- production is experimental (the platform owner's own company only). The
-- target state at launch is: every company `not_configured`, no pseudonym,
-- no contributed fact.
--
-- What it deletes (privacy/contribution data ONLY):
--   leadflow_product_telemetry_daily   pseudonymous contribution facts
--   leadflow_telemetry_identity_links  pseudonym ↔ company links
--   leadflow_telemetry_audit_events    telemetry audit of experimental decisions
--   leadflow_telemetry_consents        every decision row (append-only table)
--   audit_change_events                ONLY rows with entity_type = 'consent'
--
-- What it never touches: notices (versioned texts stay as history; provisional
-- and pending ones are never legally eligible in production), operational data
-- of LeadFlow, Social and Agency, the append-only/immutability triggers
-- themselves (they are bypassed for this transaction only, never dropped).
--
-- Usage (dry run by default — ends in ROLLBACK):
--   psql "$AGENCY_DATABASE_URL" -v apply=0 -f scripts/privacy/priv02-reset-experimental-privacy.sql
-- To apply (PRIV-04 only, after review and backup):
--   psql "$AGENCY_DATABASE_URL" -v apply=1 -f scripts/privacy/priv02-reset-experimental-privacy.sql
--
-- Requires a role allowed to set `session_replication_role` (superuser).

\set ON_ERROR_STOP on
\if :{?apply}
\else
  \set apply 0
\endif

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Serialise against any decision/collection in flight.
LOCK TABLE leadflow_telemetry_consents,
           leadflow_telemetry_identity_links,
           leadflow_product_telemetry_daily,
           leadflow_telemetry_audit_events
  IN SHARE ROW EXCLUSIVE MODE;

\echo '== Inventory BEFORE (review every row) =='
SELECT purpose_key, status, context_type,
       (company_context_id IS NULL) AS company_null,
       actor_surface, COUNT(*) AS rows
  FROM leadflow_telemetry_consents
 GROUP BY 1, 2, 3, 4, 5
 ORDER BY 1, 2;
SELECT 'facts' AS kind, COUNT(*) FROM leadflow_product_telemetry_daily
UNION ALL SELECT 'identity_links', COUNT(*) FROM leadflow_telemetry_identity_links
UNION ALL SELECT 'telemetry_audit', COUNT(*) FROM leadflow_telemetry_audit_events
UNION ALL SELECT 'consent_change_audit', COUNT(*) FROM audit_change_events WHERE entity_type = 'consent';

-- Append-only triggers are bypassed for THIS transaction only.
SET LOCAL session_replication_role = 'replica';
DELETE FROM leadflow_product_telemetry_daily;
DELETE FROM leadflow_telemetry_identity_links;
DELETE FROM leadflow_telemetry_audit_events;
DELETE FROM leadflow_telemetry_consents;
DELETE FROM audit_change_events WHERE entity_type = 'consent';
SET LOCAL session_replication_role = 'origin';

\echo '== Inventory AFTER (all must be 0) =='
SELECT 'consents' AS kind, COUNT(*) FROM leadflow_telemetry_consents
UNION ALL SELECT 'facts', COUNT(*) FROM leadflow_product_telemetry_daily
UNION ALL SELECT 'identity_links', COUNT(*) FROM leadflow_telemetry_identity_links
UNION ALL SELECT 'telemetry_audit', COUNT(*) FROM leadflow_telemetry_audit_events
UNION ALL SELECT 'consent_change_audit', COUNT(*) FROM audit_change_events WHERE entity_type = 'consent';

\echo '== Notices are kept (history), shown for reference =='
SELECT purpose_key, version, status, legal_review_status
  FROM leadflow_telemetry_consent_notices
 ORDER BY 1, 2;

\if :apply
  \echo 'APPLY=1 → COMMIT'
  COMMIT;
\else
  \echo 'Dry run (apply=0) → ROLLBACK, nothing changed'
  ROLLBACK;
\endif

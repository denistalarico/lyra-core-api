import type { DataSource } from 'typeorm';
import { assertSafePostgresTarget } from './postgres-integration-guard';

/**
 * Scoped cleanup for specs that need real commits.
 *
 * These suites cannot run inside one transaction — they exercise concurrent
 * claims, advisory locks and services that open their own connections, none of
 * which can see uncommitted rows. So they commit, and something has to clean up
 * afterwards. Until 2026-08-26 that something was
 * `TRUNCATE <table-list> RESTART IDENTITY CASCADE`, which is scoped to nothing
 * at all: it emptied the tables for every tenant in the database, and on a
 * shared database that means every customer.
 *
 * The replacement deletes by `tenant_id`. Each of these specs builds its
 * fixtures under a single module-level `randomUUID()`, so a delete scoped to
 * that value removes exactly what the spec created and cannot reach a row it
 * did not write — on any database, including the one it must never be pointed
 * at again.
 *
 * `RESTART IDENTITY` is not replaced by anything because nothing needed it:
 * every id in these tables is a UUID supplied by the caller.
 */

/**
 * Delete order for the tables these fixtures touch: referencing tables first.
 *
 * A single list rather than per-spec ordering, so a spec author picks tables
 * and never has to reason about foreign keys. Two pairs are mutually
 * dependent — `leadflow_agents` ↔ `leadflow_agent_versions` and
 * `leadflow_automations` ↔ `leadflow_automation_versions`, each parent holding
 * a `published_version_id`. Both cycles are broken the same way: delete the
 * parent first and let its children go by `ON DELETE CASCADE`. The version
 * tables stay listed afterwards so a spec that names only the child still
 * cleans up, and so the list reads as the complete inventory it is.
 */
export const FIXTURE_DELETE_ORDER: readonly string[] = [
  'inbox_governed_actions',
  // IX3: agent actions reference comments; both reference inbox_channels.
  'inbox_comment_agent_actions',
  'inbox_comments',
  'inbox_comment_contents',
  'inbox_autonomy_controls',
  'inbox_meta_operations',
  'inbox_channel_lifecycle_requests',
  'inbox_channel_contact_identities',
  'inbox_provider_usage_ledger',
  'inbox_media_derivatives',
  'inbox_media_assets',
  'inbox_agent_decisions',
  'inbox_processing_batches',
  'inbox_conversation_events',
  'inbox_conversation_participants',
  'inbox_attribution_observations',
  'inbox_messages',
  'inbox_conversations',
  'inbox_domain_outbox',
  'leadflow_operations_room_event_outbox',
  'leadflow_agents',
  'leadflow_agent_versions',
  'leadflow_agent_channel_bindings',
  'leadflow_agent_operational_state',
  'inbox_channels',
  // IX2: no foreign keys; scoped by tenant like inbox_settings.
  'inbox_followup_templates',
  'leadflow_automation_run_attempts',
  'leadflow_automation_runs',
  'leadflow_automations',
  'leadflow_automation_versions',
  'leadflow_event_deliveries',
  // Settings before templates: `leadflow_client_settings.business_mode_template_id`
  // references `leadflow_business_mode_templates`. Both are tenant-scoped for a
  // fixture's purposes — the system templates that ship with the platform have
  // `tenant_id IS NULL` and are therefore untouchable by a tenant-scoped delete,
  // which is what keeps a spec from removing the shared catalog.
  'leadflow_client_settings',
  'leadflow_business_mode_templates',
  // After the settings that reference it: `leadflow_client_settings.
  // agency_client_id` carries a foreign key to `agency_clients`, so a fixture
  // that creates managed-client contexts has to unwind in this order.
  // Company contexts reference both `agency_clients` and `contacts`.
  'agency_client_company_contexts',
  'agency_clients',
  // Telemetry consent and audit. Both are tenant-scoped, so the delete below
  // reaches them normally.
  //
  // `leadflow_telemetry_identity_links` is the last row holding a scope's
  // pseudonym, so it must be deleted AFTER a spec has used that pseudonym to
  // clear its own `leadflow_product_telemetry_daily` rows. That fact table is
  // deliberately absent from this list and cannot be added to it: it has no
  // `tenant_id` column at all — separating the facts from the identity is the
  // whole point of the pseudonym — so a tenant-scoped delete has nothing to
  // match on. A spec that writes contributions cleans them up by pseudonym
  // itself, which is exactly the shape `eraseContribution` uses in production.
  'leadflow_telemetry_consents',
  'leadflow_telemetry_audit_events',
  'leadflow_telemetry_identity_links',
  'platform_permission_audit_events',
  // No foreign keys to contacts or opportunities; children (participants,
  // reminders) are not written by any fixture yet.
  'scheduled_items',
  'crm_opportunity_tags',
  'crm_opportunity_events',
  'crm_opportunities',
  'crm_stages',
  'crm_pipelines',
  // Submissions reference their form.
  'form_submissions',
  'forms',
  'contacts',
  // Social Ads. The three child tables carry `ON DELETE CASCADE` foreign keys
  // to `social_ad_account_connections`, so the connection has to go last —
  // deleting it first would cascade rows away that a cross-domain fixture may
  // still be asserting against.
  // Before the three tables it references: observations carry foreign keys to
  // the ad entity, the connection and the sync run.
  'social_ad_destination_observations',
  'social_ad_metrics_daily',
  'social_ad_entities',
  'social_ad_sync_runs',
  'social_ad_account_connections',
];

/**
 * Remove every fixture row this tenant owns, in an order the foreign keys
 * accept.
 *
 * One transaction, so a failure midway leaves the database as it was rather
 * than half-cleaned — a half-cleaned fixture is what makes the *next* test
 * fail, several files away from the cause.
 */
export async function deleteFixtureTenant(
  dataSource: DataSource,
  tenantId: string,
  tables: readonly string[],
): Promise<void> {
  const unknown = tables.filter(
    (table) => !FIXTURE_DELETE_ORDER.includes(table),
  );

  if (unknown.length > 0) {
    // Refusing beats guessing: an unlisted table has no established position
    // among the foreign keys, and appending it blindly would produce a cleanup
    // that fails only when that table happens to hold a row.
    throw new Error(
      `deleteFixtureTenant: add ${unknown.join(', ')} to FIXTURE_DELETE_ORDER ` +
        `at the position its foreign keys require.`,
    );
  }

  const ordered = FIXTURE_DELETE_ORDER.filter((table) =>
    tables.includes(table),
  );

  await dataSource.transaction(async (manager) => {
    for (const table of ordered) {
      if (
        table === 'crm_opportunity_events' ||
        // PRIV-01: every privacy decision row is append-only now (not only
        // Client Area rows), so fixture cleanup needs the same bypass.
        table === 'leadflow_telemetry_consents'
      ) {
        // This table deliberately rejects UPDATE and DELETE. Integration
        // fixtures still need to remove their own tenant-scoped history, but
        // bypassing that trigger is acceptable only after proving that both
        // configured databases are disposable test/development targets.
        assertSafePostgresTarget();
        await manager.query(`SET LOCAL session_replication_role = 'replica'`);
        await manager.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [
          tenantId,
        ]);
        await manager.query(`SET LOCAL session_replication_role = 'origin'`);
        continue;
      }

      await manager.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [
        tenantId,
      ]);
    }
  });
}

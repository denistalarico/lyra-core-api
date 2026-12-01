import type { MigrationInterface, QueryRunner } from 'typeorm';

const previousActions =
  "'invited','invitation_resent','invitation_revoked','invitation_accepted','invitation_acceptance_blocked','role_changed','membership_revoked','access_removed','module_access_changed','owner_transferred'";

/**
 * Client Area access prepared by the agency (2026-12-01).
 *
 * The agency creates the client's login with an initial password, prepares
 * the environment, and only then sends the credentials. Sending issues a new
 * temporary password, and the client must replace it on the first login.
 * The state is per identity (the password is), so it lives with the other
 * per-identity Client Area preferences. `two_factor_reminded_at` paces the
 * weekly "enable 2FA" notification.
 */
export class ClientAreaProvisionedAccess1806200000000 implements MigrationInterface {
  name = 'ClientAreaProvisionedAccess1806200000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE client_area_identity_preferences
      ADD COLUMN IF NOT EXISTS provisioned_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS provisioned_by_user_id uuid NULL,
      ADD COLUMN IF NOT EXISTS credentials_sent_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS password_change_required boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS two_factor_reminded_at timestamptz NULL`);
    await q.query(
      `ALTER TABLE client_area_member_events DROP CONSTRAINT IF EXISTS "CK_client_area_member_events_action"`,
    );
    await q.query(
      `ALTER TABLE client_area_member_events ADD CONSTRAINT "CK_client_area_member_events_action" CHECK (action IN (${previousActions},'access_provisioned','credentials_sent'))`,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE client_area_member_events DROP CONSTRAINT IF EXISTS "CK_client_area_member_events_action"`,
    );
    await q.query(
      `ALTER TABLE client_area_member_events ADD CONSTRAINT "CK_client_area_member_events_action" CHECK (action IN (${previousActions})) NOT VALID`,
    );
    await q.query(`ALTER TABLE client_area_identity_preferences
      DROP COLUMN IF EXISTS two_factor_reminded_at,
      DROP COLUMN IF EXISTS password_change_required,
      DROP COLUMN IF EXISTS credentials_sent_at,
      DROP COLUMN IF EXISTS provisioned_by_user_id,
      DROP COLUMN IF EXISTS provisioned_at`);
  }
}

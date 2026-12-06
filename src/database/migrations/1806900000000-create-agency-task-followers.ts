import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 2026-12-06 — Followers per task. Following decides what a Member sees in
 * Projects (Agency and Client Area): the tasks they follow, created or are
 * responsible for, and every task of a project they follow. The client's Owner
 * follows every task of their company automatically; only the agency's Owner
 * removes that follow.
 *
 * Backfill: the active client Owners follow every task that already carries
 * their client (run after 1806800000000, which aligns `client_id`).
 * `user_name` stays empty on automatic rows: the name is read from the profile.
 */
export class CreateAgencyTaskFollowers1806900000000 implements MigrationInterface {
  name = 'CreateAgencyTaskFollowers1806900000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE TABLE IF NOT EXISTS agency_task_followers (
         id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
         tenant_id uuid NOT NULL,
         workspace_id uuid NOT NULL,
         task_id uuid NOT NULL REFERENCES agency_tasks(id) ON DELETE CASCADE,
         user_id uuid NOT NULL,
         user_name varchar(160) NOT NULL DEFAULT '',
         created_at timestamptz NOT NULL DEFAULT now(),
         CONSTRAINT uq_agency_task_followers_task_user UNIQUE (task_id, user_id)
       )`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS idx_agency_task_followers_user
         ON agency_task_followers (tenant_id, workspace_id, user_id)`,
    );
    await q.query(
      `INSERT INTO agency_task_followers (tenant_id, workspace_id, task_id, user_id)
       SELECT DISTINCT task.tenant_id, task.workspace_id, task.id, membership.user_id
         FROM agency_tasks task
         JOIN client_area_memberships membership
           ON membership.tenant_id = task.tenant_id
          AND membership.workspace_id = task.workspace_id
          AND membership.agency_client_id = task.client_id
          AND membership.role = 'client_owner'
          AND membership.status = 'active'
       ON CONFLICT (task_id, user_id) DO NOTHING`,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS agency_task_followers`);
  }
}

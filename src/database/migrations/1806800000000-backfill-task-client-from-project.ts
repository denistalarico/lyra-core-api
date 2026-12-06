import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 2026-12-06 — Tasks created inside a client's project without a client of
 * their own (`client_id` NULL) never reached that client's Client Area, which
 * confines tasks by `agency_tasks.client_id`. The project's client now wins
 * on create, on move and when the project's client changes; this aligns the
 * rows written before that. Projects without a client are left alone.
 * Irreversible by design: the previous NULLs carried no information.
 */
export class BackfillTaskClientFromProject1806800000000 implements MigrationInterface {
  name = 'BackfillTaskClientFromProject1806800000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(
      `UPDATE agency_tasks task
          SET client_id = project.client_id
         FROM agency_projects project
        WHERE project.id = task.project_id
          AND project.tenant_id = task.tenant_id
          AND project.workspace_id = task.workspace_id
          AND project.client_id IS NOT NULL
          AND task.client_id IS DISTINCT FROM project.client_id`,
    );
  }

  async down(): Promise<void> {}
}

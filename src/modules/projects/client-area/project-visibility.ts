import { hasModuleWideAccess } from '../../../common/context/module-access';
import type { ProjectRequestContext } from './projects-client-area.context';

/**
 * 2026-12-06 — Followers decide what a Member sees in Projects.
 *
 * - Agency: Owner/Admin and the Manager level see every project; a Member sees
 *   only what they follow.
 * - Client Area: the client's Owner and the Manager level see every project of
 *   their company (the company filter still applies); a Member sees only what
 *   they follow.
 *
 * "Follows" a task: follower of the task or of its project, created it, is
 * responsible for it, or owns its project. "Follows" a project: owns or
 * follows it, or follows one of its open tasks.
 */
export const followsOnly = (context: ProjectRequestContext) =>
  context.clientArea
    ? context.clientArea.followersOnly === true
    : !hasModuleWideAccess(context, 'projects');

/** Client Area Member: neither the client's Owner nor at the Manager level. */
export const clientAreaFollowsOnly = (context: {
  accountRole?: string;
  memberAccess?: { agency_projects?: { level?: string | null } };
}) =>
  context.accountRole !== 'client_owner' &&
  context.memberAccess?.agency_projects?.level !== 'manager';

/** Assignees and project owners may hold the team-member id instead of the user id. */
const isMe = (column: string, user: string) =>
  `(${column} = ${user} OR ${column} IN (SELECT vis_member.id FROM team_members vis_member WHERE vis_member.user_id = ${user}))`;

const followsTaskDirectly = (task: string, user: string) =>
  `(${task}.created_by_id = ${user}
    OR ${isMe(`${task}.assignee_id`, user)}
    OR EXISTS (SELECT 1 FROM agency_task_followers vis_tf WHERE vis_tf.task_id = ${task}.id AND vis_tf.user_id = ${user}))`;

/** `user` is a bound parameter: `:visUserId` in a query builder, `$n` in raw SQL. */
export const followedTaskSql = (task: string, user = ':visUserId') =>
  `(${followsTaskDirectly(task, user)}
    OR EXISTS (SELECT 1 FROM agency_project_followers vis_pf WHERE vis_pf.project_id = ${task}.project_id AND vis_pf.user_id = ${user})
    OR EXISTS (SELECT 1 FROM agency_projects vis_p WHERE vis_p.id = ${task}.project_id AND ${isMe('vis_p.owner_id', user)}))`;

export const followedProjectSql = (project: string, user = ':visUserId') =>
  `(${isMe(`${project}.owner_id`, user)}
    OR EXISTS (SELECT 1 FROM agency_project_followers vis_pf WHERE vis_pf.project_id = ${project}.id AND vis_pf.user_id = ${user})
    OR EXISTS (SELECT 1 FROM agency_tasks vis_t WHERE vis_t.project_id = ${project}.id AND vis_t.archived_at IS NULL AND ${followsTaskDirectly('vis_t', user)}))`;

type Query = (sql: string, params: unknown[]) => Promise<unknown[]>;

/** Ids the user follows, for lists read with `find` (boards). */
export async function followedIds(
  query: Query,
  context: ProjectRequestContext,
  kind: 'task' | 'project',
): Promise<Set<string>> {
  const table = kind === 'task' ? 'agency_tasks' : 'agency_projects';
  const predicate =
    kind === 'task'
      ? followedTaskSql('vis_row', '$3')
      : followedProjectSql('vis_row', '$3');
  const rows = (await query(
    `SELECT vis_row.id FROM ${table} vis_row WHERE vis_row.tenant_id = $1 AND vis_row.workspace_id = $2 AND ${predicate}`,
    [context.tenantId, context.workspaceId, context.userId],
  )) as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

export async function canSee(
  query: Query,
  context: Pick<ProjectRequestContext, 'tenantId' | 'workspaceId' | 'userId'>,
  kind: 'task' | 'project',
  id: string,
): Promise<boolean> {
  const table = kind === 'task' ? 'agency_tasks' : 'agency_projects';
  const predicate =
    kind === 'task'
      ? followedTaskSql('vis_row', '$4')
      : followedProjectSql('vis_row', '$4');
  const rows = await query(
    `SELECT vis_row.id FROM ${table} vis_row WHERE vis_row.tenant_id = $1 AND vis_row.workspace_id = $2 AND vis_row.id = $3 AND ${predicate}`,
    [context.tenantId, context.workspaceId, id, context.userId],
  );
  return rows.length > 0;
}

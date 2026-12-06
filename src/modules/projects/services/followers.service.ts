import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { hasModuleWideAccess } from '../../../common/context/module-access';
import { isUuid } from '../../client-area/client-area.types';
import type { ProjectRequestContext } from '../client-area/projects-client-area.context';
import { ProjectsCrudService } from './projects-crud.service';
import { TasksCrudService } from './tasks-crud.service';

export type FollowerKind = 'task' | 'project';
export type FollowerView = {
  id: string;
  userId: string;
  userName: string;
  createdAt: Date;
  /** A user of the client company (not of the agency team). */
  client: boolean;
  canRemove: boolean;
  /** The caller's own follow. */
  self: boolean;
  /** The caller may stop following (not the client Owner's automatic follow). */
  canLeave: boolean;
};
export type FollowerCandidate = {
  userId: string;
  name: string;
  client: boolean;
};

const TABLE = {
  task: { name: 'agency_task_followers', parent: 'task_id' },
  project: { name: 'agency_project_followers', parent: 'project_id' },
} as const;

type ClientUser = { userId: string; name: string; owner: boolean };

/**
 * 2026-12-06 — followers of a task or a project, and who may change them.
 *
 * - Agency: Owner/Admin/Manager add and remove anyone; a Member only follows.
 * - Client Area: the client's Owner and Manager add and remove the users of
 *   their own company; the agency team shows, but stays out of their reach.
 * - The client's Owner follows every task automatically; only the agency's
 *   Owner (or Admin, who is the Owner minus deleting the account) removes it.
 */
@Injectable()
export class FollowersService {
  constructor(
    @InjectDataSource('agency') private readonly db: DataSource,
    private readonly tasks: TasksCrudService,
    private readonly projects: ProjectsCrudService,
  ) {}

  async list(
    context: ProjectRequestContext,
    kind: FollowerKind,
    id: string,
  ): Promise<FollowerView[]> {
    const clientId = await this.parentClient(context, kind, id);
    const [rows, clientUsers] = await Promise.all([
      this.rows(context, kind, id),
      this.clientUsers(context, clientId),
    ]);
    return rows.map((row) => this.view(context, row, clientUsers));
  }

  async candidates(
    context: ProjectRequestContext,
    kind: FollowerKind,
    id: string,
  ): Promise<{ canManage: boolean; candidates: FollowerCandidate[] }> {
    const clientId = await this.parentClient(context, kind, id);
    if (!this.canManage(context)) return { canManage: false, candidates: [] };
    const clientUsers = [
      ...(await this.clientUsers(context, clientId)).values(),
    ];
    const fromClient = clientUsers.map((user) => ({
      userId: user.userId,
      name: user.name,
      client: true,
    }));
    if (context.clientArea?.agencyClientId)
      return { canManage: true, candidates: fromClient };
    const team: Array<{ userId: string; name: string }> = await this.db.query(
      `SELECT DISTINCT ON (member.user_id) member.user_id AS "userId", member.display_name AS name
         FROM team_members member
        WHERE member.tenant_id = $1 AND member.workspace_id = $2
          AND member.user_id IS NOT NULL AND member.archived_at IS NULL
          AND member.status = 'active'
        ORDER BY member.user_id, member.display_name`,
      [context.tenantId, context.workspaceId],
    );
    const teamIds = new Set(team.map((member) => member.userId));
    return {
      canManage: true,
      candidates: [
        ...team.map((member) => ({ ...member, client: false })),
        ...fromClient.filter((user) => !teamIds.has(user.userId)),
      ].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
    };
  }

  async add(
    context: ProjectRequestContext,
    kind: FollowerKind,
    id: string,
    rawUserId: string,
    userName: string,
  ): Promise<FollowerView> {
    if (!this.canManage(context))
      throw new ForbiddenException(
        'Somente o Owner ou um Manager adiciona seguidores.',
      );
    if (!isUuid(rawUserId)) throw new BadRequestException('Usuário inválido.');
    const userId = await this.resolveUserId(context, rawUserId);
    const { candidates } = await this.candidates(context, kind, id);
    const candidate = candidates.find((entry) => entry.userId === userId);
    if (!candidate)
      throw new BadRequestException('Este usuário não pode seguir este item.');
    const table = TABLE[kind];
    await this.db.query(
      `INSERT INTO ${table.name} (tenant_id, workspace_id, ${table.parent}, user_id, user_name)
       SELECT $1, $2, $3, $4, $5
        WHERE NOT EXISTS (
          SELECT 1 FROM ${table.name}
           WHERE tenant_id = $1 AND workspace_id = $2 AND ${table.parent} = $3 AND user_id = $4
        )`,
      [
        context.tenantId,
        context.workspaceId,
        id,
        userId,
        (userName || candidate.name).slice(0, 160),
      ],
    );
    const follower = (await this.list(context, kind, id)).find(
      (row) => row.userId === userId,
    );
    if (!follower) throw new NotFoundException('Follower not found');
    return follower;
  }

  async remove(
    context: ProjectRequestContext,
    kind: FollowerKind,
    id: string,
    followerId: string,
  ) {
    const follower = (await this.list(context, kind, id)).find(
      (row) => row.id === followerId,
    );
    if (!follower) throw new NotFoundException('Follower not found');
    if (!follower.canRemove)
      throw new ForbiddenException('Você não pode remover este seguidor.');
    const table = TABLE[kind];
    await this.db.query(
      `DELETE FROM ${table.name} WHERE id = $1 AND tenant_id = $2 AND workspace_id = $3`,
      [followerId, context.tenantId, context.workspaceId],
    );
    return { deleted: true };
  }

  /** 2026-12-06 — anyone stops following; the client Owner's follow stays (agency only). */
  async leave(context: ProjectRequestContext, kind: FollowerKind, id: string) {
    const follower = (await this.list(context, kind, id)).find(
      (row) => row.self,
    );
    if (!follower) throw new NotFoundException('Follower not found');
    if (!follower.canLeave)
      throw new ForbiddenException(
        'O Owner do cliente segue todas as tarefas; só a agência remove.',
      );
    const table = TABLE[kind];
    await this.db.query(
      `DELETE FROM ${table.name} WHERE id = $1 AND tenant_id = $2 AND workspace_id = $3`,
      [follower.id, context.tenantId, context.workspaceId],
    );
    return { deleted: true };
  }

  /** Agency Owner/Admin/Manager; the client's Owner and Manager. */
  private canManage(context: ProjectRequestContext) {
    if (context.clientArea)
      return (
        context.clientArea.agencyClientId === null ||
        !context.clientArea.followersOnly
      );
    return hasModuleWideAccess(context, 'projects');
  }

  /** The agency's Owner (Admin included), also in its own Client Area. */
  private isAgencyOwner(context: ProjectRequestContext) {
    if (context.clientArea) return context.clientArea.agencyClientId === null;
    return context.role === 'owner' || context.role === 'admin';
  }

  private view(
    context: ProjectRequestContext,
    row: { id: string; userId: string; userName: string; createdAt: Date },
    clientUsers: Map<string, ClientUser>,
  ): FollowerView {
    const clientUser = clientUsers.get(row.userId);
    const canRemove = !this.canManage(context)
      ? false
      : clientUser?.owner
        ? this.isAgencyOwner(context)
        : context.clientArea?.agencyClientId
          ? Boolean(clientUser)
          : true;
    const self = row.userId === context.userId;
    const canLeave =
      self && (!clientUser?.owner || this.isAgencyOwner(context));
    return { ...row, client: Boolean(clientUser), canRemove, self, canLeave };
  }

  /** Resolves the parent inside the caller's scope (404 outside it). */
  private async parentClient(
    context: ProjectRequestContext,
    kind: FollowerKind,
    id: string,
  ) {
    const parent =
      kind === 'task'
        ? await this.tasks.findOne(context, id)
        : await this.projects.findOne(context, id);
    return parent.clientId ?? null;
  }

  private rows(
    context: ProjectRequestContext,
    kind: FollowerKind,
    id: string,
  ): Promise<
    Array<{ id: string; userId: string; userName: string; createdAt: Date }>
  > {
    const table = TABLE[kind];
    return this.db.query(
      `SELECT follower.id, follower.user_id AS "userId", follower.created_at AS "createdAt",
              COALESCE(
                NULLIF(follower.user_name, ''),
                NULLIF((SELECT profile.display_name FROM user_profile profile
                         WHERE profile.tenant_id = follower.tenant_id AND profile.user_id = follower.user_id
                         LIMIT 1), ''),
                (SELECT member.display_name FROM team_members member
                  WHERE member.tenant_id = follower.tenant_id AND member.workspace_id = follower.workspace_id
                    AND member.user_id = follower.user_id
                  LIMIT 1),
                'Usuário'
              ) AS "userName"
         FROM ${table.name} follower
        WHERE follower.tenant_id = $1 AND follower.workspace_id = $2 AND follower.${table.parent} = $3
        ORDER BY follower.created_at ASC`,
      [context.tenantId, context.workspaceId, id],
    );
  }

  /** Active users of the client company, by user id. */
  private async clientUsers(
    context: ProjectRequestContext,
    clientId: string | null,
  ): Promise<Map<string, ClientUser>> {
    if (!clientId) return new Map();
    const rows: Array<{ userId: string; name: string; owner: boolean }> =
      await this.db.query(
        `SELECT membership.user_id AS "userId",
                bool_or(membership.role = 'client_owner') AS owner,
                COALESCE(NULLIF(MAX(profile.display_name), ''), 'Usuário') AS name
           FROM client_area_memberships membership
           LEFT JOIN user_profile profile
             ON profile.tenant_id = membership.tenant_id AND profile.user_id = membership.user_id
          WHERE membership.tenant_id = $1 AND membership.workspace_id = $2
            AND membership.agency_client_id = $3 AND membership.status = 'active'
          GROUP BY membership.user_id`,
        [context.tenantId, context.workspaceId, clientId],
      );
    return new Map(rows.map((row) => [row.userId, row]));
  }

  /** The Agency UI may still send the team-member id: follow its user. */
  private async resolveUserId(context: ProjectRequestContext, id: string) {
    const rows: Array<{ userId: string }> = await this.db.query(
      `SELECT user_id AS "userId" FROM team_members
        WHERE id = $1 AND tenant_id = $2 AND workspace_id = $3 AND user_id IS NOT NULL`,
      [id, context.tenantId, context.workspaceId],
    );
    return rows[0]?.userId ?? id;
  }
}

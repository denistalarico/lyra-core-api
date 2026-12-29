import {
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { type EntityManager, In } from 'typeorm';
import type { CompanyAwareScope } from '../../common/context/company-aware-scope';
import {
  permissionsForMemberAccess,
  resolveMemberAccess,
} from '../client-area/client-area-permissions.catalog';
import { ClientAreaMemberModuleAccessEntity } from '../client-area/entities/client-area-member-module-access.entity';
import { ClientAreaMembershipEntity } from '../client-area/entities/client-area-membership.entity';
import { contentItemOfRequest, isClientMade } from './client-content';
import {
  SocialApprovalStageDecisionEntity,
  type SocialApprovalRequestEntity,
} from './entities';

export const APPROVAL_NO_CLIENT_APPROVER = 'approval_no_client_approver';
export const APPROVAL_NOT_DESIGNATED = 'approval_not_designated';
export const APPROVAL_ALREADY_DECIDED = 'approval_already_decided';

export class ApprovalNoClientApproverException extends ConflictException {
  constructor() {
    super({
      statusCode: 409,
      error: 'Conflict',
      code: APPROVAL_NO_CLIENT_APPROVER,
      message:
        'Esta empresa não tem Owner nem responsável ativo para decidir a aprovação.',
    });
  }
}

export class ApprovalNotDesignatedException extends ForbiddenException {
  constructor() {
    super({
      statusCode: 403,
      error: 'Forbidden',
      code: APPROVAL_NOT_DESIGNATED,
      message: 'Você não é responsável por decidir esta aprovação.',
    });
  }
}

export type ApprovalSettingsForAuthority = {
  internalApproverUserIds: readonly string[];
  clientApproverMembershipIds: readonly string[];
  clientDecisionPolicy: 'first' | 'all';
};

export type AgencyApprovalActor = { userId: string; role?: string | null };

export const isAgencyOwnerRole = (role?: string | null) =>
  role?.trim().toLowerCase() === 'owner';

const CLIENT_DECIDE_PERMISSION = 'client_area.approvals.decide' as const;

/**
 * Who made the piece under review: the content item or Library asset it shows,
 * or, for a piece born inside Approvals, whoever wrote its first snapshot.
 * Editing someone else's piece does not make it the editor's own.
 */
const PIECE_AUTHOR_SQL = `WITH piece AS (
  SELECT p.id, p.source_id FROM social_approval_steps s
  JOIN social_approval_pieces p ON p.id=s.piece_id AND p.tenant_id=s.tenant_id
  WHERE s.tenant_id=$1 AND s.id=$2
), subjects AS (
  SELECT $2::uuid AS id UNION SELECT source_id FROM piece WHERE source_id IS NOT NULL
)
SELECT created_by_id AS "userId" FROM social_content_items
WHERE tenant_id=$1 AND id IN (SELECT id FROM subjects)
UNION SELECT created_by_id FROM social_creative_assets
WHERE tenant_id=$1 AND id IN (SELECT id FROM subjects)
UNION SELECT n.created_by_user_id FROM piece p
JOIN social_approval_steps s ON s.piece_id=p.id AND s.tenant_id=$1
JOIN social_approval_snapshots n ON n.step_id=s.id AND n.tenant_id=$1
WHERE p.source_id IS NULL AND n.revision_number=1`;

/**
 * D-17: who may decide. Decides nothing about permissions keys, which the
 * route guards already proved. Everything here is a live read, so a revoked
 * membership stops counting on the next evaluation (D-03).
 */
@Injectable()
export class SocialApprovalAuthorityService {
  canDecideInternal(
    settings: ApprovalSettingsForAuthority,
    actor: AgencyApprovalActor,
  ): boolean {
    return settings.internalApproverUserIds.length === 0
      ? isAgencyOwnerRole(actor.role)
      : settings.internalApproverUserIds.includes(actor.userId);
  }

  assertInternalDecider(
    settings: ApprovalSettingsForAuthority,
    actor: AgencyApprovalActor,
  ): void {
    if (!this.canDecideInternal(settings, actor))
      throw new ApprovalNotDesignatedException();
  }

  /**
   * Active memberships of the company that hold the decide permission. With
   * `membershipIds` omitted, only the company Owner is considered (D-08);
   * `'all'` considers every one of them (F5, pieces the client made).
   */
  async eligibleClientApprovers(
    manager: EntityManager,
    scope: CompanyAwareScope,
    membershipIds?: readonly string[] | 'all',
  ): Promise<ClientAreaMembershipEntity[]> {
    if (!scope.agencyClientId || !scope.companyContextId) return [];
    const memberships = await manager
      .getRepository(ClientAreaMembershipEntity)
      .find({
        where: {
          tenantId: scope.tenantId,
          workspaceId: scope.workspaceId,
          agencyClientId: scope.agencyClientId,
          companyContextId: scope.companyContextId,
          status: 'active',
          ...(membershipIds === 'all'
            ? {}
            : membershipIds
              ? { id: In([...membershipIds]) }
              : { role: 'client_owner' as const }),
        },
      });
    const others = memberships.filter((item) => item.role !== 'client_owner');
    const levels = others.length
      ? await manager.getRepository(ClientAreaMemberModuleAccessEntity).find({
          where: {
            membershipId: In(others.map((item) => item.id)),
            moduleKey: 'approvals',
          },
        })
      : [];
    const levelByMembership = new Map(
      levels.map((row) => [row.membershipId, row.level]),
    );
    return memberships.filter((membership) => {
      const level = levelByMembership.get(membership.id);
      return permissionsForMemberAccess(
        resolveMemberAccess(
          membership.role,
          { approvals: true },
          level ? { approvals: level } : {},
        ),
        membership.role,
        membership,
      ).has(CLIENT_DECIDE_PERMISSION);
    });
  }

  private designated(
    manager: EntityManager,
    scope: CompanyAwareScope,
    settings: ApprovalSettingsForAuthority,
  ) {
    return this.eligibleClientApprovers(
      manager,
      scope,
      settings.clientApproverMembershipIds.length
        ? settings.clientApproverMembershipIds
        : undefined,
    );
  }

  /**
   * The approvers of one request. A Member never approves their own piece
   * (F2, §1.1); Owner and Approvals Manager may. When that leaves nobody, the
   * company Owner decides: it must not turn into "no client stage". F5: with no
   * designated list, a piece the client made goes to everyone of the company who
   * may decide (Owner, Approvals Manager, Aprovador).
   */
  async approversFor(
    manager: EntityManager,
    scope: CompanyAwareScope,
    settings: ApprovalSettingsForAuthority,
    request: SocialApprovalRequestEntity,
    membershipIds: readonly string[] | null,
  ): Promise<ClientAreaMembershipEntity[]> {
    const approvers = membershipIds
      ? await this.eligibleClientApprovers(manager, scope, membershipIds)
      : !settings.clientApproverMembershipIds.length &&
          (await this.isClientPiece(manager, scope, request))
        ? await this.eligibleClientApprovers(manager, scope, 'all')
        : await this.designated(manager, scope, settings);
    const members = approvers.filter((item) => item.role !== 'client_owner');
    if (!members.length) return approvers;
    const authors = new Set(
      (
        await manager.query<{ userId: string | null }[]>(PIECE_AUTHOR_SQL, [
          scope.tenantId,
          request.subjectId,
        ])
      ).map((row) => row.userId),
    );
    const authored = members.filter((item) => authors.has(item.userId));
    if (!authored.length) return approvers;
    const managers = new Set(
      (
        await manager.getRepository(ClientAreaMemberModuleAccessEntity).find({
          where: {
            membershipId: In(authored.map((item) => item.id)),
            moduleKey: 'approvals',
            level: 'manager',
          },
        })
      ).map((row) => row.membershipId),
    );
    const others = approvers.filter(
      (item) => !authored.includes(item) || managers.has(item.id),
    );
    return others.length
      ? others
      : this.eligibleClientApprovers(manager, scope);
  }

  private async isClientPiece(
    manager: EntityManager,
    scope: CompanyAwareScope,
    request: SocialApprovalRequestEntity,
  ): Promise<boolean> {
    const item = await contentItemOfRequest(manager, {
      tenantId: scope.tenantId,
      stepId: request.stepId,
    });
    return Boolean(item) && isClientMade(manager, scope, item!.id);
  }

  /**
   * Runs at every entry into the client stage. Refuses a piece nobody could
   * decide, and returns the list frozen for the round: membership ids under
   * "Todos", null under "Primeira decisão vale".
   */
  async requiredClientApprovers(
    manager: EntityManager,
    scope: CompanyAwareScope,
    settings: ApprovalSettingsForAuthority,
    request?: SocialApprovalRequestEntity,
  ): Promise<string[] | null> {
    const stage = await this.clientStage(manager, scope, settings, request);
    if (!stage) throw new ApprovalNoClientApproverException();
    return stage.requiredIds;
  }

  /**
   * Same read as `requiredClientApprovers`, without refusing: `null` when the
   * company has nobody to decide, so the internal decision stands as final
   * instead of blocking the piece.
   */
  async clientStage(
    manager: EntityManager,
    scope: CompanyAwareScope,
    settings: ApprovalSettingsForAuthority,
    request?: SocialApprovalRequestEntity,
  ): Promise<{ requiredIds: string[] | null } | null> {
    const approvers = request
      ? await this.approversFor(
          manager,
          scope,
          settings,
          request,
          settings.clientApproverMembershipIds.length
            ? settings.clientApproverMembershipIds
            : null,
        )
      : await this.designated(manager, scope, settings);
    if (approvers.length === 0) return null;
    return {
      requiredIds:
        settings.clientDecisionPolicy === 'all'
          ? approvers.map((approver) => approver.id)
          : null,
    };
  }

  /** The approved decisions of the round currently open on this request. */
  async roundApprovals(
    manager: EntityManager,
    request: SocialApprovalRequestEntity,
  ): Promise<Set<string>> {
    const decisions = await manager
      .getRepository(SocialApprovalStageDecisionEntity)
      .find({
        where: {
          approvalRequestId: request.id,
          stage: 'client',
          decision: 'approved',
        },
      });
    const openedAt = request.sentToClientAt?.getTime() ?? 0;
    return new Set(
      decisions
        .filter((decision) => decision.createdAt.getTime() >= openedAt)
        .map((decision) => decision.actorUserId)
        .filter((userId): userId is string => Boolean(userId)),
    );
  }

  /** Read-side twin of `assertClientDecider`, for the `actions` block. */
  async canDecideClient(
    manager: EntityManager,
    scope: CompanyAwareScope,
    request: SocialApprovalRequestEntity,
    settings: ApprovalSettingsForAuthority,
    userId: string,
  ): Promise<boolean> {
    const approvers = await this.approversFor(
      manager,
      scope,
      settings,
      request,
      request.requiredClientApproverIds,
    );
    if (!approvers.some((approver) => approver.userId === userId)) return false;
    if (!request.requiredClientApproverIds) return true;
    return !(await this.roundApprovals(manager, request)).has(userId);
  }

  async assertClientDecider(
    manager: EntityManager,
    scope: CompanyAwareScope,
    request: SocialApprovalRequestEntity,
    settings: ApprovalSettingsForAuthority,
    userId: string | null,
  ): Promise<void> {
    if (!userId) throw new ApprovalNotDesignatedException();
    const approvers = await this.approversFor(
      manager,
      scope,
      settings,
      request,
      request.requiredClientApproverIds,
    );
    if (!approvers.some((approver) => approver.userId === userId))
      throw new ApprovalNotDesignatedException();
    if (
      request.requiredClientApproverIds &&
      (await this.roundApprovals(manager, request)).has(userId)
    )
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: APPROVAL_ALREADY_DECIDED,
        message: 'Você já decidiu nesta rodada.',
      });
  }
}

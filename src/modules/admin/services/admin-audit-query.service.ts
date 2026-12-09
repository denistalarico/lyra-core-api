import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AdminIdentityGateway } from '../contracts/admin-identity.gateway';
import type { ListAdminAuditEventsQueryDto } from '../dto/admin-customers.dto';
import {
  PlatformAdminAuditEventEntity,
  PlatformInternalAdminEntity,
  type PlatformAdminAuditOutcome,
} from '../entities';
import type {
  AdminPrincipal,
  PlatformAdminRoleKey,
} from '../types/admin-access.types';
import { adminIdentityReference } from '../utils/admin-identity.util';
import {
  adminCursorTsSql,
  decodeAdminCursor,
  encodeAdminCursor,
  escapeLike,
  type AdminPage,
} from '../utils/admin-keyset-cursor.util';
import { sanitizeAdminAuditMetadata } from './admin-audit.service';

const AGENCY_CONNECTION = 'agency';

/** Target convention for events about a platform account (keyed by tenant id). */
export const ADMIN_CUSTOMER_AUDIT_TARGET = 'customer';

/**
 * Metadata keys that may leave the API. Anything else is dropped even after
 * `sanitizeAdminAuditMetadata`, which stays as a second layer.
 */
const METADATA_ALLOW_LIST: readonly string[] = [
  'reason',
  'result',
  'identitySource',
  'accountType',
  'sections',
  'requiredPermissions',
  'roleKey',
  'previousRoleKey',
  'newRoleKey',
  'status',
  'method',
  'changedFields',
];
const MAX_STRING = 200;
const MAX_ARRAY = 20;

export type AdminAuditActorView = {
  adminId: string;
  displayName: string | null;
  roleKey: PlatformAdminRoleKey | null;
  /** false when the admin record or its identity no longer resolves. */
  resolved: boolean;
};

export type AdminAuditEventView = {
  id: string;
  createdAt: string;
  action: string;
  outcome: PlatformAdminAuditOutcome;
  targetType: string | null;
  targetId: string | null;
  /** null for system / pre-authentication events. */
  actor: AdminAuditActorView | null;
  /** Present only with `admin.audit.ip.read`; otherwise the key is absent. */
  ipAddress?: string | null;
  metadata: Record<string, string | number | boolean | null | string[]>;
};

export type AdminAuditFilters = Pick<
  ListAdminAuditEventsQueryDto,
  | 'actorAdminId'
  | 'action'
  | 'actionPrefix'
  | 'targetType'
  | 'targetId'
  | 'outcome'
  | 'from'
  | 'to'
>;

export function projectAuditMetadata(
  raw: unknown,
): AdminAuditEventView['metadata'] {
  const sanitized = sanitizeAdminAuditMetadata(raw ?? {});
  const out: AdminAuditEventView['metadata'] = {};
  if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) {
    return out;
  }
  const source = sanitized as Record<string, unknown>;
  for (const key of METADATA_ALLOW_LIST) {
    const value = source[key];
    if (typeof value === 'string') {
      out[key] = value.slice(0, MAX_STRING);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else if (Array.isArray(value)) {
      out[key] = value
        .filter((item): item is string => typeof item === 'string')
        .slice(0, MAX_ARRAY)
        .map((item) => item.slice(0, MAX_STRING));
    }
  }
  return out;
}

@Injectable()
export class AdminAuditQueryService {
  constructor(
    @InjectRepository(PlatformAdminAuditEventEntity, AGENCY_CONNECTION)
    private readonly auditRepository: Repository<PlatformAdminAuditEventEntity>,
    @InjectRepository(PlatformInternalAdminEntity, AGENCY_CONNECTION)
    private readonly adminRepository: Repository<PlatformInternalAdminEntity>,
    private readonly identityGateway: AdminIdentityGateway,
  ) {}

  async list(
    principal: Pick<AdminPrincipal, 'permissions'>,
    query: Partial<ListAdminAuditEventsQueryDto>,
  ): Promise<AdminPage<AdminAuditEventView>> {
    return this.page(principal, query, query.limit ?? 25, query.cursor);
  }

  /** Same projection, fixed filters; used by the customer file. */
  async page(
    principal: Pick<AdminPrincipal, 'permissions'>,
    filters: AdminAuditFilters,
    limit: number,
    cursor?: string,
  ): Promise<AdminPage<AdminAuditEventView>> {
    const canSeeIp = principal.permissions.includes('admin.audit.ip.read');
    const qb = this.auditRepository
      .createQueryBuilder('e')
      .select('e.id', 'id')
      .addSelect('e.actorAdminId', 'actor_admin_id')
      .addSelect('e.action', 'action')
      .addSelect('e.outcome', 'outcome')
      .addSelect('e.targetType', 'target_type')
      .addSelect('e.targetId', 'target_id')
      .addSelect('e.metadata', 'metadata')
      .addSelect(adminCursorTsSql('e.createdAt'), 'cursor_ts');
    if (canSeeIp) qb.addSelect('e.ipAddress', 'ip_address');

    if (filters.actorAdminId) {
      qb.andWhere('e.actorAdminId = :actorAdminId', {
        actorAdminId: filters.actorAdminId,
      });
    }
    if (filters.action) {
      qb.andWhere('e.action = :action', { action: filters.action });
    }
    if (filters.actionPrefix) {
      qb.andWhere('e.action LIKE :actionPrefix', {
        actionPrefix: `${escapeLike(filters.actionPrefix)}%`,
      });
    }
    if (filters.targetType) {
      qb.andWhere('e.targetType = :targetType', {
        targetType: filters.targetType,
      });
    }
    if (filters.targetId) {
      qb.andWhere('e.targetId = :targetId', { targetId: filters.targetId });
    }
    if (filters.outcome) {
      qb.andWhere('e.outcome = :outcome', { outcome: filters.outcome });
    }
    const from = filters.from ? new Date(filters.from) : null;
    const to = filters.to ? new Date(filters.to) : null;
    if (
      (from && Number.isNaN(from.getTime())) ||
      (to && Number.isNaN(to.getTime()))
    ) {
      throw new BadRequestException('Invalid period.');
    }
    if (from && to && from >= to) {
      throw new BadRequestException('"from" must be earlier than "to".');
    }
    if (from) qb.andWhere('e.createdAt >= :from', { from });
    if (to) qb.andWhere('e.createdAt < :to', { to });

    if (cursor) {
      const decoded = decodeAdminCursor(cursor);
      qb.andWhere(
        '(e.createdAt, e.id) < (CAST(:cursorTs AS timestamptz), CAST(:cursorId AS uuid))',
        { cursorTs: decoded.ts, cursorId: decoded.id },
      );
    }

    const rows = await qb
      .orderBy('e.createdAt', 'DESC')
      .addOrderBy('e.id', 'DESC')
      .limit(limit + 1)
      .getRawMany<{
        id: string;
        actor_admin_id: string | null;
        action: string;
        outcome: PlatformAdminAuditOutcome;
        target_type: string | null;
        target_id: string | null;
        metadata: unknown;
        cursor_ts: string;
        ip_address?: string | null;
      }>();

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const actors = await this.resolveActors(
      pageRows.map((row) => row.actor_admin_id),
    );

    const items = pageRows.map((row): AdminAuditEventView => {
      const item: AdminAuditEventView = {
        id: row.id,
        createdAt: new Date(row.cursor_ts).toISOString(),
        action: row.action,
        outcome: row.outcome,
        targetType: row.target_type,
        targetId: row.target_id,
        actor: row.actor_admin_id
          ? (actors.get(row.actor_admin_id) ?? unresolved(row.actor_admin_id))
          : null,
        metadata: projectAuditMetadata(row.metadata),
      };
      if (canSeeIp) item.ipAddress = row.ip_address ?? null;
      return item;
    });

    const last = pageRows[pageRows.length - 1];
    return {
      items,
      page: {
        limit,
        hasMore,
        nextCursor:
          hasMore && last
            ? encodeAdminCursor({ ts: last.cursor_ts, id: last.id })
            : null,
      },
    };
  }

  private async resolveActors(
    ids: ReadonlyArray<string | null>,
  ): Promise<Map<string, AdminAuditActorView>> {
    const unique = [...new Set(ids.filter((id): id is string => !!id))];
    const result = new Map<string, AdminAuditActorView>();
    if (unique.length === 0) return result;

    const admins = await this.adminRepository
      .createQueryBuilder('a')
      .select([
        'a.id',
        'a.identitySource',
        'a.identityTenantId',
        'a.userId',
        'a.platformAdminIdentityId',
        'a.roleKey',
      ])
      .where('a.id IN (:...unique)', { unique })
      .getMany();

    await Promise.all(
      admins.map(async (admin) => {
        const reference = adminIdentityReference(admin);
        let displayName: string | null = null;
        if (reference) {
          try {
            displayName =
              (await this.identityGateway.findByReference(reference))
                ?.displayName ?? null;
          } catch {
            displayName = null;
          }
        }
        result.set(admin.id, {
          adminId: admin.id,
          displayName,
          roleKey: admin.roleKey,
          resolved: displayName !== null,
        });
      }),
    );
    return result;
  }
}

function unresolved(adminId: string): AdminAuditActorView {
  return { adminId, displayName: null, roleKey: null, resolved: false };
}

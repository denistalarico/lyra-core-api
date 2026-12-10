import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isIP } from 'node:net';
import { Repository } from 'typeorm';
import { PlatformAccountType } from '../../platform/enums/platform-account.enums';
import { AdminIdentityGateway } from '../contracts/admin-identity.gateway';
import type { ListAdminAuditEventsQueryDto } from '../dto/admin-customers.dto';
import {
  PLATFORM_ADMIN_INVITATION_STATUSES,
  PlatformAdminAuditEventEntity,
  PlatformInternalAdminEntity,
  type PlatformAdminAuditOutcome,
} from '../entities';
import {
  PLATFORM_ADMIN_STATUSES,
  isPlatformAdminPermission,
  isPlatformAdminRoleKey,
  type AdminPrincipal,
  type PlatformAdminRoleKey,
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

const SNAKE_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MAX_ARRAY = 20;

type MetadataValue = string | number | boolean | string[];
type MetadataProjector = (value: unknown) => MetadataValue | undefined;

const oneOf =
  (allowed: readonly string[]): MetadataProjector =>
  (value) =>
    typeof value === 'string' && allowed.includes(value) ? value : undefined;
const code =
  (pattern: RegExp): MetadataProjector =>
  (value) =>
    typeof value === 'string' && pattern.test(value) ? value : undefined;
const listOf =
  (item: MetadataProjector): MetadataProjector =>
  (value) => {
    if (!Array.isArray(value)) return undefined;
    const kept: string[] = [];
    for (const element of value) {
      const projected = item(element);
      if (typeof projected === 'string') kept.push(projected);
      if (kept.length === MAX_ARRAY) break;
    }
    return kept;
  };
const permission: MetadataProjector = (value) =>
  isPlatformAdminPermission(value) ? value : undefined;
const role: MetadataProjector = (value) =>
  isPlatformAdminRoleKey(value) ? value : undefined;

/**
 * Explicit projection of audit metadata: a key leaves the API only if it is
 * listed here AND its value passes that key's validator (known enum, snake_case
 * code, recognised permission/role, validated array elements). Everything else
 * — free text, objects, unknown keys, malformed values — is omitted, never
 * truncated or echoed. `sanitizeAdminAuditMetadata` still runs first as an
 * additional layer; neither step rewrites what is stored.
 *
 * Producers (AD-02.1/02.2/02.3): reason, result, identitySource, accountType,
 * sections, requiredPermissions, roleKey, method are emitted today. The
 * previousRoleKey/newRoleKey/status/changedFields projectors predate the
 * producers' own spellings (previousRole/newRole/…) and stay for compatibility.
 */
const METADATA_PROJECTORS: Readonly<Record<string, MetadataProjector>> = {
  reason: code(SNAKE_CODE),
  result: code(SNAKE_CODE),
  identitySource: oneOf(['agency', 'platform_admin', 'ambiguous']),
  accountType: oneOf(Object.values(PlatformAccountType)),
  sections: listOf(oneOf(['summary', 'entitlements', 'users', 'history'])),
  requiredPermissions: listOf(permission),
  roleKey: role,
  previousRoleKey: role,
  newRoleKey: role,
  status: oneOf([
    ...PLATFORM_ADMIN_STATUSES,
    ...PLATFORM_ADMIN_INVITATION_STATUSES,
    'revoked',
  ]),
  method: oneOf(['authenticator', 'email']),
  changedFields: listOf(code(FIELD_NAME)),
};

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
  metadata: Record<string, string | number | boolean | string[]>;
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
  for (const [key, project] of Object.entries(METADATA_PROJECTORS)) {
    if (!Object.hasOwn(source, key)) continue;
    const value = project(source[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** The stored column is free text: only a syntactically valid IP leaves. */
function projectIp(value: string | null | undefined): string | null {
  return value && isIP(value) ? value : null;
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
      qb.andWhere('e.targetId = :targetId', {
        targetId: canonicalAuditTargetId(filters.targetType, filters.targetId),
      });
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
      if (canSeeIp) item.ipAddress = projectIp(row.ip_address);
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `customer` targets are stored with the tenant uuid exactly as PostgreSQL
 * renders it (lowercase), so the filter is folded to that form. Other target
 * types keep their identifiers verbatim.
 */
function canonicalAuditTargetId(
  targetType: string | undefined,
  targetId: string,
): string {
  return targetType === ADMIN_CUSTOMER_AUDIT_TARGET && UUID.test(targetId)
    ? targetId.toLowerCase()
    : targetId;
}

function unresolved(adminId: string): AdminAuditActorView {
  return { adminId, displayName: null, roleKey: null, resolved: false };
}

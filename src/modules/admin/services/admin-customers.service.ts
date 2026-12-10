import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AgencyClient } from '../../clients/entities/agency-client.entity';
import { AgencyWorkspaceUserEntity } from '../../agency/entities/agency-settings.entities';
import { PlatformAccountEntity } from '../../platform/entities/platform-account.entity';
import { TenantProductEntitlementEntity } from '../../platform/entities/tenant-product-entitlement.entity';
import type { ListAdminCustomersQueryDto } from '../dto/admin-customers.dto';
import type { AdminPrincipal } from '../types/admin-access.types';
import {
  describeEntitlementAvailability,
  type AdminEntitlementReason,
} from '../utils/admin-entitlement.util';
import {
  adminCursorTsSql,
  decodeAdminCursor,
  encodeAdminCursor,
  escapeLike,
  type AdminPage,
} from '../utils/admin-keyset-cursor.util';
import { AdminAuditService } from './admin-audit.service';
import {
  ADMIN_CUSTOMER_AUDIT_TARGET,
  AdminAuditQueryService,
  type AdminAuditEventView,
} from './admin-audit-query.service';

const AGENCY_CONNECTION = 'agency';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ADMIN_CUSTOMER_DETAIL_LIMITS = Object.freeze({
  users: 50,
  workspaces: 50,
  managedClients: 25,
  auditHistory: 20,
});

export type AdminEntitlementView = {
  productKey: string;
  status: string;
  source: string;
  planKey: string | null;
  startsAt: string | null;
  endsAt: string | null;
  trialEndsAt: string | null;
  /** Canonical availability (status + window). Not runtime enforcement. */
  entitledNow: boolean;
  availabilityReason: AdminEntitlementReason;
};

type AccountRow = {
  id: string;
  tenant_id: string;
  account_type: string;
  status: string;
  display_name: string | null;
  onboarding_mode: string | null;
  created_at: Date;
  updated_at: Date;
  cursor_ts?: string;
};

export type AdminCustomerSummary = {
  accountId: string;
  tenantId: string;
  displayName: string | null;
  accountType: string;
  /** Administrative status of the account record. Not enforced yet (AD-02.4). */
  accountStatus: string;
  onboardingMode: string | null;
  createdAt: string;
  enforcement: 'not_implemented';
  products: Array<
    Pick<
      AdminEntitlementView,
      'productKey' | 'status' | 'source' | 'entitledNow'
    >
  >;
  /** Distinct active workspace users; null when the source is unavailable. */
  activeUsers: number | null;
  managingAgency: AdminManagingAgency | null;
  /** null for `business` accounts and when the source is unavailable. */
  managedClients: { managed: number; unmanaged: number } | null;
};

export type AdminManagingAgency = {
  tenantId: string;
  accountId: string | null;
  displayName: string | null;
  /** More than 1 flags an anomalous duplicate link. */
  linkCount: number;
  /**
   * true when the active links of this managed tenant point to different
   * agencies. The agency fields then describe only the oldest link and must not
   * be presented as the confirmed manager.
   */
  ambiguous: boolean;
};

export type AdminCustomersPage = AdminPage<AdminCustomerSummary> & {
  meta: { unavailableSources: string[] };
};

type Capped<T> = {
  items: T[];
  total: number;
  limit: number;
  truncated: boolean;
};

export type AdminCustomerDetail = {
  account: {
    accountId: string;
    tenantId: string;
    displayName: string | null;
    accountType: string;
    accountStatus: string;
    onboardingMode: string | null;
    createdAt: string;
    updatedAt: string;
    enforcement: 'not_implemented';
  };
  /** What the caller may see; the client must not infer this from the role. */
  access: { users: boolean; auditHistory: boolean; auditIp: boolean };
  entitlements: AdminEntitlementView[];
  managingAgency: AdminManagingAgency | null;
  managedClients: {
    counts: { managed: number; unmanaged: number };
    managed: Capped<{
      tenantId: string;
      accountId: string | null;
      displayName: string | null;
      accountType: string | null;
      accountStatus: string | null;
    }>;
  } | null;
  workspaces: Capped<{
    workspaceId: string;
    users: { total: number; active: number };
  }> & { complete: false };
  users: {
    counts: {
      total: number;
      active: number;
      invited: number;
      inactive: number;
      distinctActive: number;
    };
    /** null when `access.users` is false. */
    items: AdminCustomerUser[] | null;
    limit: number;
    truncated: boolean;
    lastAccessAvailable: false;
  };
  /** null when `access.auditHistory` is false. */
  history: {
    items: AdminAuditEventView[];
    limit: number;
    truncated: boolean;
  } | null;
  meta: { generatedAt: string };
};

export type AdminCustomerUser = {
  id: string;
  workspaceId: string;
  name: string;
  email: string;
  role: string;
  status: string;
  /** workspace_users.last_access is free text, so it is never exposed. */
  lastAccess: null;
};

type ClientContext = { ipAddress?: string | null; userAgent?: string | null };

@Injectable()
export class AdminCustomersService {
  private readonly logger = new Logger(AdminCustomersService.name);

  constructor(
    @InjectRepository(PlatformAccountEntity, AGENCY_CONNECTION)
    private readonly accounts: Repository<PlatformAccountEntity>,
    @InjectRepository(TenantProductEntitlementEntity, AGENCY_CONNECTION)
    private readonly entitlements: Repository<TenantProductEntitlementEntity>,
    @InjectRepository(AgencyWorkspaceUserEntity, AGENCY_CONNECTION)
    private readonly workspaceUsers: Repository<AgencyWorkspaceUserEntity>,
    @InjectRepository(AgencyClient, AGENCY_CONNECTION)
    private readonly agencyClients: Repository<AgencyClient>,
    private readonly auditQuery: AdminAuditQueryService,
    private readonly audit: AdminAuditService,
  ) {}

  async list(
    query: Partial<ListAdminCustomersQueryDto>,
  ): Promise<AdminCustomersPage> {
    const limit = query.limit ?? 25;
    const qb = this.accounts
      .createQueryBuilder('a')
      .select('a.id', 'id')
      .addSelect('a.tenantId', 'tenant_id')
      .addSelect('a.accountType', 'account_type')
      .addSelect('a.status', 'status')
      .addSelect('a.displayName', 'display_name')
      .addSelect('a.onboardingMode', 'onboarding_mode')
      .addSelect('a.createdAt', 'created_at')
      .addSelect('a.updatedAt', 'updated_at')
      .addSelect(adminCursorTsSql('a.createdAt'), 'cursor_ts');

    if (query.q) {
      if (UUID.test(query.q)) {
        qb.andWhere('(a.tenantId = :qid OR a.id = :qid)', { qid: query.q });
      } else {
        qb.andWhere('a.displayName ILIKE :q', {
          q: `%${escapeLike(query.q)}%`,
        });
      }
    }
    if (query.type) qb.andWhere('a.accountType = :type', { type: query.type });
    if (query.status)
      qb.andWhere('a.status = :status', { status: query.status });
    if (query.product) {
      qb.andWhere(
        `EXISTS (SELECT 1 FROM tenant_product_entitlements pe
                  WHERE pe.tenant_id = a.tenant_id AND pe.product_key = :product)`,
        { product: query.product },
      );
    }
    if (query.cursor) {
      const cursor = decodeAdminCursor(query.cursor);
      qb.andWhere(
        '(a.createdAt, a.id) < (CAST(:cursorTs AS timestamptz), CAST(:cursorId AS uuid))',
        { cursorTs: cursor.ts, cursorId: cursor.id },
      );
    }

    const rows = await qb
      .orderBy('a.createdAt', 'DESC')
      .addOrderBy('a.id', 'DESC')
      .limit(limit + 1)
      .getRawMany<AccountRow>();
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const tenantIds = pageRows.map((row) => row.tenant_id);

    const unavailable = new Set<string>();
    const safe = async <T>(
      source: string,
      fallback: T,
      run: () => Promise<T>,
    ) => {
      if (tenantIds.length === 0) return fallback;
      try {
        return await run();
      } catch (error) {
        unavailable.add(source);
        this.logger.warn(`Customers list: source "${source}" unavailable.`);
        this.logger.debug(String(error));
        return fallback;
      }
    };

    const now = new Date();
    const [entitlementRows, activeUsers, clientCounts, managingLinks] =
      await Promise.all([
        safe(
          'entitlements',
          null as TenantProductEntitlementEntity[] | null,
          () => this.loadEntitlements(tenantIds),
        ),
        safe('workspace_users', null as Map<string, number> | null, () =>
          this.countActiveUsers(tenantIds),
        ),
        safe(
          'agency_clients',
          null as Map<string, { managed: number; unmanaged: number }> | null,
          () => this.countClients(tenantIds),
        ),
        safe(
          'agency_clients',
          null as Map<string, AdminManagingAgency> | null,
          () => this.loadManagingAgencies(tenantIds),
        ),
      ]);

    const items = pageRows.map((row): AdminCustomerSummary => {
      const own = (entitlementRows ?? []).filter(
        (entitlement) => entitlement.tenantId === row.tenant_id,
      );
      return {
        accountId: row.id,
        tenantId: row.tenant_id,
        displayName: row.display_name,
        accountType: row.account_type,
        accountStatus: row.status,
        onboardingMode: row.onboarding_mode,
        createdAt: new Date(row.created_at).toISOString(),
        enforcement: 'not_implemented',
        products: entitlementRows
          ? own.map((entitlement) => {
              const view = this.entitlementView(entitlement, now);
              return {
                productKey: view.productKey,
                status: view.status,
                source: view.source,
                entitledNow: view.entitledNow,
              };
            })
          : [],
        activeUsers: activeUsers ? (activeUsers.get(row.tenant_id) ?? 0) : null,
        managingAgency: managingLinks?.get(row.tenant_id) ?? null,
        managedClients:
          row.account_type === 'business' || !clientCounts
            ? null
            : (clientCounts.get(row.tenant_id) ?? { managed: 0, unmanaged: 0 }),
      };
    });

    const last = pageRows[pageRows.length - 1];
    return {
      items,
      page: {
        limit,
        hasMore,
        nextCursor:
          hasMore && last
            ? encodeAdminCursor({ ts: last.cursor_ts!, id: last.id })
            : null,
      },
      meta: { unavailableSources: [...unavailable].sort() },
    };
  }

  async detail(
    principal: AdminPrincipal,
    requestedTenantId: string,
    client: ClientContext = {},
  ): Promise<AdminCustomerDetail> {
    const account = await this.accounts
      .createQueryBuilder('a')
      .select([
        'a.id',
        'a.tenantId',
        'a.accountType',
        'a.status',
        'a.displayName',
        'a.onboardingMode',
        'a.createdAt',
        'a.updatedAt',
      ])
      .where('a.tenantId = :tenantId', { tenantId: requestedTenantId })
      .getOne();
    if (!account) throw new NotFoundException('Customer account not found.');
    // The URL spelling only locates the account (uuid compare is case
    // insensitive). Every derived read, map lookup and audit target below uses
    // the identifier PostgreSQL returned, so "ABC…" and "abc…" are one account
    // and one history instead of two textual identities.
    const tenantId = account.tenantId;

    const access = {
      users: principal.permissions.includes('admin.customers.users.read'),
      auditHistory: principal.permissions.includes('admin.audit.read'),
      auditIp: principal.permissions.includes('admin.audit.ip.read'),
    };
    const limits = ADMIN_CUSTOMER_DETAIL_LIMITS;
    const now = new Date();

    const [entitlementRows, managing, clients, workspaces, userCounts, users] =
      await Promise.all([
        this.loadEntitlements([tenantId]),
        this.loadManagingAgencies([tenantId]).then(
          (map) => map.get(tenantId) ?? null,
        ),
        (account.accountType as string) === 'business'
          ? Promise.resolve(null)
          : this.loadManagedClients(tenantId, limits.managedClients),
        this.loadWorkspaces(tenantId, limits.workspaces),
        this.countUsers(tenantId),
        access.users
          ? this.loadUsers(tenantId, limits.users)
          : Promise.resolve(null),
      ]);

    const history = access.auditHistory
      ? await this.auditQuery.page(
          principal,
          { targetType: ADMIN_CUSTOMER_AUDIT_TARGET, targetId: tenantId },
          limits.auditHistory,
        )
      : null;

    const detail: AdminCustomerDetail = {
      account: {
        accountId: account.id,
        tenantId: account.tenantId,
        displayName: account.displayName,
        accountType: account.accountType,
        accountStatus: account.status,
        onboardingMode: account.onboardingMode,
        createdAt: account.createdAt.toISOString(),
        updatedAt: account.updatedAt.toISOString(),
        enforcement: 'not_implemented',
      },
      access,
      entitlements: entitlementRows.map((row) =>
        this.entitlementView(row, now),
      ),
      managingAgency: managing,
      managedClients: clients,
      workspaces: { ...workspaces, complete: false },
      users: {
        counts: userCounts,
        items: users ? users.items : null,
        limit: limits.users,
        truncated: users ? userCounts.total > users.items.length : false,
        lastAccessAvailable: false,
      },
      history: history
        ? {
            items: history.items,
            limit: limits.auditHistory,
            truncated: history.page.hasMore,
          }
        : null,
      meta: { generatedAt: now.toISOString() },
    };

    // Recorded only after a successful, authorized read, and awaited: if the
    // trail cannot be written the personal data is not released. Only ids and
    // section flags are stored, never a copy of what was returned.
    await this.audit.record({
      actorAdminId: principal.adminId,
      actorUserId: principal.userId,
      action: 'admin.customers.viewed',
      targetType: ADMIN_CUSTOMER_AUDIT_TARGET,
      targetId: tenantId,
      outcome: 'success',
      ipAddress: client.ipAddress ?? null,
      userAgent: client.userAgent ?? null,
      metadata: {
        accountType: account.accountType,
        sections: [
          'summary',
          'entitlements',
          ...(access.users ? ['users'] : []),
          ...(access.auditHistory ? ['history'] : []),
        ],
      },
    });
    return detail;
  }

  // ---- batch sources -------------------------------------------------------

  private loadEntitlements(tenantIds: string[]) {
    return this.entitlements
      .createQueryBuilder('e')
      .select([
        'e.tenantId',
        'e.productKey',
        'e.status',
        'e.source',
        'e.planKey',
        'e.startsAt',
        'e.endsAt',
        'e.trialEndsAt',
      ])
      .where('e.tenantId IN (:...tenantIds)', { tenantIds })
      .orderBy('e.productKey', 'ASC')
      .getMany();
  }

  private entitlementView(
    row: TenantProductEntitlementEntity,
    now: Date,
  ): AdminEntitlementView {
    const { entitledNow, reason } = describeEntitlementAvailability(row, now);
    return {
      productKey: row.productKey,
      status: row.status,
      source: row.source,
      planKey: row.planKey,
      startsAt: row.startsAt?.toISOString() ?? null,
      endsAt: row.endsAt?.toISOString() ?? null,
      trialEndsAt: row.trialEndsAt?.toISOString() ?? null,
      entitledNow,
      availabilityReason: reason,
    };
  }

  /** Distinct (case-insensitive) e-mails with status active, per tenant. */
  private async countActiveUsers(tenantIds: string[]) {
    const rows = await this.workspaceUsers
      .createQueryBuilder('u')
      .select('u.tenantId', 'tenant_id')
      .addSelect('COUNT(DISTINCT lower(u.email))', 'active')
      .where('u.tenantId IN (:...tenantIds)', { tenantIds })
      .andWhere("u.status = 'active'")
      .groupBy('u.tenantId')
      .getRawMany<{ tenant_id: string; active: string }>();
    return new Map(rows.map((row) => [row.tenant_id, Number(row.active)]));
  }

  /** Live (non-archived) agency_clients: with / without a managed tenant. */
  private async countClients(tenantIds: string[]) {
    const rows = await this.agencyClients
      .createQueryBuilder('c')
      .select('c.tenantId', 'tenant_id')
      .addSelect('COUNT(c.managedTenantId)', 'managed')
      .addSelect(
        'COUNT(*) FILTER (WHERE c.managedTenantId IS NULL)',
        'unmanaged',
      )
      .where('c.tenantId IN (:...tenantIds)', { tenantIds })
      .andWhere('c.archivedAt IS NULL')
      .groupBy('c.tenantId')
      .getRawMany<{ tenant_id: string; managed: string; unmanaged: string }>();
    return new Map(
      rows.map((row) => [
        row.tenant_id,
        { managed: Number(row.managed), unmanaged: Number(row.unmanaged) },
      ]),
    );
  }

  private async loadManagingAgencies(tenantIds: string[]) {
    const rows = await this.agencyClients
      .createQueryBuilder('c')
      .leftJoin(PlatformAccountEntity, 'agency', 'agency.tenantId = c.tenantId')
      .select('c.managedTenantId', 'managed_tenant_id')
      .addSelect('c.tenantId', 'agency_tenant_id')
      .addSelect('agency.id', 'agency_account_id')
      .addSelect('agency.displayName', 'agency_name')
      .where('c.managedTenantId IN (:...tenantIds)', { tenantIds })
      .andWhere('c.archivedAt IS NULL')
      .orderBy('c.createdAt', 'ASC')
      .addOrderBy('c.id', 'ASC')
      .getRawMany<{
        managed_tenant_id: string;
        agency_tenant_id: string;
        agency_account_id: string | null;
        agency_name: string | null;
      }>();
    const result = new Map<string, AdminManagingAgency>();
    for (const row of rows) {
      const existing = result.get(row.managed_tenant_id);
      if (existing) {
        existing.linkCount += 1;
        if (row.agency_tenant_id !== existing.tenantId) {
          existing.ambiguous = true;
        }
        continue;
      }
      result.set(row.managed_tenant_id, {
        tenantId: row.agency_tenant_id,
        accountId: row.agency_account_id,
        displayName: row.agency_name,
        linkCount: 1,
        ambiguous: false,
      });
    }
    return result;
  }

  // ---- detail sources ------------------------------------------------------

  private async loadManagedClients(tenantId: string, limit: number) {
    const counts = (await this.countClients([tenantId])).get(tenantId) ?? {
      managed: 0,
      unmanaged: 0,
    };
    const rows = await this.agencyClients
      .createQueryBuilder('c')
      .leftJoin(
        PlatformAccountEntity,
        'managed',
        'managed.tenantId = c.managedTenantId',
      )
      .select('c.managedTenantId', 'tenant_id')
      .addSelect('managed.id', 'account_id')
      .addSelect('managed.displayName', 'display_name')
      .addSelect('managed.accountType', 'account_type')
      .addSelect('managed.status', 'account_status')
      .where('c.tenantId = :tenantId', { tenantId })
      .andWhere('c.managedTenantId IS NOT NULL')
      .andWhere('c.archivedAt IS NULL')
      .orderBy('managed.displayName', 'ASC', 'NULLS LAST')
      .addOrderBy('c.managedTenantId', 'ASC')
      .limit(limit)
      .getRawMany<{
        tenant_id: string;
        account_id: string | null;
        display_name: string | null;
        account_type: string | null;
        account_status: string | null;
      }>();
    return {
      counts,
      managed: {
        items: rows.map((row) => ({
          tenantId: row.tenant_id,
          accountId: row.account_id,
          displayName: row.display_name,
          accountType: row.account_type,
          accountStatus: row.account_status,
        })),
        total: counts.managed,
        limit,
        truncated: counts.managed > rows.length,
      },
    };
  }

  private async loadWorkspaces(tenantId: string, limit: number) {
    const rows = await this.workspaceUsers
      .createQueryBuilder('u')
      .select('u.workspaceId', 'workspace_id')
      .addSelect('COUNT(*)', 'total')
      .addSelect("COUNT(*) FILTER (WHERE u.status = 'active')", 'active')
      .where('u.tenantId = :tenantId', { tenantId })
      .groupBy('u.workspaceId')
      .orderBy('u.workspaceId', 'ASC')
      .limit(limit + 1)
      .getRawMany<{ workspace_id: string; total: string; active: string }>();
    const total = await this.workspaceUsers
      .createQueryBuilder('u')
      .select('COUNT(DISTINCT u.workspaceId)', 'n')
      .where('u.tenantId = :tenantId', { tenantId })
      .getRawOne<{ n: string }>();
    const items = rows.slice(0, limit).map((row) => ({
      workspaceId: row.workspace_id,
      users: { total: Number(row.total), active: Number(row.active) },
    }));
    const count = Number(total?.n ?? items.length);
    return { items, total: count, limit, truncated: count > items.length };
  }

  private async countUsers(tenantId: string) {
    const row = await this.workspaceUsers
      .createQueryBuilder('u')
      .select('COUNT(*)', 'total')
      .addSelect("COUNT(*) FILTER (WHERE u.status = 'active')", 'active')
      .addSelect("COUNT(*) FILTER (WHERE u.status = 'invited')", 'invited')
      .addSelect("COUNT(*) FILTER (WHERE u.status = 'inactive')", 'inactive')
      .addSelect(
        "COUNT(DISTINCT lower(u.email)) FILTER (WHERE u.status = 'active')",
        'distinct_active',
      )
      .where('u.tenantId = :tenantId', { tenantId })
      .getRawOne<Record<string, string>>();
    return {
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
      invited: Number(row?.invited ?? 0),
      inactive: Number(row?.inactive ?? 0),
      distinctActive: Number(row?.distinct_active ?? 0),
    };
  }

  private async loadUsers(tenantId: string, limit: number) {
    const rows = await this.workspaceUsers
      .createQueryBuilder('u')
      .select([
        'u.id',
        'u.workspaceId',
        'u.name',
        'u.email',
        'u.role',
        'u.status',
      ])
      .where('u.tenantId = :tenantId', { tenantId })
      .orderBy('u.name', 'ASC')
      .addOrderBy('u.email', 'ASC')
      .addOrderBy('u.id', 'ASC')
      .limit(limit)
      .getMany();
    return {
      items: rows.map(
        (row): AdminCustomerUser => ({
          id: row.id,
          workspaceId: row.workspaceId,
          name: row.name,
          email: row.email,
          role: row.role,
          status: row.status,
          lastAccess: null,
        }),
      ),
    };
  }
}

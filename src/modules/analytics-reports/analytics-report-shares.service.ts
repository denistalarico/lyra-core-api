import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomBytes } from 'crypto';
import {
  In,
  IsNull,
  MoreThan,
  Not,
  type EntityManager,
  type FindOptionsWhere,
  type Repository,
} from 'typeorm';
import type { Readable } from 'stream';
import type { CompanyAwareScope } from '../../common/context/company-aware-scope';
import type { RequestContext } from '../../common/context/request-context.interface';
import { FilesService } from '../../common/files/files.service';
import { AgencyUserProfileEntity } from '../agency/entities/agency-settings.entities';
import { LeadFlowAnalyticsReportEntity } from '../leadflow-analytics/entities/leadflow-analytics-report.entity';
import { SocialAnalyticsReportEntity } from '../social-analytics-dashboards/entities/social-analytics-report.entity';
import {
  AnalyticsReportShareEntity,
  type AnalyticsReportProduct,
} from './analytics-report-share.entity';
import { analyticsReportFilename } from './analytics-report.helpers';

type ReportRow = SocialAnalyticsReportEntity | LeadFlowAnalyticsReportEntity;

/** Who is asking. `clientAreaUserId` is set only for a Client Area user. */
export type AnalyticsReportShareActor = {
  userId: string | null;
  clientAreaUserId: string | null;
};

export type AnalyticsReportShareView = {
  id: string;
  createdAt: string;
  createdByName: string | null;
  lastAccessedAt: string | null;
  accessCount: number;
  revokedAt: string | null;
};

export type ResolvedAnalyticsReportShare = {
  share: AnalyticsReportShareEntity;
  report: ReportRow;
};

/** 32 random bytes, `base64url`: always 43 characters of this alphabet. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Live links one emission may have at once. Keeps the whole set inside one
 * listing, so no live link is ever out of sight of whoever can revoke it.
 */
export const MAX_LIVE_SHARES_PER_REPORT = 20;

const REPORT_ENTITY = {
  social: SocialAnalyticsReportEntity,
  leadflow: LeadFlowAnalyticsReportEntity,
} as const;

/** Where a Client Area user's own report definitions live (AR-1). */
const DASHBOARD_TABLE = {
  social: 'social_analytics_dashboards',
  leadflow: 'leadflow_analytics_dashboards',
} as const;

const forbiddenShare = () =>
  new ForbiddenException({
    code: 'analytics_report_share_forbidden',
    message: 'Só é possível compartilhar relatórios seus.',
  });

export const hashAnalyticsReportToken = (token: string) =>
  createHash('sha256').update(token, 'utf8').digest('hex');

/** The caller of an authenticated share route (the Bridge sets `clientAreaContext`). */
export function analyticsReportShareActor(
  ctx: RequestContext,
  request: { clientAreaContext?: { userId: string } },
): AnalyticsReportShareActor {
  return {
    userId: ctx.userId ?? null,
    clientAreaUserId: request.clientAreaContext?.userId ?? null,
  };
}

/**
 * The name the letterhead prints (`AnalyticsReportLetterheadService`). Empty on
 * the Client Area, whose Bridge sets only ids: `create` then reads it.
 */
export function analyticsReportShareCompanyName(
  ctx: RequestContext,
): string | null {
  return (
    ctx.managedContext?.companyName?.trim() ||
    ctx.managedContext?.clientName?.trim() ||
    null
  );
}

/**
 * AR-2 — public links of emitted reports, for both products (D-AR-9/10).
 *
 * The link is a frozen snapshot: it points at one row of
 * `social_analytics_reports` / `leadflow_analytics_reports` and serves the
 * bytes stored at emission, never today's numbers. The token is returned once
 * and stored only as its hash, so a database read cannot rebuild a link.
 *
 * Every authenticated method is scoped by tenant, workspace, Agency Client and
 * Company Context (the forced scope on the Client Area). A Client Area user
 * shares only emissions they issued from a report of their own (D-AR-11: the
 * agency's reports are open-and-export only there), and sees and revokes only
 * their own links; another user's link answers 404, as if it did not exist.
 *
 * ## Links and retention are serialized per scope
 *
 * Making a link, pruning the archive and deleting an emission all run in one
 * transaction holding the same advisory lock (`withScopeLock`). Without it a
 * prune that read the protected ids just before a link was made could delete
 * the emission right after, and the new link would be born dead. So the report
 * rows' deletions live here, with the links they must respect; the product
 * services delete the stored objects afterwards.
 */
@Injectable()
export class AnalyticsReportSharesService {
  private readonly logger = new Logger(AnalyticsReportSharesService.name);

  constructor(
    @InjectRepository(AnalyticsReportShareEntity, 'agency')
    private readonly shares: Repository<AnalyticsReportShareEntity>,
    @InjectRepository(AgencyUserProfileEntity, 'agency')
    private readonly profiles: Repository<AgencyUserProfileEntity>,
    private readonly files: FilesService,
  ) {}

  /**
   * D-AR-11 before anything is emitted: on the Client Area, `POST share` may
   * only emit from a report of the caller's own. The agency is not limited.
   */
  async assertMayShareFrom(
    scope: CompanyAwareScope,
    product: AnalyticsReportProduct,
    dashboardId: string | null,
    actor: AnalyticsReportShareActor,
  ): Promise<void> {
    if (!actor.clientAreaUserId) return;
    if (
      !dashboardId ||
      !(await this.ownsDashboard(
        this.shares.manager,
        scope,
        product,
        dashboardId,
        actor.clientAreaUserId,
      ))
    ) {
      throw forbiddenShare();
    }
  }

  async create(
    scope: CompanyAwareScope,
    product: AnalyticsReportProduct,
    reportId: string,
    actor: AnalyticsReportShareActor,
    companyName: string | null,
  ): Promise<{ share: { id: string; createdAt: string }; token: string }> {
    const name =
      companyName?.trim() || (await this.lookupCompanyName(scope)) || null;
    const token = randomBytes(32).toString('base64url');

    const share = await this.withScopeLock(scope, product, async (manager) => {
      const report = await this.findReport(manager, scope, product, reportId);

      // D-AR-11: on the Client Area only an emission this user issued from a
      // report of their own; the agency's reports stay open-and-export.
      if (
        actor.clientAreaUserId &&
        (report.createdById !== actor.clientAreaUserId ||
          !report.dashboardId ||
          !(await this.ownsDashboard(
            manager,
            scope,
            product,
            report.dashboardId,
            actor.clientAreaUserId,
          )))
      ) {
        throw forbiddenShare();
      }

      // An emission from before the archive kept files has nothing to serve.
      if (!report.storageKey) {
        throw new ConflictException({
          code: 'analytics_report_share_unavailable',
          message: 'O arquivo deste relatório não está disponível.',
        });
      }

      const shares = manager.getRepository(AnalyticsReportShareEntity);
      const live = await shares.count({
        where: this.liveWhere({
          ...this.scopeWhere(scope),
          product,
          reportId: report.id,
        }),
      });
      if (live >= MAX_LIVE_SHARES_PER_REPORT) {
        throw new ConflictException({
          code: 'analytics_report_share_limit',
          message: `Este relatório já tem ${MAX_LIVE_SHARES_PER_REPORT} links ativos. Revogue um para criar outro.`,
        });
      }

      return shares.save(
        shares.create({
          ...this.scopeColumns(scope),
          product,
          reportId: report.id,
          tokenHash: hashAnalyticsReportToken(token),
          companyName: name?.slice(0, 160) || null,
          createdById: actor.userId,
          clientAreaUserId: actor.clientAreaUserId,
          revokedAt: null,
          expiresAt: null,
          lastAccessedAt: null,
          accessCount: 0,
        }),
      );
    });

    return {
      share: { id: share.id, createdAt: share.createdAt.toISOString() },
      token,
    };
  }

  /**
   * Never returns a token (only its hash exists). Live links first: there are
   * at most `MAX_LIVE_SHARES_PER_REPORT`, so the page always holds all of them.
   */
  async list(
    scope: CompanyAwareScope,
    product: AnalyticsReportProduct,
    reportId: string,
    actor: AnalyticsReportShareActor,
  ): Promise<{ items: AnalyticsReportShareView[]; total: number }> {
    await this.findReport(this.shares.manager, scope, product, reportId);

    const [rows, total] = await this.shares.findAndCount({
      where: {
        ...this.scopeWhere(scope),
        product,
        reportId,
        ...(actor.clientAreaUserId
          ? { clientAreaUserId: actor.clientAreaUserId }
          : {}),
      },
      order: {
        revokedAt: { direction: 'DESC', nulls: 'FIRST' },
        createdAt: 'DESC',
      },
      take: 100,
    });
    const names = await this.agencyNames(scope.tenantId, rows);

    const items = rows.map((row) => ({
      id: row.id,
      createdAt: row.createdAt.toISOString(),
      createdByName: row.clientAreaUserId
        ? 'Área do Cliente'
        : row.createdById
          ? (names.get(row.createdById) ?? 'Usuário da agência')
          : null,
      lastAccessedAt: row.lastAccessedAt?.toISOString() ?? null,
      accessCount: row.accessCount,
      revokedAt: row.revokedAt?.toISOString() ?? null,
    }));

    return { items, total };
  }

  /** Idempotent: revoking a revoked link changes nothing. */
  async revoke(
    scope: CompanyAwareScope,
    product: AnalyticsReportProduct,
    shareId: string,
    actor: AnalyticsReportShareActor,
  ): Promise<void> {
    const share = await this.shares.findOne({
      where: {
        ...this.scopeWhere(scope),
        product,
        id: shareId,
        ...(actor.clientAreaUserId
          ? { clientAreaUserId: actor.clientAreaUserId }
          : {}),
      },
    });

    if (!share) throw new NotFoundException('Link não encontrado.');
    if (share.revokedAt) return;

    await this.shares.update(
      { id: share.id, revokedAt: IsNull() },
      { revokedAt: new Date() },
    );
  }

  /**
   * D-AR-10: deletes an emission's row and revokes its links, under the scope
   * lock. Returns the deleted row (for its stored objects) or null.
   */
  deleteReport(
    scope: CompanyAwareScope,
    product: AnalyticsReportProduct,
    reportId: string,
  ): Promise<ReportRow | null> {
    return this.withScopeLock(scope, product, async (manager) => {
      const repository = this.reportRepository(manager, product);
      const report = await repository.findOne({
        where: { ...this.scopeWhere(scope), id: reportId },
      });
      if (!report) return null;

      await manager.getRepository(AnalyticsReportShareEntity).update(
        {
          ...this.scopeWhere(scope),
          product,
          reportId: report.id,
          revokedAt: IsNull(),
        },
        { revokedAt: new Date() },
      );
      await repository.delete({ id: report.id });
      return report;
    });
  }

  /**
   * Retention, under the scope lock: deletes the oldest rows above `limit`,
   * never `keepId` (the emission being recorded) nor one with a live link
   * (D-AR-10). Protected rows still count, so the archive may stay above the
   * limit. Returns the deleted rows, whose objects the caller removes.
   */
  pruneReports(
    scope: CompanyAwareScope,
    product: AnalyticsReportProduct,
    keepId: string,
    limit: number,
  ): Promise<ReportRow[]> {
    return this.withScopeLock(scope, product, async (manager) => {
      const repository = this.reportRepository(manager, product);
      const total = await repository.count({ where: this.scopeWhere(scope) });
      if (total <= limit) return [];

      const live = await manager
        .getRepository(AnalyticsReportShareEntity)
        .find({
          where: this.liveWhere({ ...this.scopeWhere(scope), product }),
          select: { reportId: true },
        });
      const keep = [...new Set([keepId, ...live.map((row) => row.reportId)])];
      const oldest = await repository.find({
        where: { ...this.scopeWhere(scope), id: Not(In(keep)) },
        order: { createdAt: 'ASC' },
        take: total - limit,
      });
      if (oldest.length) {
        await repository.delete({ id: In(oldest.map((row) => row.id)) });
      }
      return oldest;
    });
  }

  /**
   * The live share behind a public token, with its report. `null` for a
   * malformed, unknown, revoked or expired token, and for a share whose report
   * is gone or lives in another scope: the caller answers all of them with the
   * same 404.
   */
  async resolve(token: unknown): Promise<ResolvedAnalyticsReportShare | null> {
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null;

    const share = await this.shares.findOne({
      where: {
        tokenHash: hashAnalyticsReportToken(token),
        revokedAt: IsNull(),
      },
    });

    if (!share) return null;
    if (share.expiresAt && share.expiresAt.getTime() <= Date.now()) {
      return null;
    }

    const report = await this.reportRepository(
      this.shares.manager,
      share.product,
    ).findOne({
      where: { ...this.scopeWhere(share), id: share.reportId },
    });

    // No stored PDF (an emission older than the archive's files): nothing to show.
    return report?.storageKey ? { share, report } : null;
  }

  /** Best effort: a failed counter never fails the page. */
  async touch(id: string): Promise<void> {
    await this.shares
      .update(id, {
        lastAccessedAt: new Date(),
        accessCount: () => 'access_count + 1',
      })
      .catch((error) =>
        this.logger.warn(
          `Failed to record access to report share ${id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      );
  }

  publicView(resolved: ResolvedAnalyticsReportShare) {
    return {
      title: resolved.report.title,
      companyName: resolved.share.companyName,
      periodSince: resolved.report.periodSince,
      periodUntil: resolved.report.periodUntil,
      issuedAt: resolved.report.createdAt.toISOString(),
      hasHtml: Boolean(resolved.report.htmlStorageKey),
    };
  }

  /** The stored PDF bytes, or `null` when the object is missing. */
  async openPdf(
    resolved: ResolvedAnalyticsReportShare,
  ): Promise<{ body: Readable; filename: string } | null> {
    const { report } = resolved;
    const body = await this.open(report.storageKey);

    return body
      ? {
          body,
          filename:
            report.fileName ??
            analyticsReportFilename(
              report.title,
              report.periodSince,
              report.periodUntil,
            ),
        }
      : null;
  }

  /** The HTML the PDF was printed from, or `null` (older emissions have none). */
  openHtml(resolved: ResolvedAnalyticsReportShare): Promise<Readable | null> {
    return this.open(resolved.report.htmlStorageKey);
  }

  private async open(key: string | null): Promise<Readable | null> {
    if (!key) return null;
    try {
      return (await this.files.getPrivateAsset(key)).body;
    } catch (error) {
      if (error instanceof NotFoundException) return null;
      throw error;
    }
  }

  private async findReport(
    manager: EntityManager,
    scope: CompanyAwareScope,
    product: AnalyticsReportProduct,
    reportId: string,
  ): Promise<ReportRow> {
    const report = await this.reportRepository(manager, product).findOne({
      where: { ...this.scopeWhere(scope), id: reportId },
    });

    if (!report) throw new NotFoundException('Relatório não encontrado.');
    return report;
  }

  private async agencyNames(
    tenantId: string,
    rows: AnalyticsReportShareEntity[],
  ): Promise<Map<string, string>> {
    const ids = [
      ...new Set(
        rows
          .filter((row) => !row.clientAreaUserId && row.createdById)
          .map((row) => row.createdById!),
      ),
    ];
    if (!ids.length) return new Map();

    const profiles = await this.profiles.find({
      where: { tenantId, userId: In(ids) },
      select: { userId: true, displayName: true, email: true },
    });

    return new Map(
      profiles.map((profile) => [
        profile.userId,
        profile.displayName?.trim() ||
          profile.email?.trim() ||
          'Usuário da agência',
      ]),
    );
  }

  private reportRepository(
    manager: EntityManager,
    product: AnalyticsReportProduct,
  ): Repository<ReportRow> {
    return manager.getRepository(
      REPORT_ENTITY[product],
    ) as unknown as Repository<ReportRow>;
  }

  /** One transaction per scope and product, serialized by an advisory lock. */
  private withScopeLock<T>(
    scope: CompanyAwareScope,
    product: AnalyticsReportProduct,
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    const key = [
      'analytics-report-retention',
      product,
      scope.tenantId,
      scope.workspaceId,
      scope.agencyClientId ?? 'agency',
      scope.companyContextId ?? 'root',
    ].join(':');

    return this.shares.manager.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
      return work(manager);
    });
  }

  /** A report definition of this Client Area user (`client_area_owner_user_id`). */
  private async ownsDashboard(
    manager: EntityManager,
    scope: CompanyAwareScope,
    product: AnalyticsReportProduct,
    dashboardId: string,
    clientAreaUserId: string,
  ): Promise<boolean> {
    const rows = await manager.query<unknown[]>(
      `SELECT 1 FROM ${DASHBOARD_TABLE[product]}
        WHERE id = $1 AND tenant_id = $2 AND workspace_id = $3
          AND agency_client_id IS NOT DISTINCT FROM $4::uuid
          AND company_context_id IS NOT DISTINCT FROM $5::uuid
          AND client_area_owner_user_id = $6`,
      [
        dashboardId,
        scope.tenantId,
        scope.workspaceId,
        scope.agencyClientId,
        scope.companyContextId,
        clientAreaUserId,
      ],
    );
    return rows.length > 0;
  }

  /**
   * The company's name as the agency's managed context names it (company
   * contact, else the Agency Client), for a caller whose context carries only
   * ids: the Client Area Bridge.
   */
  private async lookupCompanyName(
    scope: CompanyAwareScope,
  ): Promise<string | null> {
    if (!scope.agencyClientId) return null;

    const [row] = await this.shares.manager.query<
      Array<{ name: string | null }>
    >(
      `SELECT COALESCE(NULLIF(btrim(ct.display_name), ''), NULLIF(btrim(c.display_name), '')) AS name
         FROM agency_clients c
         LEFT JOIN agency_client_company_contexts cc
           ON cc.id = $4::uuid AND cc.agency_client_id = c.id
          AND cc.tenant_id = c.tenant_id AND cc.workspace_id = c.workspace_id
         LEFT JOIN contacts ct
           ON ct.id = cc.company_contact_id
          AND ct.tenant_id = c.tenant_id AND ct.workspace_id = c.workspace_id
        WHERE c.id = $3 AND c.tenant_id = $1 AND c.workspace_id = $2`,
      [
        scope.tenantId,
        scope.workspaceId,
        scope.agencyClientId,
        scope.companyContextId,
      ],
    );
    return row?.name ?? null;
  }

  /** Not revoked and not expired. */
  private liveWhere(
    base: FindOptionsWhere<AnalyticsReportShareEntity>,
  ): FindOptionsWhere<AnalyticsReportShareEntity>[] {
    return [
      { ...base, revokedAt: IsNull(), expiresAt: IsNull() },
      { ...base, revokedAt: IsNull(), expiresAt: MoreThan(new Date()) },
    ];
  }

  private scopeColumns(scope: CompanyAwareScope) {
    return {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      agencyClientId: scope.agencyClientId,
      companyContextId: scope.companyContextId,
    };
  }

  private scopeWhere(scope: CompanyAwareScope) {
    return {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      agencyClientId:
        scope.agencyClientId === null ? IsNull() : scope.agencyClientId,
      companyContextId:
        scope.companyContextId === null ? IsNull() : scope.companyContextId,
    };
  }
}

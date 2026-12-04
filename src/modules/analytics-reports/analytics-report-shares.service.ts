import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomBytes } from 'crypto';
import { In, IsNull, Repository } from 'typeorm';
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

/** The same name the letterhead prints (`AnalyticsReportLetterheadService`). */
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
 * shares only emissions they issued and sees and revokes only their own links;
 * another user's link answers 404, as if it did not exist.
 */
@Injectable()
export class AnalyticsReportSharesService {
  private readonly logger = new Logger(AnalyticsReportSharesService.name);

  constructor(
    @InjectRepository(AnalyticsReportShareEntity, 'agency')
    private readonly shares: Repository<AnalyticsReportShareEntity>,
    @InjectRepository(SocialAnalyticsReportEntity, 'agency')
    private readonly socialReports: Repository<SocialAnalyticsReportEntity>,
    @InjectRepository(LeadFlowAnalyticsReportEntity, 'agency')
    private readonly leadflowReports: Repository<LeadFlowAnalyticsReportEntity>,
    @InjectRepository(AgencyUserProfileEntity, 'agency')
    private readonly profiles: Repository<AgencyUserProfileEntity>,
    private readonly files: FilesService,
  ) {}

  async create(
    scope: CompanyAwareScope,
    product: AnalyticsReportProduct,
    reportId: string,
    actor: AnalyticsReportShareActor,
    companyName: string | null,
  ): Promise<{ share: { id: string; createdAt: string }; token: string }> {
    const report = await this.findReport(scope, product, reportId);

    // D-AR-11: on the Client Area, agency emissions are read-only.
    if (
      actor.clientAreaUserId &&
      report.createdById !== actor.clientAreaUserId
    ) {
      throw new ForbiddenException({
        code: 'analytics_report_share_forbidden',
        message: 'Só é possível compartilhar relatórios emitidos por você.',
      });
    }

    const token = randomBytes(32).toString('base64url');
    const share = await this.shares.save(
      this.shares.create({
        ...this.scopeColumns(scope),
        product,
        reportId: report.id,
        tokenHash: hashAnalyticsReportToken(token),
        companyName: companyName?.trim().slice(0, 160) || null,
        createdById: actor.userId,
        clientAreaUserId: actor.clientAreaUserId,
        revokedAt: null,
        expiresAt: null,
        lastAccessedAt: null,
        accessCount: 0,
      }),
    );

    return {
      share: { id: share.id, createdAt: share.createdAt.toISOString() },
      token,
    };
  }

  /** Never returns a token (only its hash exists). */
  async list(
    scope: CompanyAwareScope,
    product: AnalyticsReportProduct,
    reportId: string,
    actor: AnalyticsReportShareActor,
  ): Promise<AnalyticsReportShareView[]> {
    await this.findReport(scope, product, reportId);

    const rows = await this.shares.find({
      where: {
        ...this.scopeWhere(scope),
        product,
        reportId,
        ...(actor.clientAreaUserId
          ? { clientAreaUserId: actor.clientAreaUserId }
          : {}),
      },
      order: { createdAt: 'DESC' },
      take: 100,
    });
    const names = await this.agencyNames(scope.tenantId, rows);

    return rows.map((row) => ({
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

  /** D-AR-10: deleting an emitted report revokes its links. */
  async revokeForReport(
    product: AnalyticsReportProduct,
    report: { id: string; tenantId: string; workspaceId: string },
  ): Promise<void> {
    await this.shares.update(
      {
        tenantId: report.tenantId,
        workspaceId: report.workspaceId,
        product,
        reportId: report.id,
        revokedAt: IsNull(),
      },
      { revokedAt: new Date() },
    );
  }

  /**
   * D-AR-10: ids of the scope's reports with a live link, which retention
   * must keep. An expired link no longer protects its report.
   */
  async activeReportIds(
    scope: CompanyAwareScope,
    product: AnalyticsReportProduct,
  ): Promise<string[]> {
    const rows = await this.shares.find({
      where: { ...this.scopeWhere(scope), product, revokedAt: IsNull() },
      select: { reportId: true, expiresAt: true },
    });
    const now = Date.now();

    return [
      ...new Set(
        rows
          .filter((row) => !row.expiresAt || row.expiresAt.getTime() > now)
          .map((row) => row.reportId),
      ),
    ];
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

    const report = await this.repository(share.product).findOne({
      where: { ...this.scopeWhere(share), id: share.reportId },
    });

    return report ? { share, report } : null;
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
    scope: CompanyAwareScope,
    product: AnalyticsReportProduct,
    reportId: string,
  ): Promise<ReportRow> {
    const report = await this.repository(product).findOne({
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

  private repository(product: AnalyticsReportProduct): Repository<ReportRow> {
    return (
      product === 'social' ? this.socialReports : this.leadflowReports
    ) as Repository<ReportRow>;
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

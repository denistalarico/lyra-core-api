import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import type { Readable } from 'stream';
import { FilesService } from '../../../common/files/files.service';
import {
  resolveCompanyAwareScope,
  type CompanyAwareScope,
} from '../../../common/context/company-aware-scope';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { DocumentPdfRendererService } from '../../document-layouts/document-pdf-renderer.service';
import { AgencyUserProfileEntity } from '../../agency/entities/agency-settings.entities';
import { AnalyticsReportLetterheadService } from '../../analytics-reports/analytics-report-letterhead.service';
import { AnalyticsReportSharesService } from '../../analytics-reports/analytics-report-shares.service';
import {
  analyticsReportFilename,
  isAllowedReportRequest,
  normalizeReportTimezone,
} from '../../analytics-reports/analytics-report.helpers';
import {
  AGENCY_DASHBOARD_PRINCIPAL,
  type AnalyticsDashboardPrincipal,
} from '../../analytics-overview/analytics-dashboard-client-area.policy';
import type { DashboardChannelId } from '../dashboard-layout.contract';
import { SocialAnalyticsReportEntity } from '../entities';
import {
  parseReportSnapshot,
  ReportSnapshotError,
  type ReportOrientation,
  type ReportPageMode,
  type ReportSnapshot,
} from '../report-snapshot.contract';
import { buildSocialAnalyticsReportHtml } from './social-analytics-report.renderer';

export { isAllowedReportRequest };

export type SocialAnalyticsReportView = {
  id: string;
  title: string;
  dashboardId: string | null;
  channels: DashboardChannelId[];
  periodSince: string;
  periodUntil: string;
  pageMode: ReportPageMode;
  createdAt: string;
  issuedByName: string | null;
  issuedTimezone: string | null;
  fileAvailable: boolean;
};

export type RenderReportRequest = {
  title: string;
  dashboardId: string | null;
  channels: DashboardChannelId[];
  since: string;
  until: string;
  pageMode: ReportPageMode;
  orientation: ReportOrientation;
  issuedTimezone?: string;
  /** The dashboard as the operator sees it. See the contract module. */
  snapshot: unknown;
  /** Skips persistence — the preview renders the same PDF and stores nothing. */
  persist: boolean;
};

const MAX_REPORTS_PER_SCOPE = 200;

/**
 * Renders and records the Analytics report — Etapa 9.
 *
 * ## The archive stores the original emitted bytes
 *
 * Each successful emission goes to the private object bucket before its
 * database row is committed. The archive serves those bytes back; it never
 * rebuilds a document from a dashboard that may since have changed.
 *
 * ## The letterhead is server-side
 *
 * The body of the document comes from the client, because it has to look like
 * the screen it was exported from (see `report-snapshot.contract.ts`). The
 * header and footer do not: they are the agency's document model (Vendas ›
 * Layout de documentos, one per tenant and workspace), and the client's name
 * and logo come from the managed context and their Brand Kit. The masthead of a
 * document that gets forwarded to a client is exactly the part that must not be
 * settable by whatever posted the body.
 */
@Injectable()
export class SocialAnalyticsReportService {
  private readonly logger = new Logger(SocialAnalyticsReportService.name);

  constructor(
    @InjectRepository(SocialAnalyticsReportEntity, 'agency')
    private readonly reports: Repository<SocialAnalyticsReportEntity>,
    @InjectRepository(AgencyUserProfileEntity, 'agency')
    private readonly profiles: Repository<AgencyUserProfileEntity>,
    private readonly letterheads: AnalyticsReportLetterheadService,
    private readonly pdfRenderer: DocumentPdfRendererService,
    private readonly files: FilesService,
    private readonly shares: AnalyticsReportSharesService,
  ) {}

  /**
   * Every emission retention keeps (`MAX_REPORTS_PER_SCOPE`), newest first: the
   * Relatórios list reads each report's last emission from here, so a cut
   * below the retention would report an emitted report as never emitted.
   */
  async list(
    scope: CompanyAwareScope,
    principal: AnalyticsDashboardPrincipal = AGENCY_DASHBOARD_PRINCIPAL,
  ): Promise<SocialAnalyticsReportView[]> {
    const rows = await this.reports.find({
      where: this.where(scope),
      order: { createdAt: 'DESC' },
      take: MAX_REPORTS_PER_SCOPE,
    });

    return (await this.visibleTo(rows, principal)).map((row) =>
      this.toView(row),
    );
  }

  /**
   * Builds the report's HTML. The preview and the export both go through here
   * and through `renderPdf`, so what the operator approves in the overlay is
   * the document that is printed.
   */
  private async build(
    ctx: RequestContext,
    request: RenderReportRequest,
  ): Promise<{ html: string; title: string; logoUrl: string | null }> {
    const scope = resolveCompanyAwareScope(ctx);
    const title = request.title.trim();

    if (!title) {
      throw new BadRequestException('Informe um título para o relatório.');
    }

    if (request.since > request.until) {
      throw new BadRequestException(
        'O início do período não pode ser posterior ao fim.',
      );
    }

    let snapshot: ReportSnapshot;

    try {
      snapshot = parseReportSnapshot(request.snapshot);
    } catch (error) {
      if (error instanceof ReportSnapshotError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }

    const { letterhead, logoUrl } = await this.letterheads.resolve(ctx, scope);

    return {
      title,
      logoUrl,
      html: buildSocialAnalyticsReportHtml({
        title,
        periodSince: request.since,
        periodUntil: request.until,
        pageMode: request.pageMode,
        orientation: request.orientation,
        snapshot,
        letterhead,
      }),
    };
  }

  /**
   * Renders the PDF and, unless this is a preview, records the emission.
   *
   * The row is written *after* a successful render. A report that failed to
   * generate is not a report the client ever received, and listing it in the
   * Relatórios tab would offer a reprint of something that never existed.
   */
  async renderPdf(
    ctx: RequestContext,
    request: RenderReportRequest,
  ): Promise<{
    buffer: Buffer;
    filename: string;
    /** The archived emission; null for a preview. */
    report: SocialAnalyticsReportView | null;
  }> {
    const scope = resolveCompanyAwareScope(ctx);
    const { html, title, logoUrl } = await this.build(ctx, request);

    const buffer = await this.pdfRenderer.renderHtmlToPdf(html, {
      format: 'A4',
      // The document's `@page` sets the size, the orientation and the margins
      // the footer is printed in; margins here would compound with those.
      preferCSSPageSize: true,
      margin: { top: '0', right: '0', bottom: '0', left: '0' },
      untrusted: {
        allowRequest: (url) => isAllowedReportRequest(url, logoUrl),
      },
    });

    const filename = analyticsReportFilename(
      title,
      request.since,
      request.until,
    );
    const report = request.persist
      ? await this.record(
          scope,
          ctx.userId ?? null,
          request,
          title,
          buffer,
          html,
          filename,
        )
      : null;

    return { buffer, filename, report };
  }

  private async record(
    scope: CompanyAwareScope,
    actorId: string | null,
    request: RenderReportRequest,
    title: string,
    buffer: Buffer,
    html: string,
    filename: string,
  ): Promise<SocialAnalyticsReportView> {
    const id = randomUUID();
    const storageKey = this.storageKey(scope, id);
    const htmlStorageKey = this.storageKey(scope, id, 'html');
    const issuedByName = await this.resolveActorName(scope.tenantId, actorId);
    const issuedTimezone = normalizeReportTimezone(request.issuedTimezone);

    await this.files.uploadPrivateBuffer({
      body: buffer,
      path: storageKey,
      contentType: 'application/pdf',
    });

    let saved: SocialAnalyticsReportEntity;
    try {
      // AR-2: the public link shows this HTML; it is the very string the PDF
      // was printed from, stored byte for byte.
      await this.files.uploadPrivateBuffer({
        body: Buffer.from(html, 'utf8'),
        path: htmlStorageKey,
        contentType: 'text/html; charset=utf-8',
      });
      saved = await this.reports.save(
        this.reports.create({
          id,
          tenantId: scope.tenantId,
          workspaceId: scope.workspaceId,
          agencyClientId: scope.agencyClientId,
          companyContextId: scope.companyContextId,
          dashboardId: request.dashboardId,
          title,
          channels: request.channels,
          periodSince: request.since,
          periodUntil: request.until,
          pageMode: request.pageMode,
          fileUrl: null,
          storageKey,
          htmlStorageKey,
          fileName: filename,
          createdById: actorId,
          issuedByName,
          issuedTimezone,
        }),
      );
    } catch (error) {
      await this.deleteObjects([storageKey, htmlStorageKey]).catch(
        (cleanupError) =>
          this.logger.error(
            `Failed to clean up Social Analytics report ${id}: ${
              cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError)
            }`,
          ),
      );
      throw error;
    }

    // Retention must not turn a successfully archived emission into a failed
    // download. A later emission retries this cleanup, while this row keeps
    // pointing at the original PDF that has already been stored.
    await this.prune(scope, saved.id).catch((error) =>
      this.logger.error(
        `Failed to prune Social Analytics reports for tenant=${scope.tenantId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
    );

    return this.toView(saved);
  }

  async getFile(
    scope: CompanyAwareScope,
    id: string,
    principal: AnalyticsDashboardPrincipal = AGENCY_DASHBOARD_PRINCIPAL,
  ): Promise<{ body: Readable; contentType: string; filename: string }> {
    const report = await this.reports.findOne({
      where: { ...this.where(scope), id },
    });

    // Another user's private emission is as absent as one of another company.
    if (
      !report?.storageKey ||
      (await this.visibleTo([report], principal)).length === 0
    ) {
      throw new NotFoundException(
        'O arquivo deste relatório não está disponível.',
      );
    }

    const asset = await this.files.getPrivateAsset(report.storageKey);
    return {
      body: asset.body,
      contentType: asset.contentType,
      filename:
        report.fileName ??
        analyticsReportFilename(
          report.title,
          report.periodSince,
          report.periodUntil,
        ),
    };
  }

  async remove(scope: CompanyAwareScope, id: string): Promise<void> {
    // D-AR-10: the row goes with its public links, under the lock link creation
    // also takes. The objects follow; a failure there leaves an orphan object,
    // never a history row pointing at a missing file.
    const report = await this.shares.deleteReport(scope, 'social', id);
    if (report) await this.deleteObjectsQuietly([report]);
  }

  /** The emission being recorded (`keepId`) is never its own victim. */
  private async prune(scope: CompanyAwareScope, keepId: string): Promise<void> {
    const removed = await this.shares.pruneReports(
      scope,
      'social',
      keepId,
      MAX_REPORTS_PER_SCOPE,
    );
    await this.deleteObjectsQuietly(removed);
  }

  private async deleteObjects(keys: Array<string | null>): Promise<void> {
    for (const path of keys) {
      if (path) await this.files.deleteObject({ bucket: 'private', path });
    }
  }

  /** After the rows are gone: each object on its own, failures only logged. */
  private async deleteObjectsQuietly(
    rows: Array<{ storageKey: string | null; htmlStorageKey: string | null }>,
  ): Promise<void> {
    const keys = rows.flatMap((row) => [row.storageKey, row.htmlStorageKey]);
    const results = await Promise.allSettled(
      keys.map((path) =>
        path
          ? this.files.deleteObject({ bucket: 'private', path })
          : Promise.resolve(),
      ),
    );
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        this.logger.error(
          `Failed to delete Social Analytics report object ${keys[index]}: ${
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason)
          }`,
        );
      }
    });
  }

  private async resolveActorName(
    tenantId: string,
    actorId: string | null,
  ): Promise<string> {
    if (!actorId) return 'Automação Lyra';

    const profile = await this.profiles.findOne({
      where: { tenantId, userId: actorId },
      select: { displayName: true, email: true },
    });

    return (
      profile?.displayName?.trim() ||
      profile?.email?.trim() ||
      'Usuário da agência'
    );
  }

  private storageKey(
    scope: CompanyAwareScope,
    id: string,
    extension: 'pdf' | 'html' = 'pdf',
  ): string {
    return [
      'social-analytics-reports',
      scope.tenantId,
      scope.workspaceId,
      scope.agencyClientId ?? 'agency',
      scope.companyContextId ?? 'root',
      `${id}.${extension}`,
    ].join('/');
  }

  /**
   * D-AR-11 — on the Client Area, an emission of another user's private report
   * is not listed nor served; the issuer keeps theirs. The Agency, which does
   * not own private reports, is not limited here (as in the share routes).
   */
  private async visibleTo<Row extends SocialAnalyticsReportEntity>(
    rows: Row[],
    principal: AnalyticsDashboardPrincipal,
  ): Promise<Row[]> {
    const viewer = principal.clientAreaUserId;
    if (!viewer) return rows;

    const sources = [
      ...new Set(
        rows
          .filter((row) => row.dashboardId && row.createdById !== viewer)
          .map((row) => row.dashboardId as string),
      ),
    ];
    if (sources.length === 0) return rows;

    const hidden = new Set(
      (
        await this.reports.manager.query<Array<{ id: string }>>(
          `SELECT id FROM social_analytics_dashboards
            WHERE id = ANY($1::uuid[])
              AND client_area_owner_user_id IS NOT NULL
              AND client_area_owner_user_id <> $2`,
          [sources, viewer],
        )
      ).map((row) => row.id),
    );

    return rows.filter(
      (row) =>
        row.createdById === viewer ||
        !row.dashboardId ||
        !hidden.has(row.dashboardId),
    );
  }

  private where(scope: CompanyAwareScope) {
    return {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      agencyClientId:
        scope.agencyClientId === null ? IsNull() : scope.agencyClientId,
      companyContextId:
        scope.companyContextId === null ? IsNull() : scope.companyContextId,
    };
  }

  private toView(row: SocialAnalyticsReportEntity): SocialAnalyticsReportView {
    return {
      id: row.id,
      title: row.title,
      dashboardId: row.dashboardId,
      channels: row.channels ?? [],
      periodSince: row.periodSince,
      periodUntil: row.periodUntil,
      pageMode: row.pageMode,
      createdAt: row.createdAt.toISOString(),
      issuedByName: row.issuedByName,
      issuedTimezone: row.issuedTimezone,
      fileAvailable: Boolean(row.storageKey),
    };
  }
}

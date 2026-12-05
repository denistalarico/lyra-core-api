import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { resolveCompanyAwareScope } from '../../common/context/company-aware-scope';
import { analyticsDashboardPrincipal } from '../analytics-overview/analytics-dashboard-client-area.policy';
import { ClientAreaExposed } from '../client-area/client-area.decorators';
import type { ClientAreaRequest } from '../client-area/client-area.types';
import {
  analyticsReportShareActor,
  analyticsReportShareCompanyName,
  AnalyticsReportSharesService,
} from '../analytics-reports/analytics-report-shares.service';
import { RequestContextData } from '../../common/context/request-context.decorator';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PdfEngineUnavailableError } from '../document-layouts/document-pdf-renderer.service';
import {
  PermissionsGuard,
  RequirePermission,
  RequireProductEntitlement,
} from '../permissions';
import {
  CreateSocialAnalyticsReportDto,
  PreviewSocialAnalyticsReportDto,
} from './dto/social-analytics-report.dto';
import {
  SocialAnalyticsReportService,
  type RenderReportRequest,
} from './services/social-analytics-report.service';

/**
 * Emitting a report is a read of numbers the caller can already see, rendered
 * onto paper — so it is governed by the report-viewing permission, not by the
 * one that reshapes a dashboard. Deleting an archived emission is different:
 * it removes a record of what was sent to a client, which is the kind of change
 * the manage permission exists for.
 */
const READ_PERMISSION = 'social.analytics.reports.view.operational';
const MANAGE_PERMISSION =
  'social.analytics.dashboards.manage.admin_or_explicit';

/**
 * Report export and the Relatórios tab — Etapa 9.
 *
 * A sibling of `social/analytics/dashboards` rather than a route under it: a
 * report outlives the dashboard it came from, and the archive is listed on its
 * own tab. Shares the module because it shares the scope resolution, the
 * permissions and the reports table.
 */
@Controller('social/analytics/reports')
export class SocialAnalyticsReportsController {
  private readonly logger = new Logger(SocialAnalyticsReportsController.name);

  constructor(
    private readonly service: SocialAnalyticsReportService,
    private readonly shares: AnalyticsReportSharesService,
  ) {}

  @ClientAreaExposed('analytics')
  @Get()
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(READ_PERMISSION)
  async list(
    @RequestContextData() ctx: RequestContext,
    @Req() request: ClientAreaRequest,
  ) {
    const items = await this.service.list(
      resolveCompanyAwareScope(ctx),
      analyticsDashboardPrincipal(request),
    );

    return { items, total: items.length };
  }

  /**
   * The preview overlay's content: the same PDF the export produces, shown
   * inline and never recorded (see the DTO).
   *
   * A PDF rather than HTML, although it costs a Playwright launch: pages exist
   * only in print, so an HTML preview shows one endless sheet, with none of the
   * page breaks, margins or page footers the operator is deciding on.
   */
  @ClientAreaExposed('analytics')
  @Post('preview')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(READ_PERMISSION)
  async preview(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: PreviewSocialAnalyticsReportDto,
    @Res({ passthrough: false }) response: Response,
  ) {
    const report = await this.render(ctx, dto, { persist: false });

    response.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${report.filename}"`,
      'Cache-Control': 'no-store',
    });

    return response.send(report.buffer);
  }

  @ClientAreaExposed('analytics')
  @Post('pdf')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(READ_PERMISSION)
  async renderPdf(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateSocialAnalyticsReportDto,
    @Res({ passthrough: false }) response: Response,
  ) {
    const report = await this.render(ctx, dto, { persist: true });

    response.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${report.filename}"`,
      'Cache-Control': 'no-store',
    });

    return response.send(report.buffer);
  }

  /** The original emitted bytes, never a re-render of today's dashboard. */
  @ClientAreaExposed('analytics')
  @Get(':id/file')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(READ_PERMISSION)
  async file(
    @RequestContextData() ctx: RequestContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('disposition') disposition: string | undefined,
    @Req() request: ClientAreaRequest,
    @Res({ passthrough: false }) response: Response,
  ) {
    const report = await this.service.getFile(
      resolveCompanyAwareScope(ctx),
      id,
      analyticsDashboardPrincipal(request),
    );
    const inline = disposition === 'inline';

    response.set({
      'Content-Type': report.contentType,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${report.filename}"`,
      'Cache-Control': 'private, no-store',
    });
    report.body.pipe(response);
  }

  /**
   * AR-2 (D-AR-9) — emits like `pdf` and makes a public link to that emission.
   * The token is in this answer only; the database keeps its hash.
   */
  @ClientAreaExposed('analytics')
  @Post('share')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(MANAGE_PERMISSION)
  async emitAndShare(
    @RequestContextData() ctx: RequestContext,
    @Req() request: ClientAreaRequest,
    @Body() dto: CreateSocialAnalyticsReportDto,
  ) {
    const scope = resolveCompanyAwareScope(ctx);
    const actor = analyticsReportShareActor(ctx, request);
    // Refused before anything is emitted (D-AR-11 on the Client Area).
    await this.shares.assertMayShareFrom(
      scope,
      'social',
      dto.dashboardId ?? null,
      actor,
    );
    const { report } = await this.render(ctx, dto, { persist: true });
    const { share, token } = await this.shares.create(
      scope,
      'social',
      report!.id,
      actor,
      analyticsReportShareCompanyName(ctx),
    );

    return { report, share, token };
  }

  /** A public link to an emission already in the archive. */
  @ClientAreaExposed('analytics')
  @Post(':id/shares')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(MANAGE_PERMISSION)
  createShare(
    @RequestContextData() ctx: RequestContext,
    @Req() request: ClientAreaRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.shares.create(
      resolveCompanyAwareScope(ctx),
      'social',
      id,
      analyticsReportShareActor(ctx, request),
      analyticsReportShareCompanyName(ctx),
    );
  }

  /**
   * The links of an emission, never their tokens. A read, like the archive it
   * belongs to; on the Client Area only the caller's own links.
   */
  @ClientAreaExposed('analytics')
  @Get(':id/shares')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(READ_PERMISSION)
  listShares(
    @RequestContextData() ctx: RequestContext,
    @Req() request: ClientAreaRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.shares.list(
      resolveCompanyAwareScope(ctx),
      'social',
      id,
      analyticsReportShareActor(ctx, request),
    );
  }

  @ClientAreaExposed('analytics')
  @Delete('shares/:shareId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(MANAGE_PERMISSION)
  async revokeShare(
    @RequestContextData() ctx: RequestContext,
    @Req() request: ClientAreaRequest,
    @Param('shareId', new ParseUUIDPipe()) shareId: string,
  ) {
    await this.shares.revoke(
      resolveCompanyAwareScope(ctx),
      'social',
      shareId,
      analyticsReportShareActor(ctx, request),
    );
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequireProductEntitlement('social')
  @RequirePermission(MANAGE_PERMISSION)
  async remove(
    @RequestContextData() ctx: RequestContext,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    await this.service.remove(resolveCompanyAwareScope(ctx), id);
  }

  private async render(
    ctx: RequestContext,
    dto: CreateSocialAnalyticsReportDto,
    options: { persist: boolean },
  ) {
    try {
      return await this.service.renderPdf(ctx, this.toRequest(dto, options));
    } catch (error) {
      // The engine being absent is an environment problem, not a bad request:
      // in production the Playwright chromium build lives in `/root/.cache`, so
      // a unit whose drop-in lacks `HOME=/root` and `ProtectHome=no` fails here
      // and nowhere else (`project_pdf_playwright_path`). A 503 with a sentence
      // is what tells the operator to retry rather than to re-configure their
      // report.
      if (error instanceof PdfEngineUnavailableError) {
        this.logger.error(
          `PDF engine unavailable while generating a Social Analytics report: ${
            error.cause instanceof Error
              ? error.cause.message
              : String(error.cause)
          }`,
        );

        throw new ServiceUnavailableException(
          'Não foi possível gerar o PDF no momento. Tente novamente em instantes.',
        );
      }

      throw error;
    }
  }

  private toRequest(
    dto: CreateSocialAnalyticsReportDto,
    options: { persist: boolean },
  ): RenderReportRequest {
    return {
      title: dto.title,
      dashboardId: dto.dashboardId ?? null,
      channels: dto.channels,
      // A calendar day, kept as the `YYYY-MM-DD` string it arrived as. Parsing
      // it into a Date would re-anchor it to the server's zone and can shift
      // the printed period by a day.
      since: dto.since.slice(0, 10),
      until: dto.until.slice(0, 10),
      pageMode: dto.pageMode,
      orientation: dto.orientation ?? 'landscape',
      issuedTimezone: dto.issuedTimezone,
      snapshot: dto.snapshot,
      persist: options.persist,
    };
  }
}

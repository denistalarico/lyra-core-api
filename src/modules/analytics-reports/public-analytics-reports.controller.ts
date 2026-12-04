import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Readable } from 'stream';
import { AnalyticsReportSharesService } from './analytics-report-shares.service';

/** Sent with every public answer, the 404 included. */
export const PUBLIC_REPORT_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
} as const;

/**
 * The stored HTML never runs anything: `sandbox` without `allow-scripts`, and
 * nothing loads but inline styles and data/https images and fonts (the
 * snapshot inlines its images as `data:`; the client logo may be https).
 */
export const PUBLIC_REPORT_HTML_CSP =
  "sandbox; default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; font-src data: https:";

/** One body for every refusal, so a token's state cannot be told apart. */
export const PUBLIC_REPORT_NOT_FOUND = {
  statusCode: 404,
  message: 'Relatório não encontrado.',
} as const;

/**
 * AR-2 — the public link of an emitted report (D-AR-9). No guard: the token
 * is the credential. `/api/public/analytics-reports/` has its own per-IP zone
 * at the edge (`infra/nginx/conf.d/lyra-rate-limit.conf`), and the page
 * `/r/[token]` calls it from the visitor's browser so that limit is theirs.
 *
 * Malformed, unknown, revoked, expired, or pointing at a report or object that
 * no longer exists: always the same 404, written here rather than thrown, so
 * the global filter cannot add anything request-specific to it.
 */
@Controller('public/analytics-reports')
export class PublicAnalyticsReportsController {
  constructor(private readonly shares: AnalyticsReportSharesService) {}

  @Get(':token')
  async metadata(@Param('token') token: string, @Res() response: Response) {
    const resolved = await this.shares.resolve(token);
    if (!resolved) return this.notFound(response);

    // One page view = one access; the HTML/PDF fetches that follow don't count.
    await this.shares.touch(resolved.share.id);

    return response
      .status(200)
      .set(PUBLIC_REPORT_HEADERS)
      .json(this.shares.publicView(resolved));
  }

  @Get(':token/html')
  async html(@Param('token') token: string, @Res() response: Response) {
    const resolved = await this.shares.resolve(token);
    const body = resolved ? await this.shares.openHtml(resolved) : null;
    if (!body) return this.notFound(response);

    response.status(200).set({
      ...PUBLIC_REPORT_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': PUBLIC_REPORT_HTML_CSP,
    });
    this.pipe(body, response);
  }

  @Get(':token/pdf')
  async pdf(
    @Param('token') token: string,
    @Query('disposition') disposition: string | undefined,
    @Res() response: Response,
  ) {
    const resolved = await this.shares.resolve(token);
    const file = resolved ? await this.shares.openPdf(resolved) : null;
    if (!file) return this.notFound(response);

    const mode = disposition === 'attachment' ? 'attachment' : 'inline';
    response.status(200).set({
      ...PUBLIC_REPORT_HEADERS,
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${mode}; filename="${file.filename}"`,
    });
    this.pipe(file.body, response);
  }

  private notFound(response: Response) {
    return response
      .status(404)
      .set(PUBLIC_REPORT_HEADERS)
      .json(PUBLIC_REPORT_NOT_FOUND);
  }

  private pipe(body: Readable, response: Response) {
    body.on('error', () => response.destroy());
    body.pipe(response);
  }
}

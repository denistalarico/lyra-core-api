import 'reflect-metadata';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { PassThrough, Readable } from 'stream';
import {
  PUBLIC_REPORT_HTML_CSP,
  PUBLIC_REPORT_NOT_FOUND,
  PublicAnalyticsReportsController,
} from './public-analytics-reports.controller';

const TOKEN = 'A'.repeat(43);
const NO_STORE = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
};

function response() {
  const res = new PassThrough() as PassThrough & {
    status: jest.Mock;
    set: jest.Mock;
    json: jest.Mock;
  };
  res.status = jest.fn(() => res);
  res.set = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

function build() {
  const resolved = { share: { id: 'share-1' }, report: { id: 'report-1' } };
  const shares = {
    resolve: jest.fn().mockResolvedValue(resolved),
    touch: jest.fn().mockResolvedValue(undefined),
    publicView: jest.fn().mockReturnValue({ title: 'T', hasHtml: true }),
    openHtml: jest.fn(),
    openPdf: jest.fn(),
  };
  return {
    controller: new PublicAnalyticsReportsController(shares as never),
    shares,
    resolved,
  };
}

async function read(stream: PassThrough): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

describe('PublicAnalyticsReportsController — routes', () => {
  it('lives under public/analytics-reports with no guard', () => {
    expect(
      Reflect.getMetadata(PATH_METADATA, PublicAnalyticsReportsController),
    ).toBe('public/analytics-reports');
    expect(
      Reflect.getMetadata(GUARDS_METADATA, PublicAnalyticsReportsController),
    ).toBeUndefined();
    for (const name of ['metadata', 'html', 'pdf'] as const)
      expect(
        Reflect.getMetadata(
          GUARDS_METADATA,
          PublicAnalyticsReportsController.prototype[name],
        ),
      ).toBeUndefined();
  });
});

describe('PublicAnalyticsReportsController — answers', () => {
  it('metadata: 200 with no-store/noindex/no-referrer, and counts the view', async () => {
    const { controller, shares } = build();
    const res = response();

    await controller.metadata(TOKEN, res as never);

    expect(shares.resolve).toHaveBeenCalledWith(TOKEN);
    expect(shares.touch).toHaveBeenCalledWith('share-1');
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.set).toHaveBeenCalledWith(expect.objectContaining(NO_STORE));
    expect(res.json).toHaveBeenCalledWith({ title: 'T', hasHtml: true });
  });

  it('every refusal is the same 404 body with the same headers, and no access is counted', async () => {
    const { controller, shares } = build();
    shares.resolve.mockResolvedValue(null);
    const bodies: unknown[] = [];

    for (const call of [
      (res: never) => controller.metadata('nope', res),
      (res: never) => controller.html(TOKEN, res),
      (res: never) => controller.pdf(TOKEN, undefined, res),
    ]) {
      const res = response();
      await call(res as never);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.set).toHaveBeenCalledWith(expect.objectContaining(NO_STORE));
      bodies.push((res.json.mock.calls as unknown[][])[0][0]);
    }

    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    expect(bodies[0]).toEqual(PUBLIC_REPORT_NOT_FOUND);
    expect(shares.touch).not.toHaveBeenCalled();
  });

  it('a live link whose stored object is missing is the same 404', async () => {
    const { controller, shares } = build();
    shares.openHtml.mockResolvedValue(null);
    shares.openPdf.mockResolvedValue(null);

    for (const call of [
      (res: never) => controller.html(TOKEN, res),
      (res: never) => controller.pdf(TOKEN, undefined, res),
    ]) {
      const res = response();
      await call(res as never);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(PUBLIC_REPORT_NOT_FOUND);
    }
  });

  it('html: streams the stored HTML under a sandbox CSP that allows no script', async () => {
    const { controller, shares } = build();
    shares.openHtml.mockResolvedValue(
      Readable.from([Buffer.from('<html>relatório</html>')]),
    );
    const res = response();

    await controller.html(TOKEN, res as never);

    expect(res.set).toHaveBeenCalledWith({
      ...NO_STORE,
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': PUBLIC_REPORT_HTML_CSP,
    });
    expect(PUBLIC_REPORT_HTML_CSP).toMatch(/^sandbox;/);
    expect(PUBLIC_REPORT_HTML_CSP).not.toMatch(/allow-scripts|script-src/);
    expect(PUBLIC_REPORT_HTML_CSP).toContain("default-src 'none'");
    await expect(read(res)).resolves.toBe('<html>relatório</html>');
  });

  it('pdf: inline by default, attachment on request', async () => {
    const { controller, shares } = build();
    shares.openPdf.mockImplementation(() =>
      Promise.resolve({
        body: Readable.from([Buffer.from('%PDF')]),
        filename: 'resultados.pdf',
      }),
    );

    const inline = response();
    await controller.pdf(TOKEN, undefined, inline as never);
    expect(inline.set).toHaveBeenCalledWith(
      expect.objectContaining({
        ...NO_STORE,
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'inline; filename="resultados.pdf"',
      }),
    );
    await expect(read(inline)).resolves.toBe('%PDF');

    const download = response();
    await controller.pdf(TOKEN, 'attachment', download as never);
    expect(download.set).toHaveBeenCalledWith(
      expect.objectContaining({
        'Content-Disposition': 'attachment; filename="resultados.pdf"',
      }),
    );
  });
});

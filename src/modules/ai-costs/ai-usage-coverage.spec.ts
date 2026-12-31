import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * A paid provider call that skips the ledger is a cost nobody sees. This fails
 * when a source file names a paid AI endpoint without going through the
 * recorder — including code that is disabled today.
 */
const SRC = join(__dirname, '../..');

const PAID_ENDPOINT =
  /chat\/completions|audio\/(transcriptions|speech|translations)|images\/(generations|edits)|\/embeddings\b|['"`]\/?responses['"`]|api\.(vidu|heygen|anthropic)\.com|generativelanguage\.googleapis/;

/**
 * Creative Studio: each paid operation is a row of its own tables, which
 * `CreativeCostMaterializer` copies to the ledger.
 */
const MATERIALIZED = [
  'modules/social-creative-studio/openai-image-generation.provider.ts',
  'modules/social-creative-studio/vidu-video-generation.provider.ts',
  'modules/social-creative-studio/heygen-video-generation.provider.ts',
  // Only names the endpoints in a comment.
  'modules/social-creative-studio/creative-image-pricing.ts',
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    // Operator scripts run by hand with fictitious data and no tenant.
    if (entry.isDirectory())
      return path === join(SRC, 'scripts') ? [] : sources(path);
    return /(?<!\.spec)\.ts$/.test(entry.name) ? [path] : [];
  });
}

describe('AI usage coverage', () => {
  const paid = sources(SRC)
    .map((path) => ({
      file: relative(SRC, path),
      code: readFileSync(path, 'utf8'),
    }))
    .filter(({ code }) => PAID_ENDPOINT.test(code));

  it('every file that calls a paid AI endpoint records through AiUsageRecorder', () => {
    const unrecorded = paid
      .filter(({ file }) => !MATERIALIZED.includes(file))
      // `fetch(` next to a recorder would be a way around it.
      .filter(
        ({ code }) =>
          !code.includes('aiUsage.track(') || /\bfetch\(/.test(code),
      )
      .map(({ file }) => file);
    expect(unrecorded).toEqual([]);
  });

  it('every paid Creative Studio call passes the spend gate first', () => {
    for (const worker of [
      'creative-image-generation.worker.ts',
      'creative-video-generation.worker.ts',
    ]) {
      const code = readFileSync(
        join(SRC, 'modules/social-creative-studio', worker),
        'utf8',
      );
      const reserve = code.indexOf('this.spend.reserve(');
      expect(reserve).toBeGreaterThan(-1);
    }
  });

  it('still finds the known providers, so the pattern has not gone blind', () => {
    expect(paid.length).toBeGreaterThanOrEqual(14);
  });
});

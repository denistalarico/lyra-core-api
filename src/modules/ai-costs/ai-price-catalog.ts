import { fromScaled } from './ai-cost-money';

/**
 * Versioned reference prices of what the providers charge, in USD. This is the
 * platform's cost, not a Lyra price list.
 *
 * Changing a price = appending a version with a later `effectiveFrom`. Never
 * edit a published one: ledger rows carry its name. Image (per token) and
 * video (per second/credit) keep their own versioned tables next to their
 * adapters: `social-creative-studio/creative-image-pricing.ts` and
 * `creative-video-pricing.ts`.
 *
 * `openai.standard.2026-12-30`: official pricing pages as consulted on
 * 2026-12-21 and 2026-12-30 (AI-ECO-00 §5.1, E0 §2 and §4), Standard
 * processing. A rate the pages did not state is absent: usage that needs it is
 * left `unpriced`, never guessed. The >272k-token long-context tier is not
 * modeled (no current call gets near it).
 */
export type AiTokenRates = {
  /** USD per 1M tokens, as decimal strings. */
  input: string;
  cached: string;
  cacheWrite?: string;
  output: string;
  /** Audio input of transcription models, when billed apart from text. */
  audioInput?: string;
};

export type AiPriceEntry = {
  version: string;
  effectiveFrom: string;
  provider: 'openai';
  model: string;
  tokens?: AiTokenRates;
  /** USD per minute of audio. */
  perAudioMinute?: string;
};

const VERSION = 'openai.standard.2026-12-30';
const FROM = '2026-12-21T00:00:00.000Z';

const entry = (
  model: string,
  rates: Pick<AiPriceEntry, 'tokens' | 'perAudioMinute'>,
): AiPriceEntry => ({
  version: VERSION,
  effectiveFrom: FROM,
  provider: 'openai',
  model,
  ...rates,
});

const text = (
  model: string,
  input: string,
  cached: string,
  cacheWrite: string | undefined,
  output: string,
) => entry(model, { tokens: { input, cached, cacheWrite, output } });

export const AI_PRICE_CATALOG: readonly AiPriceEntry[] = [
  text('gpt-5.6-terra', '2', '0.2', '2.5', '12'),
  text('gpt-5.6-luna', '0.2', '0.02', undefined, '1.2'),
  text('gpt-6.1-terra', '1', '0.05', '1.25', '5'),
  text('gpt-6.1-sol', '2', '0.1', undefined, '10'),
  text('gpt-6.2-sol', '2', '0.1', '2.5', '10'),
  text('gpt-6.2-astra', '8', '0.4', '10', '40'),
  text('gpt-6-luna', '0.1', '0.01', '0.125', '0.5'),
  text('gpt-4.1-mini', '0.4', '0.1', undefined, '1.6'),
  entry('gpt-4o-mini-transcribe', {
    perAudioMinute: '0.003',
    tokens: { input: '1.25', cached: '1.25', output: '5', audioInput: '3' },
  }),
  entry('gpt-transcribe', { perAudioMinute: '0.0045' }),
];

/** `gpt-x-2026-01-31` is priced as `gpt-x` when the snapshot is not listed. */
const SNAPSHOT_SUFFIX = /-\d{4}-\d{2}-\d{2}$/;

export function findAiPrice(
  provider: string,
  model: string,
  at: Date = new Date(),
  catalog: readonly AiPriceEntry[] = AI_PRICE_CATALOG,
): AiPriceEntry | null {
  const inForce = (name: string) =>
    catalog
      .filter(
        (price) =>
          price.provider === provider &&
          price.model === name &&
          Date.parse(price.effectiveFrom) <= at.getTime(),
      )
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0] ??
    null;
  return inForce(model) ?? inForce(model.replace(SNAPSHOT_SUFFIX, ''));
}

export type AiPricing =
  | {
      status: 'known';
      amount: string;
      version: string;
      source: 'lyra_calculated' | 'estimated';
      unit: 'tokens' | 'audio_second';
      quantity: string;
      rates: Record<string, string>;
    }
  | { status: 'unknown'; reason: 'unpriced' | 'usage_missing' };

/**
 * Exact cost of one call from what it used. `audioMeasuredLocally` marks the
 * audio duration as Lyra's own measurement, which makes the amount an estimate.
 */
export function priceAiUsage(
  price: AiPriceEntry | null,
  metrics: Record<string, number>,
  options: { audioMeasuredLocally?: boolean } = {},
): AiPricing {
  const seconds = metrics.audio_seconds;
  const input = metrics.input_tokens;
  const output = metrics.output_tokens;
  const hasTokens = input !== undefined && output !== undefined;
  if (!price)
    return {
      status: 'unknown',
      reason: hasTokens || seconds !== undefined ? 'unpriced' : 'usage_missing',
    };

  if (price.perAudioMinute) {
    // Audio tokens reported by the provider beat a duration Lyra measured.
    const audioTokens = metrics.audio_input_tokens;
    const byTokens =
      price.tokens?.audioInput && hasTokens && audioTokens !== undefined;
    if (seconds !== undefined && !(options.audioMeasuredLocally && byTokens)) {
      // seconds (6 places) × USD/min (6 places) / 60 → USD with 12 places.
      const scaled =
        decimalUnits(seconds.toFixed(6)) * decimalUnits(price.perAudioMinute);
      return {
        status: 'known',
        amount: fromScaled(divideHalfUp(scaled, 60n * 1_000_000n)),
        version: price.version,
        source: options.audioMeasuredLocally ? 'estimated' : 'lyra_calculated',
        unit: 'audio_second',
        quantity: seconds.toFixed(6),
        rates: { perAudioMinute: price.perAudioMinute },
      };
    }
    if (!byTokens) return { status: 'unknown', reason: 'usage_missing' };
  }

  const rates = price.tokens;
  if (!rates) return { status: 'unknown', reason: 'unpriced' };
  if (!hasTokens) return { status: 'unknown', reason: 'usage_missing' };
  const cached = Math.min(input, metrics.cached_input_tokens ?? 0);
  const written = Math.min(input - cached, metrics.cache_write_tokens ?? 0);
  const audio = rates.audioInput
    ? Math.min(input - cached - written, metrics.audio_input_tokens ?? 0)
    : 0;
  if (written > 0 && !rates.cacheWrite)
    return { status: 'unknown', reason: 'unpriced' };
  const parts: [number, string][] = [
    [input - cached - written - audio, rates.input],
    [cached, rates.cached],
    [written, rates.cacheWrite ?? '0'],
    [audio, rates.audioInput ?? '0'],
    [output, rates.output],
  ];
  const total = parts.reduce(
    (sum, [tokens, rate]) =>
      sum + BigInt(Math.round(tokens)) * decimalUnits(rate),
    0n,
  );
  return {
    status: 'known',
    // tokens × (USD/1M with 6 places) → USD with 12 places; keep 6.
    amount: fromScaled(divideHalfUp(total, 1_000_000n)),
    version: price.version,
    source: 'lyra_calculated',
    unit: 'tokens',
    quantity: String(input + output),
    rates: Object.fromEntries(
      Object.entries(rates).filter((rate): rate is [string, string] =>
        Boolean(rate[1]),
      ),
    ),
  };
}

function decimalUnits(value: string): bigint {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(6, '0').slice(0, 6));
}

function divideHalfUp(value: bigint, divisor: bigint): bigint {
  return (value + divisor / 2n) / divisor;
}

/** Numeric view for the module budgets that predate the catalog. */
export function openAiTokenRates(model: string): {
  input: number;
  cached: number;
  output: number;
  cacheWrite?: number;
} | null {
  const rates = findAiPrice('openai', model)?.tokens;
  if (!rates) return null;
  return {
    input: Number(rates.input),
    cached: Number(rates.cached),
    output: Number(rates.output),
    ...(rates.cacheWrite ? { cacheWrite: Number(rates.cacheWrite) } : {}),
  };
}

export function openAiAudioRate(model: string): number | null {
  const rate = findAiPrice('openai', model)?.perAudioMinute;
  return rate ? Number(rate) : null;
}

import pdfParse from 'pdf-parse';
import type { AiCreditUnits } from '../ai-credits/ai-credit-rate-card';
import type { AiFeature } from './ai-features';
import {
  findAiPrice,
  priceAiUsage,
  type AiPriceEntry,
} from './ai-price-catalog';

/**
 * AI-ECO-E2 — the most one request can cost, computed before it leaves.
 *
 * These are technical ceilings (tokens, seconds), not money: the money comes
 * from the price catalog. When any part of a request cannot be bounded, the
 * answer is "unknown", and `enforce` refuses it.
 */

/** Sent with the request when it names no output ceiling of its own. */
const DEFAULT_MAX_OUTPUT_TOKENS = 16_000;
const MAX_OUTPUT_TOKENS: Partial<Record<AiFeature, number>> = {
  'agency.contract_assist': 32_000,
  'social.plan_grid': 32_000,
};

const TOKENS_PER_IMAGE = 20_000;
/** Extracted text plus the page image. */
const TOKENS_PER_PDF_PAGE = 8_000;
/** Above this the provider charges a long-context tier the catalog lacks. */
const MAX_PRICED_INPUT_TOKENS = 272_000;
/** 6 kbps, the floor of speech audio: more bytes per second = shorter audio. */
const MIN_AUDIO_BYTES_PER_SECOND = 750;
/** Token-billed transcription can land above the per-minute price. */
const AUDIO_MARGIN = 2;

export type AiRequestBound = {
  /** Null = no safe ceiling. */
  usd: string | null;
  /** The request with its output ceiling; what `enforce` must send. */
  init: RequestInit;
  /** The ceiling of each unit, for a credit rate. Absent = not bounded. */
  units?: AiCreditUnits;
};

export async function boundAiRequest(input: {
  feature: AiFeature;
  provider: string;
  model: string;
  init: RequestInit;
  audioSeconds?: number;
}): Promise<AiRequestBound> {
  const unbounded = { usd: null, init: input.init };
  const price = findAiPrice(input.provider, input.model);
  if (!price) return unbounded;
  try {
    const { body } = input.init;
    if (body instanceof FormData)
      return {
        ...boundAudio(price, body, input.audioSeconds),
        init: input.init,
      };
    if (typeof body !== 'string') return unbounded;
    const payload = JSON.parse(body) as Record<string, unknown>;
    const field = Array.isArray(payload.messages)
      ? 'max_completion_tokens'
      : payload.input !== undefined
        ? 'max_output_tokens'
        : null;
    if (!field) return unbounded;
    const own =
      payload.max_completion_tokens ??
      payload.max_tokens ??
      payload.max_output_tokens;
    const output =
      typeof own === 'number'
        ? own
        : (MAX_OUTPUT_TOKENS[input.feature] ?? DEFAULT_MAX_OUTPUT_TOKENS);
    const tokens = await inputTokenBound(payload);
    if (tokens === null || tokens > MAX_PRICED_INPUT_TOKENS) return unbounded;
    const priced = priceAiUsage(price, {
      input_tokens: tokens,
      output_tokens: output,
      // The dearest way the input can be billed.
      cache_write_tokens: price.tokens?.cacheWrite ? tokens : 0,
    });
    return {
      usd: priced.status === 'known' ? priced.amount : null,
      units: { input_tokens: tokens, output_tokens: output },
      init:
        typeof own === 'number'
          ? input.init
          : {
              ...input.init,
              body: JSON.stringify({ ...payload, [field]: output }),
            },
    };
  } catch {
    return unbounded;
  }
}

function boundAudio(
  price: AiPriceEntry,
  form: FormData,
  measuredSeconds: number | undefined,
): Pick<AiRequestBound, 'usd' | 'units'> {
  const file = form.get('file');
  if (!price.perAudioMinute || !(file instanceof Blob)) return { usd: null };
  const seconds =
    measuredSeconds ?? Math.ceil(file.size / MIN_AUDIO_BYTES_PER_SECOND);
  const priced = priceAiUsage(price, {
    audio_seconds: seconds * AUDIO_MARGIN,
  });
  return {
    usd: priced.status === 'known' ? priced.amount : null,
    units: { audio_seconds: seconds * AUDIO_MARGIN },
  };
}

/**
 * A token is at least one byte, so the text of the request bounds its tokens.
 * Images and PDFs are counted apart, not by the size of their base64.
 */
async function inputTokenBound(
  payload: Record<string, unknown>,
): Promise<number | null> {
  let extra = 0;
  let unbounded = false;
  const documents: string[] = [];
  const text = JSON.stringify(payload, (_key, value: unknown) => {
    const part = value as {
      type?: unknown;
      file?: { file_data?: unknown };
      file_data?: unknown;
    } | null;
    switch (part?.type) {
      case 'image_url':
      case 'input_image':
        extra += TOKENS_PER_IMAGE;
        return { type: part.type };
      case 'file':
      case 'input_file': {
        const data = part.file?.file_data ?? part.file_data;
        if (typeof data === 'string') documents.push(data);
        else unbounded = true;
        return { type: part.type };
      }
      case 'input_audio':
        unbounded = true;
        return { type: part.type };
      default:
        return value;
    }
  });
  if (unbounded) return null;
  for (const data of documents) {
    const match = /^data:application\/pdf;base64,(.*)$/s.exec(data);
    if (!match) return null;
    const { numpages } = await pdfParse(Buffer.from(match[1], 'base64'), {
      max: 1,
    });
    if (!numpages) return null;
    extra += numpages * TOKENS_PER_PDF_PAGE;
  }
  return Buffer.byteLength(text) + extra;
}

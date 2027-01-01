import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  AiCostLedgerService,
  type AiCostEntryInput,
} from './ai-cost-ledger.service';
import { creditUnits } from '../ai-credits/ai-credit-meter.service';
import { AI_FEATURES, economicClassOf, type AiFeature } from './ai-features';
import { findAiPrice, priceAiUsage } from './ai-price-catalog';
import { boundAiRequest } from './ai-spend-estimate';
import {
  AI_BOOKKEEPING_DEADLINE_MS,
  AiSpendDeniedError,
  AiSpendGate,
  within,
} from './ai-spend-gate.service';

/** Who and what one paid operation is about. Never content, never secrets. */
export type AiUsageContext = {
  feature: AiFeature;
  tenantId: string;
  workspaceId: string;
  /** The beneficiary client; null = the agency's own operation. */
  agencyClientId: string | null;
  companyContextId: string | null;
  /** The user-facing unit of work; every attempt of it shares this. */
  logicalId: string;
  /** The client could not be established: classified `undetermined`. */
  clientUnresolved?: boolean;
  /** Who triggered it; absent = a worker or an inbound message. */
  executorUserId?: string | null;
  contentItemId?: string | null;
  metadata?: Record<string, string | number | boolean | null>;
};

/** For providers that serve a single feature and set it themselves. */
export type AiUsageSubject = Omit<AiUsageContext, 'feature'>;

/**
 * `fetch`, recording every attempt that may have been charged. `timeoutMs` is
 * the provider's deadline, counted from the moment the request leaves.
 */
export type AiSend = (
  url: string,
  init: RequestInit & { timeoutMs?: number },
) => Promise<Response>;

/** For units only Lyra can tell (audio duration measured locally). */
export type AiMeasure = (measured: { audioSeconds: number }) => void;

type Attempt = {
  id: string;
  at: Date;
  url: string;
  status: number | null;
  answered: boolean;
  body: Record<string, unknown> | null;
  requestId: string | null;
  reservationId: string | null;
};

/** Network errors that prove the request never reached the provider. */
const NEVER_SENT = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * The single way a text or audio provider call reaches the AI cost ledger.
 *
 * One row per attempt that may be billed: a 2xx (priced from the reported
 * usage) and a timeout, network drop, 408 or 5xx (`unknown`, never zero).
 * Refusals the provider does not bill (other 4xx, 429) and requests that never
 * left are not rows.
 *
 * Recording never throws: a paid answer must not be lost, and the paid call
 * must never be repeated, because the ledger was unavailable. A row that could
 * not be written is logged whole, so it can be replayed by hand.
 *
 * It is also where the spend gate (AI-ECO-E2) holds every one of these calls:
 * each attempt is reserved before `fetch` and then captured, released or held.
 * Modules keep their own limits on top.
 */
@Injectable()
export class AiUsageRecorder {
  private readonly logger = new Logger(AiUsageRecorder.name);

  constructor(
    private readonly ledger: AiCostLedgerService,
    private readonly spend: AiSpendGate,
  ) {}

  /**
   * Runs one logical provider call. `run` must use `send` instead of `fetch`;
   * it may retry, and each retry is its own row. When `run` throws after a 2xx
   * (refusal, invalid answer) the attempt is `failed` but keeps its cost.
   */
  async track<T>(
    context: AiUsageContext,
    model: string,
    run: (send: AiSend, measure: AiMeasure) => Promise<T>,
  ): Promise<T> {
    const attempts: Attempt[] = [];
    let measuredAudioSeconds: number | undefined;
    // Once refused, the module's own retry loop must not ask again.
    let refused: AiSpendDeniedError | null = null;
    const send: AiSend = async (url, { timeoutMs, ...init }) => {
      if (refused) throw refused;
      const attempt: Attempt = {
        id: randomUUID(),
        at: new Date(),
        url,
        status: null,
        answered: false,
        body: null,
        requestId: null,
        reservationId: null,
      };
      const provider = providerOf(url);
      const bound = await boundAiRequest({
        feature: context.feature,
        provider,
        model,
        init,
        audioSeconds: measuredAudioSeconds,
      });
      try {
        attempt.reservationId = await this.spend.reserve({
          key: attempt.id,
          context,
          provider,
          model,
          estimateUsd: bound.usd,
          ledgerSource: { type: 'provider_attempt', id: attempt.id },
          units: bound.units,
        });
      } catch (error) {
        if (error instanceof AiSpendDeniedError) {
          error.attemptsSent = attempts.length;
          refused = error;
        }
        throw error;
      }
      let response: Response;
      try {
        // Observing changes nothing about the request itself; a debit by
        // output token needs the ceiling it was held for.
        const outgoing =
          this.spend.enforcing || this.spend.meters(context)
            ? bound.init
            : init;
        response = await fetch(
          url,
          timeoutMs
            ? { ...outgoing, signal: AbortSignal.timeout(timeoutMs) }
            : outgoing,
        );
      } catch (error) {
        if (neverSent(error))
          await this.spend.release(attempt.reservationId, 'never_sent');
        else attempts.push(attempt);
        throw error;
      }
      attempt.status = response.status;
      attempt.requestId = response.headers?.get?.('x-request-id') ?? null;
      if (response.ok) {
        attempt.answered = true;
        attempt.body = await peekJson(response);
        attempts.push(attempt);
      } else if (response.status >= 500 || response.status === 408)
        attempts.push(attempt);
      else
        await this.spend.release(
          attempt.reservationId,
          `http_${response.status}`,
        );
      return response;
    };

    let succeeded = false;
    try {
      const result = await run(send, (measured) => {
        measuredAudioSeconds = measured.audioSeconds;
      });
      succeeded = true;
      return result;
    } catch (error) {
      // The refusal, not what the module made of it.
      throw refused ?? error;
    } finally {
      const last = [...attempts].reverse().find((attempt) => attempt.answered);
      await this.bookkeep(
        context,
        attempts.map((attempt, index) => ({
          reservationId: attempt.reservationId,
          delivered: succeeded && attempt === last,
          entry: this.entry(context, model, attempt, {
            sequence: index + 1,
            succeeded: succeeded && attempt === last,
            measuredAudioSeconds:
              attempt === last ? measuredAudioSeconds : undefined,
          }),
        })),
      );
    }
  }

  /**
   * Ledger, then settlement. The answer waits for it only so long; what is
   * still pending then goes on by itself and, if lost, the reservation stays.
   */
  private async bookkeep(
    context: AiUsageContext,
    attempts: Array<{
      reservationId: string | null;
      delivered: boolean;
      entry: AiCostEntryInput;
    }>,
  ): Promise<void> {
    const work = (async () => {
      for (const { reservationId, delivered, entry } of attempts) {
        await this.persist(entry);
        // Settled even when the ledger could not be written.
        if (entry.cost.status === 'known')
          await this.spend.capture(reservationId, entry.cost.amount);
        else await this.spend.hold(reservationId, entry.cost.reason);
        // Credits follow the result: only the attempt that delivered it.
        if (delivered)
          await this.spend.deliver(
            reservationId,
            creditUnits(entry.usage.metrics),
            // The evidence of the debit, kept even if the ledger row was not.
            {
              costSource: { type: entry.sourceType, id: entry.sourceId },
              provider: entry.provider,
              model: entry.model,
              usage: entry.usage.metrics,
              cost: entry.cost,
              httpStatus: entry.metadata?.httpStatus,
              providerRequestId: entry.metadata?.providerRequestId,
            },
          );
        else await this.spend.undelivered(reservationId, 'not_delivered');
      }
    })();
    await within(AI_BOOKKEEPING_DEADLINE_MS, work).catch((error: unknown) =>
      this.logger.warn(
        `ai usage bookkeeping pending (${(error as Error)?.name ?? 'error'}) feature=${context.feature} attempts=${attempts.map(({ entry }) => entry.sourceId).join(',')}`,
      ),
    );
  }

  /** One attempt whose outcome no response told (image generation retries). */
  async recordUnknownAttempt(input: {
    context: AiUsageContext;
    provider: string;
    model: string | null;
    sourceType: string;
    sourceId: string;
    operationKind: string;
    occurredAt: Date;
  }): Promise<void> {
    await this.persist({
      ...this.identity(input.context, input.context.metadata),
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      operationKind: input.operationKind,
      provider: input.provider,
      model: input.model,
      outcome: 'failed',
      usage: { unit: null, quantity: null, metrics: null },
      unitPrice: null,
      pricingVersion: null,
      cost: { status: 'unknown', reason: 'outcome_unknown' },
      occurredAt: input.occurredAt,
    });
  }

  private entry(
    context: AiUsageContext,
    requestedModel: string,
    attempt: Attempt,
    result: {
      sequence: number;
      succeeded: boolean;
      measuredAudioSeconds?: number;
    },
  ): AiCostEntryInput {
    const provider = providerOf(attempt.url);
    const responseModel =
      typeof attempt.body?.model === 'string' ? attempt.body.model : null;
    const model = responseModel ?? requestedModel;
    const metrics = attempt.body ? usageMetrics(attempt.body) : {};
    let measuredLocally = false;
    if (
      metrics.audio_seconds === undefined &&
      result.measuredAudioSeconds !== undefined &&
      attempt.answered
    ) {
      metrics.audio_seconds = result.measuredAudioSeconds;
      measuredLocally = true;
    }
    const price =
      findAiPrice(provider, model, attempt.at) ??
      findAiPrice(provider, requestedModel, attempt.at);
    const priced = attempt.answered
      ? priceAiUsage(price, metrics, { audioMeasuredLocally: measuredLocally })
      : null;
    const known = priced?.status === 'known' ? priced : null;
    const hasMetrics = Object.keys(metrics).length > 0;
    const tokens =
      metrics.input_tokens !== undefined && metrics.output_tokens !== undefined
        ? metrics.input_tokens + metrics.output_tokens
        : null;

    return {
      ...this.identity(context, {
        ...context.metadata,
        attempt: result.sequence,
        httpStatus: attempt.status,
        ...(attempt.requestId ? { providerRequestId: attempt.requestId } : {}),
        ...(model !== requestedModel ? { requestedModel } : {}),
        ...(measuredLocally ? { audioMeasuredLocally: true } : {}),
        ...(known ? { rates: JSON.stringify(known.rates) } : {}),
      }),
      sourceType: 'provider_attempt',
      sourceId: attempt.id,
      operationKind: context.feature.split('.')[1],
      provider,
      model,
      outcome: result.succeeded ? 'succeeded' : 'failed',
      usage: {
        unit: known?.unit ?? (tokens !== null ? 'tokens' : null),
        quantity: known?.quantity ?? (tokens !== null ? String(tokens) : null),
        metrics: hasMetrics ? metrics : null,
      },
      unitPrice: null,
      pricingVersion: known?.version ?? null,
      cost: known
        ? {
            status: 'known',
            amount: known.amount,
            currency: 'USD',
            source: known.source,
          }
        : {
            status: 'unknown',
            reason:
              priced?.status === 'unknown' ? priced.reason : 'outcome_unknown',
          },
      occurredAt: attempt.at,
    };
  }

  private identity(
    context: AiUsageContext,
    metadata: Record<string, unknown> | undefined,
  ) {
    const feature = AI_FEATURES[context.feature];
    // The ledger only accepts a company inside a client.
    const companyContextId = context.agencyClientId
      ? context.companyContextId
      : null;
    return {
      tenantId: context.tenantId,
      workspaceId: context.workspaceId,
      agencyClientId: context.agencyClientId,
      companyContextId,
      sourceDomain: feature.sourceDomain,
      logicalType: feature.logicalType,
      logicalId: boundedId(context.logicalId),
      correlation: {
        contentItemId: context.contentItemId ?? null,
        projectId: null,
        taskId: null,
      },
      metadata: {
        ...metadata,
        product: feature.product,
        feature: context.feature,
        economicClass: economicClassOf(context.feature, context),
        executor: context.executorUserId ? 'user' : 'system',
        ...(context.executorUserId
          ? { executorUserId: context.executorUserId }
          : {}),
        ...(context.clientUnresolved ? { clientUnresolved: true } : {}),
        ...(context.companyContextId && !companyContextId
          ? { operationalCompanyContextId: context.companyContextId }
          : {}),
      },
    };
  }

  private async persist(entry: AiCostEntryInput): Promise<void> {
    try {
      await this.ledger.record([entry]);
    } catch (error) {
      this.logger.error(
        `ai usage not persisted (${(error as Error)?.name ?? 'error'}) entry=${JSON.stringify(entry)}`,
      );
    }
  }
}

/** The provider's own usage numbers, under one vocabulary. */
export function usageMetrics(
  body: Record<string, unknown>,
): Record<string, number> {
  const usage = record(body.usage);
  const inputDetails = record(
    usage.prompt_tokens_details ??
      usage.input_tokens_details ??
      usage.input_token_details,
  );
  const outputDetails = record(
    usage.completion_tokens_details ?? usage.output_tokens_details,
  );
  const metrics: Record<string, number> = {};
  const put = (key: string, value: unknown) => {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
      metrics[key] = value;
  };
  put('input_tokens', usage.prompt_tokens ?? usage.input_tokens);
  put('cached_input_tokens', inputDetails.cached_tokens);
  put('cache_write_tokens', inputDetails.cache_write_tokens);
  put('audio_input_tokens', inputDetails.audio_tokens);
  put('output_tokens', usage.completion_tokens ?? usage.output_tokens);
  put('reasoning_tokens', outputDetails.reasoning_tokens);
  put('audio_seconds', usage.seconds ?? body.duration);
  return metrics;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

async function peekJson(
  response: Response,
): Promise<Record<string, unknown> | null> {
  try {
    const copy =
      typeof response.clone === 'function' ? response.clone() : response;
    const body: unknown = await copy.json();
    return body && typeof body === 'object'
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Other hosts are priced by nobody: their cost stays `unpriced`. */
function providerOf(url: string): string {
  try {
    return new URL(url).hostname === 'api.openai.com'
      ? 'openai'
      : 'openai-compatible';
  } catch {
    return 'openai-compatible';
  }
}

function neverSent(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === 'string' && NEVER_SENT.has(cause.code);
}

function boundedId(id: string): string {
  return id.length <= 160
    ? id
    : `sha256:${createHash('sha256').update(id).digest('hex')}`;
}

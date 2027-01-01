import {
  AiSpendDeniedError,
  AiSpendGate,
} from '../ai-costs/ai-spend-gate.service';
import { creativeImageReserveUsd } from './creative-image-access';
import { hasImagePrice, priceImageGeneration } from './creative-image-pricing';
import { AiUsageRecorder } from '../ai-costs/ai-usage-recorder.service';
import {
  IMAGE_ATTEMPT_SOURCE,
  IMAGE_COST_SOURCE,
} from './creative-cost.materializer';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import type { Readable } from 'node:stream';
import { DataSource } from 'typeorm';
import {
  detectMediaAssetMimeType,
  type MediaAssetEntity,
  type MediaAssetScope,
  MediaAssetUploadService,
} from '../../common/media-assets';
import { SocialBrandKitContextPort } from '../brand-kit/services/social-brand-kit-context.port';
import { CREATIVE_IMAGE_MAX_BYTES } from './creative-asset.service';
import { creativeImageAttemptRefusal } from './creative-image-access';
import { CreativeGenerationConfigService } from './creative-generation-config';
import {
  type CreativeGenerationFailureCode,
  IMAGE_GENERATION_REFERENCE_MIME_TYPES,
  ImageGenerationProvider,
  ImageGenerationProviderError,
  type ImageGenerationProviderOutput,
  type ImageGenerationReference,
  MAX_IMAGE_GENERATION_REFERENCE_BYTES,
  type ImageGenerationProviderResult,
  type ImageGenerationUsage,
} from './creative-image-generation.provider';
import { CreativeImageGenerationException } from './creative-image-generation.service';
import { CREATIVE_GENERATION_MEDIA_SOURCE } from './creative-retention';
import {
  CreativeGenerationEntity,
  CreativeGenerationOutputEntity,
  CreativeGenerationReferenceEntity,
  type CreativeGenerationStatus,
} from './entities';

/**
 * How long a claimed generation may sit in `processing` before another worker
 * may take it over. The CS3.3 adapter's timeout (plus storage of four outputs)
 * must stay well below this, or a slow call gets stolen mid-flight.
 */
export const CREATIVE_GENERATION_LEASE = '10 minutes';

/** Retry delay: 30s, 60s, 120s … capped at 10 minutes. */
const RETRY_BASE_SECONDS = 30;
const RETRY_MAX_SECONDS = 600;

const GENERATED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);
const EXTENSION: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

/** `DataSource.query` answers `[rows, rowCount]` for UPDATE … RETURNING (S2.5 lesson). */
function returnedRows<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0])) return result[0] as T[];
  return result as T[];
}

/**
 * CS3.2 — executes queued generations outside the HTTP request.
 *
 * Same claim loop as `SocialCopyGenerationWorker`/`SocialAdSyncWorker`: a
 * single-row `FOR UPDATE SKIP LOCKED` claim that stamps `locked_by`, then
 * work, then a terminal write guarded by `status = 'processing' AND
 * locked_by = me` — a worker that outlived its lease cannot overwrite the
 * run another worker took over (its outputs are compensated instead).
 *
 * Exhausted leases are failed BEFORE claiming, and the claim only revives a
 * stale lease that still has attempts left: a job that kills its worker every
 * time ends `failed/timeout` after `max_attempts`, never loops.
 *
 * Separation from the API needs no code: this is a plain provider with an
 * `@Interval`; a process with `CREATIVE_GENERATION_WORKER_ENABLED=false` never
 * claims, and any number of processes with it on share the queue.
 */
@Injectable()
export class CreativeImageGenerationWorker {
  private readonly logger = new Logger(CreativeImageGenerationWorker.name);
  readonly workerId = `${hostname()}:${process.pid}:creative-generation`;
  private running = false;

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly provider: ImageGenerationProvider,
    private readonly mediaUpload: MediaAssetUploadService,
    private readonly config: CreativeGenerationConfigService,
    private readonly brandKit: SocialBrandKitContextPort,
    private readonly aiUsage: AiUsageRecorder,
    private readonly spend: AiSpendGate,
  ) {}

  @Interval(5_000)
  async tick(): Promise<void> {
    if (!this.config.workerEnabled || this.running) return;
    this.running = true;
    try {
      await this.processPending();
    } catch (error) {
      this.logger.error(
        `creative generation cycle failed: ${(error as Error)?.name ?? typeof error}`,
      );
    } finally {
      this.running = false;
    }
  }

  /** One cycle: settle dead leases, claim up to the worker's concurrency, run them in parallel. */
  async processPending(): Promise<number> {
    await this.failExhaustedLeases();
    const ids: string[] = [];
    for (let slot = 0; slot < this.config.workerConcurrency; slot += 1) {
      const id = await this.claimOne();
      if (!id) break;
      ids.push(id);
    }
    await Promise.all(ids.map((id) => this.processOne(id)));
    return ids.length;
  }

  /**
   * One row per statement, so the per-tenant cap counts the claims this
   * worker just made. Oldest `available_at` first.
   */
  private async claimOne(): Promise<string | null> {
    const rows = returnedRows<{ id: string }>(
      await this.dataSource.query(
        `UPDATE social_creative_generations
            SET status = 'processing',
                locked_at = now(),
                locked_by = $1,
                started_at = COALESCE(started_at, now()),
                attempts = attempts + 1,
                updated_at = now()
          WHERE id = (
            SELECT candidate.id
              FROM social_creative_generations candidate
             WHERE (
                     (candidate.status = 'queued' AND candidate.available_at <= now())
                  OR (candidate.status = 'processing'
                      AND candidate.locked_at < now() - interval '${CREATIVE_GENERATION_LEASE}'
                      AND candidate.attempts < candidate.max_attempts)
                   )
               AND (
                     SELECT count(*)
                       FROM social_creative_generations running
                      WHERE running.tenant_id = candidate.tenant_id
                        AND running.status = 'processing'
                        AND running.locked_at >= now() - interval '${CREATIVE_GENERATION_LEASE}'
                   ) < $2
             ORDER BY candidate.available_at, candidate.id
             FOR UPDATE SKIP LOCKED
             LIMIT 1
          )
          RETURNING id`,
        [this.workerId, this.config.tenantConcurrency],
      ),
    );
    return rows[0]?.id ?? null;
  }

  private async failExhaustedLeases(): Promise<void> {
    await this.dataSource.query(
      `UPDATE social_creative_generations
          SET status = 'failed',
              failed_at = now(),
              error_code = 'timeout',
              error_retryable = true,
              locked_at = NULL,
              locked_by = NULL,
              updated_at = now()
        WHERE status = 'processing'
          AND locked_at < now() - interval '${CREATIVE_GENERATION_LEASE}'
          AND attempts >= max_attempts`,
    );
  }

  private async processOne(id: string): Promise<void> {
    const generation = await this.dataSource
      .getRepository(CreativeGenerationEntity)
      .findOneBy({
        id,
        status: 'processing' as CreativeGenerationStatus,
        lockedBy: this.workerId,
      });
    if (!generation) return;

    const scope: MediaAssetScope = {
      tenantId: generation.tenantId,
      workspaceId: generation.workspaceId,
      agencyClientId: generation.agencyClientId,
      companyContextId: generation.companyContextId,
    };
    const stored: MediaAssetEntity[] = [];
    let usage: ImageGenerationUsage | null = null;
    let retryAfterSeconds: number | null = null;
    const started = Date.now();
    let referenceCount = 0;
    let spendKey: string | null = null;
    try {
      // AI-ECO-E0: revalidated at every attempt, before anything is spent.
      await this.assertAttemptAllowed(generation);
      // CS3.4.2: bytes of the references FROZEN at enqueue, verified against
      // their checksum. Read before the provider call: a failure here costs
      // nothing and is never replaced by another image.
      const references = await this.resolveReferences(scope, generation);
      referenceCount = references.length;
      if (references.length && !(await this.markDispatchStarted(generation)))
        return; // lease lost before the stamp: nothing is dispatched
      spendKey = await this.reserveSpend(generation);
      let result: ImageGenerationProviderResult;
      try {
        result = await this.provider.generate({
          // CS3.4.1: the composed text frozen at enqueue, never the raw
          // operator prompt or any live Brand Kit/Planner read.
          prompt: generation.effectivePrompt,
          outputCount: generation.outputCount,
          aspectRatio: generation.aspectRatio,
          quality: generation.quality,
          references,
        });
      } catch (error) {
        // A call that returned and then proved unusable was still paid for.
        if (error instanceof ImageGenerationProviderError) {
          usage = error.usage;
          retryAfterSeconds = error.retryAfterSeconds;
          await this.recordAmbiguousAttempt(generation, error, started);
        }
        await this.settleSpend(spendKey, generation, usage, error);
        throw this.sanitize(error);
      }
      usage = result.usage ?? null;
      await this.settleSpend(spendKey, generation, usage);
      const checked = this.checkOutputs(result.outputs, generation.outputCount);
      for (const [index, output] of checked.entries())
        stored.push(await this.store(scope, generation, index, output));

      if (!(await this.complete(generation, stored, usage))) {
        // Lease lost while working: the generation belongs to someone else now.
        await this.compensate(scope, stored);
        this.report(generation, usage, started, 'lease_lost', referenceCount);
        await this.spend.undelivered(spendKey, 'lease_lost');
        return;
      }
      this.report(generation, usage, started, 'completed', referenceCount);
      await this.spend.deliver(
        spendKey,
        { images: stored.length },
        this.creditEvidence(generation, usage),
      );
    } catch (error) {
      // CS3.3.1: a cleanup error must not skip the terminal write — a paid
      // generation left in `processing` is revived when its lease expires
      // and bought again. Leftover temporary media is CS3.6's to collect.
      await this.compensate(scope, stored).catch((cleanup: unknown) =>
        this.logger.warn(
          `generation=${generation.id} output cleanup failed: ${(cleanup as Error)?.name ?? typeof cleanup}`,
        ),
      );
      const failure = this.classify(error);
      const status = await this.fail(
        generation,
        failure,
        usage,
        retryAfterSeconds,
      );
      this.report(
        generation,
        usage,
        started,
        status,
        referenceCount,
        failure.code,
      );
      await this.spend.undelivered(spendKey, failure.code);
    }
  }

  /**
   * AI-ECO-E3.1 — credits of attempts a process did not settle, decided by the
   * generation itself: completed by that attempt = delivered; past it, failed
   * or queued again = not delivered; still running = untouched.
   */
  @Interval(60_000)
  async recoverCredits(): Promise<void> {
    if (!this.config.workerEnabled) return;
    try {
      const rows: Array<{
        id: string;
        delivered: boolean;
        images: number;
        generationId: string;
        attempt: number;
        model: string | null;
      }> = await this.dataSource.query(
        `SELECT r.spend_reservation_id AS id,
                g.status = 'completed' AND g.attempts = a.attempt AS delivered,
                (SELECT count(*)::int FROM social_creative_generation_outputs o
                  WHERE o.generation_id = g.id) AS images,
                g.id AS "generationId", a.attempt, g.model
           FROM ai_credit_reservations r
           JOIN ai_spend_reservations s ON s.id = r.spend_reservation_id
           CROSS JOIN LATERAL (
             SELECT split_part(s.reservation_key, ':', 3)::int AS attempt) a
           JOIN social_creative_generations g
             ON g.id::text = r.logical_id AND g.tenant_id = r.tenant_id
            AND g.workspace_id = r.workspace_id
            AND g.agency_client_id IS NOT DISTINCT FROM r.agency_client_id
          WHERE r.status = 'reserved' AND r.note IS NULL
            AND r.feature = 'social.image_generation'
            AND s.reservation_key LIKE 'image:%'
            AND (g.attempts > a.attempt OR g.status <> 'processing')
          LIMIT 100`,
      );
      for (const row of rows)
        if (row.delivered)
          await this.spend.deliver(
            row.id,
            row.images > 0 ? { images: row.images } : {},
            {
              recovered: true,
              generationId: row.generationId,
              attempt: row.attempt,
              model: row.model,
            },
          );
        else await this.spend.undelivered(row.id, 'not_delivered');
    } catch (error) {
      this.logger.warn(
        `creative credit recovery failed: ${(error as Error)?.name ?? typeof error}`,
      );
    }
  }

  private creditEvidence(
    generation: CreativeGenerationEntity,
    usage: ImageGenerationUsage | null,
  ) {
    return {
      generationId: generation.id,
      attempt: generation.attempts,
      provider: this.provider.id,
      model: usage?.model ?? this.config.imageModel,
      usage: usage?.metrics ?? null,
    };
  }

  /** AI-ECO-E2 — held before the call; null when nothing is paid (mock). */
  private async reserveSpend(
    generation: CreativeGenerationEntity,
  ): Promise<string | null> {
    if (this.provider.id === 'mock') return null;
    const model = this.config.imageModel;
    try {
      return await this.spend.reserve({
        key: `image:${generation.id}:${generation.attempts}`,
        context: {
          feature: 'social.image_generation',
          tenantId: generation.tenantId,
          workspaceId: generation.workspaceId,
          agencyClientId: generation.agencyClientId,
          companyContextId: generation.companyContextId,
          logicalId: generation.id,
          executorUserId: generation.requestedById,
        },
        provider: this.provider.id,
        model,
        estimateUsd: hasImagePrice(this.provider.id, model)
          ? creativeImageReserveUsd(generation.quality, generation.outputCount)
          : null,
        units: { images: generation.outputCount },
        // The ledger row totals the generation: after a single attempt it is
        // this attempt's cost, and settles it if the capture is lost.
        ...(generation.attempts === 1
          ? {
              ledgerSource: { type: IMAGE_COST_SOURCE, id: generation.id },
            }
          : {}),
      });
    } catch (error) {
      if (!(error instanceof AiSpendDeniedError)) throw error;
      this.logger.warn(
        `generation=${generation.id} refused reason=${error.reason}`,
      );
      throw new CreativeImageGenerationException('unavailable', false);
    }
  }

  /** Captured when usage prices it; released only when proven unbilled. */
  private async settleSpend(
    reservationId: string | null,
    generation: CreativeGenerationEntity,
    usage: ImageGenerationUsage | null,
    error?: unknown,
  ): Promise<void> {
    if (!reservationId) return;
    const priced = priceImageGeneration({
      provider: this.provider.id,
      model: usage?.model ?? this.config.imageModel,
      metrics: usage?.metrics ?? null,
      occurredAt: new Date(),
    });
    if (priced.status === 'known') {
      // Per attempt: the ledger row only totals the whole generation.
      await this.spend.receipt(
        reservationId,
        priced.amount,
        this.creditEvidence(generation, usage),
      );
      return this.spend.capture(reservationId, priced.amount);
    }
    const unbilled =
      !usage &&
      error instanceof ImageGenerationProviderError &&
      (error.code === 'rate_limited' ||
        error.code === 'rejected' ||
        (error.code === 'unavailable' && !error.retryable));
    return unbilled
      ? this.spend.release(reservationId, error.code)
      : this.spend.hold(reservationId, priced.reason);
  }

  /**
   * A timeout, network drop or 5xx may have been billed and returns no usage.
   * Recorded as `unknown` here, because the generation row only keeps the
   * usage of the attempts that answered.
   */
  private async recordAmbiguousAttempt(
    generation: CreativeGenerationEntity,
    error: ImageGenerationProviderError,
    started: number,
  ): Promise<void> {
    if (
      this.provider.id === 'mock' ||
      error.usage ||
      !error.retryable ||
      (error.code !== 'timeout' && error.code !== 'unavailable')
    )
      return;
    await this.aiUsage.recordUnknownAttempt({
      context: {
        feature: 'social.image_generation',
        tenantId: generation.tenantId,
        workspaceId: generation.workspaceId,
        agencyClientId: generation.agencyClientId,
        companyContextId: generation.companyContextId,
        logicalId: generation.id,
        executorUserId: generation.requestedById,
        metadata: { attempt: generation.attempts, errorCode: error.code },
      },
      provider: this.provider.id,
      model: this.config.imageModel,
      sourceType: IMAGE_ATTEMPT_SOURCE,
      sourceId: `${generation.id}:${generation.attempts}`,
      operationKind: 'image_generation',
      occurredAt: new Date(started),
    });
  }

  /**
   * AI-ECO-E0 — the requester may have left the internal list, or the limits
   * may be used up, since the enqueue. `unavailable` because the table's
   * error codes are closed by a CHECK constraint; the reason goes to the log.
   */
  private async assertAttemptAllowed(generation: CreativeGenerationEntity) {
    const refusal = await this.dataSource.transaction((manager) =>
      creativeImageAttemptRefusal(manager, generation),
    );
    if (!refusal) return;
    this.logger.warn(`generation=${generation.id} refused reason=${refusal}`);
    throw new CreativeImageGenerationException('unavailable', false);
  }

  /**
   * CS3.4.2 — the generation's persisted references, in `position` order,
   * read through their owners (Brand Kit port / shared media boundary) in
   * the generation's own four-part scope. Never the current Planner or Brand
   * Kit selection: what was accepted is what is sent, or nothing is.
   *
   * Unreadable (gone, out of scope, tombstoned, temporary) or not the bytes
   * that were frozen (checksum, sniffed type, size) → `reference_unavailable`,
   * final: retrying cannot bring a deleted image back, and substituting one
   * would be a different request. A storage outage is retryable — nothing
   * was sent or paid yet.
   */
  private async resolveReferences(
    scope: MediaAssetScope,
    generation: CreativeGenerationEntity,
  ): Promise<ImageGenerationReference[]> {
    const rows = await this.dataSource
      .getRepository(CreativeGenerationReferenceEntity)
      .find({
        where: { generationId: generation.id },
        order: { position: 'ASC' },
      });
    const references: ImageGenerationReference[] = [];
    for (const row of rows) {
      let body: Buffer | null;
      try {
        body = await this.readReference(scope, row);
      } catch (error) {
        this.logger.warn(
          `generation=${generation.id} reference=${row.position} read failed: ${(error as Error)?.name ?? typeof error}`,
        );
        throw new CreativeImageGenerationException('unavailable', true);
      }
      const sniffed = body ? detectMediaAssetMimeType(body) : null;
      if (
        !body ||
        body.length === 0 ||
        body.length > MAX_IMAGE_GENERATION_REFERENCE_BYTES ||
        createHash('sha256').update(body).digest('hex') !== row.checksum ||
        sniffed !== row.mimeType ||
        !(IMAGE_GENERATION_REFERENCE_MIME_TYPES as readonly string[]).includes(
          sniffed,
        )
      ) {
        this.logger.warn(
          `generation=${generation.id} reference=${row.position} source=${row.source} unavailable`,
        );
        throw new CreativeImageGenerationException(
          'reference_unavailable',
          false,
        );
      }
      references.push({ role: row.role, mimeType: row.mimeType, body });
    }
    return references;
  }

  /** `null` = not readable in this scope (absence and denial look alike). */
  private async readReference(
    scope: MediaAssetScope,
    row: CreativeGenerationReferenceEntity,
  ): Promise<Buffer | null> {
    if (row.brandKitAssetId) {
      const asset = await this.brandKit.readAssetContent(
        scope,
        row.brandKitAssetId,
      );
      return asset?.body ?? null;
    }
    try {
      // Durable, in-scope, not tombstoned — the shared read rule.
      const { file } = await this.mediaUpload.getContent(
        scope,
        row.mediaAssetId as string,
      );
      return await readAll(file.body);
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      if (row.source !== 'base') return null;
    }
    // CS3.6.2: only a variation's base may be a temporary output — the
    // owner's own read path, same scope; the checksum still decides.
    try {
      const { file } = await this.mediaUpload.getTemporaryContent(
        scope,
        row.mediaAssetId as string,
        CREATIVE_GENERATION_MEDIA_SOURCE,
      );
      return await readAll(file.body);
    } catch (error) {
      if (error instanceof NotFoundException) return null;
      throw error;
    }
  }

  /**
   * Stamps `dispatch_started_at`: the first time a worker holding the lease,
   * with every reference verified, STARTS a provider attempt. Written before
   * the call, so it records an attempt begun — never that the provider
   * received, billed or answered (the process may die before `fetch`).
   * Guarded by the lease: a worker that lost the generation stamps nothing and
   * dispatches nothing. Write-once: retries keep the first value.
   */
  private async markDispatchStarted(
    generation: CreativeGenerationEntity,
  ): Promise<boolean> {
    const rows = returnedRows<{ id: string }>(
      await this.dataSource.query(
        `UPDATE social_creative_generation_references reference
            SET dispatch_started_at = COALESCE(reference.dispatch_started_at, now())
           FROM social_creative_generations generation
          WHERE reference.generation_id = $1
            AND generation.id = reference.generation_id
            AND generation.status = 'processing'
            AND generation.locked_by = $2
          RETURNING reference.id`,
        [generation.id, this.workerId],
      ),
    );
    return rows.length > 0;
  }

  /** One line per attempt: ids, provider, model, outcome, duration. Never the prompt. */
  private report(
    generation: CreativeGenerationEntity,
    usage: ImageGenerationUsage | null,
    started: number,
    outcome: string,
    references: number,
    code?: string,
  ) {
    this.logger.log(
      `generation=${generation.id} attempt=${generation.attempts}/${generation.maxAttempts} provider=${this.provider.id} model=${usage?.model?.slice(0, 120) ?? '-'} references=${references} outcome=${outcome}${code ? ` code=${code}` : ''} durationMs=${Date.now() - started}`,
    );
  }

  private async store(
    scope: MediaAssetScope,
    generation: CreativeGenerationEntity,
    index: number,
    output: { body: Buffer; mimeType: string },
  ) {
    try {
      return await this.mediaUpload.upload(scope, generation.requestedById, {
        file: {
          buffer: output.body,
          originalname: `imagem-gerada-${index + 1}.${EXTENSION[output.mimeType]}`,
          mimetype: output.mimeType,
          size: output.body.length,
        },
        source: CREATIVE_GENERATION_MEDIA_SOURCE,
        // Company Context lands in the row's own column (CS3.1.1); metadata
        // only groups the batch for cleanup tooling.
        metadata: { generationId: generation.id, outputIndex: index },
      });
    } catch (error) {
      // The shared upload refuses bytes whose metadata it cannot read; for a
      // generated output that is the provider's fault, not the caller's —
      // and the call is already paid, so it is final. Any other storage
      // error falls through to `classify` → `failed`, also final.
      if (error instanceof BadRequestException) throw this.unusablePaidOutput();
      throw error;
    }
  }

  /**
   * Terminal success: the guarded status write and the output rows commit
   * together, so a generation is never `completed` without its outputs.
   */
  private complete(
    generation: CreativeGenerationEntity,
    stored: MediaAssetEntity[],
    usage: ImageGenerationUsage | null,
  ): Promise<boolean> {
    const accounted = this.usageColumns(generation, usage);
    return this.dataSource.transaction(async (manager) => {
      const updated = returnedRows<{ id: string }>(
        await manager.query(
          `UPDATE social_creative_generations
              SET status = 'completed',
                  completed_at = now(),
                  locked_at = NULL,
                  locked_by = NULL,
                  error_code = NULL,
                  error_retryable = NULL,
                  ${USAGE_SET}
            WHERE id = $1 AND status = 'processing' AND locked_by = $2
            RETURNING id`,
          [generation.id, this.workerId, ...accounted],
        ),
      );
      if (updated.length === 0) return false;
      await manager.getRepository(CreativeGenerationOutputEntity).insert(
        stored.map((asset, outputIndex) => ({
          generationId: generation.id,
          outputIndex,
          mediaAssetId: asset.id,
        })),
      );
      return true;
    });
  }

  /**
   * A retryable failure with attempts left goes back to `queued` with backoff;
   * anything else is `failed`. Both keep the attempt's usage: a provider call
   * that returned was paid for even if what it returned was unusable.
   *
   * A provider's `Retry-After` (CS3.3) is a floor on this backoff, never a
   * second policy: the delay is the larger of the two, still capped.
   */
  private async fail(
    generation: CreativeGenerationEntity,
    failure: CreativeImageGenerationException,
    usage: ImageGenerationUsage | null,
    retryAfterSeconds: number | null = null,
  ): Promise<'queued' | 'failed'> {
    const retry =
      failure.retryable && generation.attempts < generation.maxAttempts;
    const delay = Math.min(
      RETRY_MAX_SECONDS,
      Math.max(
        RETRY_BASE_SECONDS * 2 ** Math.max(0, generation.attempts - 1),
        retryAfterSeconds !== null && Number.isFinite(retryAfterSeconds)
          ? Math.ceil(retryAfterSeconds)
          : 0,
      ),
    );
    await this.dataSource.query(
      `UPDATE social_creative_generations
          SET status = $8::varchar,
              available_at = CASE WHEN $8::varchar = 'queued' THEN now() + make_interval(secs => $9::int) ELSE available_at END,
              failed_at = CASE WHEN $8::varchar = 'failed' THEN now() ELSE NULL END,
              error_code = $10,
              error_retryable = $11,
              locked_at = NULL,
              locked_by = NULL,
              ${USAGE_SET}
        WHERE id = $1 AND status = 'processing' AND locked_by = $2`,
      [
        generation.id,
        this.workerId,
        ...this.usageColumns(generation, usage),
        retry ? 'queued' : 'failed',
        delay,
        failure.code,
        failure.retryable,
      ],
    );
    return retry ? 'queued' : 'failed';
  }

  /**
   * Parameters `$3..$7` of `USAGE_SET`. Only the lease holder writes usage, so
   * merging metrics against the row read at claim time cannot lose an update.
   * Cost is summed in SQL (`numeric`, never a JS float); a provider answering
   * in a second currency is not summed into the first.
   */
  private usageColumns(
    generation: CreativeGenerationEntity,
    usage: ImageGenerationUsage | null,
  ): [string, string | null, string | null, string | null, string | null] {
    const metrics = { ...(generation.usageMetrics ?? {}) };
    for (const [key, value] of Object.entries(usage?.metrics ?? {}))
      if (
        /^[a-z0-9_.]{1,64}$/i.test(key) &&
        Number.isFinite(value) &&
        value >= 0 &&
        (key in metrics || Object.keys(metrics).length < 32)
      )
        metrics[key] = (metrics[key] ?? 0) + value;

    let amount: string | null = null;
    let currency: string | null = null;
    const cost = usage?.cost;
    if (
      cost &&
      /^\d{1,12}(\.\d{1,6})?$/.test(cost.amount) &&
      /^[A-Z]{3}$/.test(cost.currency)
    ) {
      if (generation.costCurrency && generation.costCurrency !== cost.currency)
        this.logger.warn(
          `generation=${generation.id} cost currency changed; not summed`,
        );
      else [amount, currency] = [cost.amount, cost.currency];
    } else if (cost) {
      this.logger.warn(`generation=${generation.id} malformed cost ignored`);
    }

    return [
      this.provider.id,
      usage?.model?.slice(0, 120) ?? null,
      Object.keys(metrics).length ? JSON.stringify(metrics) : null,
      amount,
      currency,
    ];
  }

  /**
   * Validates the whole batch before anything is stored. A provider that
   * returns more than was asked has broken the contract (and possibly the
   * bill); fewer is accepted, since providers may filter outputs.
   */
  private checkOutputs(
    outputs: readonly ImageGenerationProviderOutput[],
    requested: number,
  ) {
    if (
      !Array.isArray(outputs) ||
      outputs.length === 0 ||
      outputs.length > requested
    )
      throw this.unusablePaidOutput();
    // `Array.isArray` widened `outputs` to `any[]`; re-assert the port type.
    return outputs.map((output: ImageGenerationProviderOutput | undefined) => {
      const body: unknown = output?.body;
      if (!Buffer.isBuffer(body) || body.length === 0)
        throw this.unusablePaidOutput();
      const mimeType = detectMediaAssetMimeType(body);
      if (
        !mimeType ||
        !GENERATED_IMAGE_MIME_TYPES.has(mimeType) ||
        body.length > CREATIVE_IMAGE_MAX_BYTES
      )
        throw this.unusablePaidOutput();
      return { body, mimeType };
    });
  }

  private async compensate(scope: MediaAssetScope, stored: MediaAssetEntity[]) {
    for (const asset of stored.splice(0))
      await this.mediaUpload.removeAfterFailedConsumerOperation(
        scope,
        asset.id,
      );
  }

  private sanitize(error: unknown): CreativeImageGenerationException {
    if (error instanceof ImageGenerationProviderError)
      return this.failure(error.code, error.retryable);
    // Unknown errors may carry vendor text, request ids or credentials: only
    // their class name is logged, and the generation records the generic code.
    this.logger.warn(
      `provider=${this.provider.id} unexpected ${(error as Error)?.name ?? typeof error}`,
    );
    return new CreativeImageGenerationException('failed', false);
  }

  /** Anything not already classified (storage, database) is a non-retryable `failed`. */
  private classify(error: unknown): CreativeImageGenerationException {
    if (error instanceof CreativeImageGenerationException) return error;
    this.logger.warn(
      `generation step failed: ${(error as Error)?.name ?? typeof error}`,
    );
    return new CreativeImageGenerationException('failed', false);
  }

  /**
   * CS3.3.1 — outputs the provider already RETURNED (and may have billed)
   * that fail validation or upload. Never retryable: the same request would
   * most likely produce the same unusable bytes, and each retry is another
   * paid call. Failing lets the user decide to ask again explicitly.
   */
  private unusablePaidOutput() {
    return this.failure('invalid_output', false);
  }

  private failure(code: CreativeGenerationFailureCode, retryable: boolean) {
    this.logger.warn(`provider=${this.provider.id} code=${code}`);
    return new CreativeImageGenerationException(code, retryable);
  }
}

/**
 * Shared SET fragment for usage: `$3` provider, `$4` model, `$5` merged
 * metrics (jsonb text), `$6`/`$7` cost amount and currency of THIS attempt.
 */
const USAGE_SET = `
  provider = $3,
  model = COALESCE($4, model),
  usage_metrics = COALESCE($5::jsonb, usage_metrics),
  cost_amount = CASE WHEN $6::numeric IS NULL THEN cost_amount
                     ELSE COALESCE(cost_amount, 0) + $6::numeric END,
  cost_currency = COALESCE(cost_currency, $7::char(3)),
  updated_at = now()`;

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks);
}

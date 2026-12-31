import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { bounded } from './creative-generation-config';
import type { CreativeImageQuality } from './creative-image-generation.provider';
import { priceImageGeneration } from './creative-image-pricing';

/**
 * AI-ECO-E0 — until credits exist, paid image generation is internal to
 * Talarico Labs and capped.
 *
 * Who: ONE tenant and an explicit list of its user ids. The tenant alone is
 * not enough (its client companies operate inside it) and the Client Area is
 * refused whoever asks. Both variables are required: unset means nobody.
 *
 * How much: images per UTC day and month and US$ per UTC month, the first one
 * reached wins. The generation rows are the reservation book — no table of its
 * own — and every read-then-write happens under a per-tenant advisory lock, at
 * enqueue and again in the worker before each provider call.
 */
export const CREATIVE_IMAGE_INTERNAL_TENANT_ID_ENV =
  'CREATIVE_IMAGE_INTERNAL_TENANT_ID';
export const CREATIVE_IMAGE_INTERNAL_USER_IDS_ENV =
  'CREATIVE_IMAGE_INTERNAL_USER_IDS';
export const CREATIVE_IMAGE_DAILY_LIMIT_ENV = 'CREATIVE_IMAGE_DAILY_LIMIT';
export const CREATIVE_IMAGE_MONTHLY_LIMIT_ENV = 'CREATIVE_IMAGE_MONTHLY_LIMIT';
export const CREATIVE_IMAGE_MONTHLY_BUDGET_USD_ENV =
  'CREATIVE_IMAGE_MONTHLY_BUDGET_USD';

/**
 * US$ millionths held per image and attempt while the real cost is unknown.
 * Deliberately above OpenAI's published output price per image for the two
 * Lyra tiers (medium, high), leaving room for reference images.
 */
const RESERVE_MICRO_USD: Record<CreativeImageQuality, number> = {
  standard: 60_000,
  high: 120_000,
};

export const creativeImageInternalOnly = () =>
  new ForbiddenException({
    code: 'image_generation_internal_only',
    message:
      'A geração de imagens está disponível apenas para a equipe interna.',
  });

export function isCreativeImageInternalUser(
  tenantId: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  const tenant =
    process.env[CREATIVE_IMAGE_INTERNAL_TENANT_ID_ENV]?.trim().toLowerCase();
  if (!tenant || !tenantId || !userId) return false;
  if (tenantId.toLowerCase() !== tenant) return false;
  return (process.env[CREATIVE_IMAGE_INTERNAL_USER_IDS_ENV] ?? '')
    .split(',')
    .map((id) => id.trim().toLowerCase())
    .includes(userId.toLowerCase());
}

/**
 * The paid routes. The service and the worker check the user list again; only
 * here is it known that the request came through the Client Area, where the
 * same account id can show up.
 */
@Injectable()
export class CreativeImageInternalGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{
      user?: { tenantId?: string; sub?: string };
      clientAreaContext?: unknown;
      clientAreaSelfContext?: unknown;
    }>();
    if (
      request.clientAreaContext ||
      request.clientAreaSelfContext ||
      !isCreativeImageInternalUser(request.user?.tenantId, request.user?.sub)
    )
      throw creativeImageInternalOnly();
    return true;
  }
}

/** `0` blocks everything; it never means unlimited. */
export function creativeImageLimits() {
  return {
    dailyImages: bounded(CREATIVE_IMAGE_DAILY_LIMIT_ENV, 20, 0, 1000),
    monthlyImages: bounded(CREATIVE_IMAGE_MONTHLY_LIMIT_ENV, 100, 0, 10000),
    monthlyMicroUsd:
      bounded(CREATIVE_IMAGE_MONTHLY_BUDGET_USD_ENV, 5, 0, 1000) * 1_000_000,
  };
}

export type CreativeImageUsageRow = {
  id: string;
  status: string;
  attempts: number;
  outputCount: number;
  quality: CreativeImageQuality;
  provider: string | null;
  model: string | null;
  usageMetrics: Record<string, number> | null;
  createdAt: Date;
};

/**
 * What the tenant's generations hold against the limits. Every claimed attempt
 * counts: it may have been billed even when it failed. A generation still
 * waiting for its first attempt counts as one.
 */
export function creativeImageConsumption(
  rows: readonly CreativeImageUsageRow[],
  now: Date,
  currentId?: string,
) {
  const dayStart = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  let dailyImages = 0;
  let monthlyImages = 0;
  let monthlyMicroUsd = 0;
  for (const row of rows) {
    const attempts = Math.max(1, Number(row.attempts));
    const images = Number(row.outputCount) * attempts;
    const reserve = images * reserveMicroUsd(row.quality);
    const priced = pricedMicroUsd(row);
    // Only a first-try success has a complete price; anything else may hide
    // an attempt that returned no usage.
    monthlyMicroUsd +=
      row.status === 'completed' && attempts === 1 && priced !== null
        ? priced
        : Math.max(priced ?? 0, reserve);
    monthlyImages += images;
    if (row.createdAt.getTime() >= dayStart || row.id === currentId)
      dailyImages += images;
  }
  return { dailyImages, monthlyImages, monthlyMicroUsd };
}

/** The same ceiling per image, as the spend gate's bound of one attempt. */
export function creativeImageReserveUsd(
  quality: CreativeImageQuality,
  outputCount: number,
): string {
  return ((reserveMicroUsd(quality) * outputCount) / 1_000_000).toFixed(6);
}

function reserveMicroUsd(quality: CreativeImageQuality): number {
  return RESERVE_MICRO_USD[quality] ?? RESERVE_MICRO_USD.high;
}

function pricedMicroUsd(row: CreativeImageUsageRow): number | null {
  if (!row.provider) return null;
  const priced = priceImageGeneration({
    provider: row.provider,
    model: row.model,
    metrics: row.usageMetrics,
    occurredAt: row.createdAt,
  });
  return priced.status === 'known'
    ? Math.ceil(Number(priced.amount) * 1_000_000)
    : null;
}

type Queryable = {
  query: (sql: string, parameters?: unknown[]) => Promise<unknown>;
};

/** The lock lasts until the caller's transaction ends. */
async function lockedUsage(
  manager: Queryable,
  tenantId: string,
  now: Date,
  currentId?: string,
) {
  await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
    `creative-image:${tenantId}`,
  ]);
  const rows = await manager.query(
    `SELECT id, status, attempts, output_count AS "outputCount", quality,
            provider, model, usage_metrics AS "usageMetrics",
            created_at AS "createdAt"
       FROM social_creative_generations
      WHERE tenant_id = $1 AND generation_type = 'image'
        AND (created_at >= (date_trunc('month', $2::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
             OR id = $3::uuid)`,
    [tenantId, now.toISOString(), currentId ?? null],
  );
  return creativeImageConsumption(
    rows as CreativeImageUsageRow[],
    now,
    currentId,
  );
}

/** Enqueue side: throws 429 when the new images would not fit. */
export async function assertCreativeImageBudget(
  manager: Queryable,
  input: {
    tenantId: string;
    outputCount: number;
    quality: CreativeImageQuality;
  },
): Promise<void> {
  const used = await lockedUsage(manager, input.tenantId, new Date());
  const limits = creativeImageLimits();
  const images = input.outputCount;
  const reached =
    used.dailyImages + images > limits.dailyImages
      ? 'Limite diário de imagens atingido.'
      : used.monthlyImages + images > limits.monthlyImages
        ? 'Limite mensal de imagens atingido.'
        : used.monthlyMicroUsd + images * reserveMicroUsd(input.quality) >
            limits.monthlyMicroUsd
          ? 'Orçamento mensal de imagens atingido.'
          : null;
  if (reached)
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        message: reached,
        code: 'image_generation_limit_reached',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
}

/**
 * Worker side, after the claim has counted the attempt: may THIS call be made?
 * Two claims checking together can both be refused, never both overspend.
 */
export async function creativeImageAttemptRefusal(
  manager: Queryable,
  generation: {
    id: string;
    tenantId: string;
    requestedById: string | null;
  },
): Promise<'not_internal' | 'limit' | null> {
  if (
    !isCreativeImageInternalUser(generation.tenantId, generation.requestedById)
  )
    return 'not_internal';
  const used = await lockedUsage(
    manager,
    generation.tenantId,
    new Date(),
    generation.id,
  );
  const limits = creativeImageLimits();
  return used.dailyImages > limits.dailyImages ||
    used.monthlyImages > limits.monthlyImages ||
    used.monthlyMicroUsd > limits.monthlyMicroUsd
    ? 'limit'
    : null;
}

import { HttpException, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import {
  AiCreditMeter,
  type AiCreditEvidence,
  type AiCreditHold,
} from '../ai-credits/ai-credit-meter.service';
import type { AiCreditUnits } from '../ai-credits/ai-credit-rate-card';
import { toScaled } from './ai-cost-money';
import {
  AI_FEATURES,
  economicClassOf,
  type AiFeature,
  type AiProduct,
} from './ai-features';
import { AiSpendAccessPolicy } from './ai-spend-access.policy';

export type AiSpendMode = 'observe' | 'enforce';

/** Why a paid call is (or, observing, would be) refused. Stable codes. */
export const AI_SPEND_DENIAL_MESSAGES = {
  kill_switch: 'As funções de IA estão temporariamente desligadas.',
  feature_disabled: 'Esta função de IA está temporariamente desligada.',
  client_social_ai_unavailable:
    'A inteligência artificial do Social ainda não está disponível para clientes.',
  account_suspended: 'A conta não está ativa para usar IA.',
  product_not_entitled: 'O produto não está ativo para usar IA.',
  context_missing: 'Não foi possível identificar a conta desta operação de IA.',
  budget_not_configured: 'O orçamento de IA não está configurado.',
  tenant_budget_exhausted: 'O orçamento mensal de IA da conta foi atingido.',
  platform_budget_exhausted:
    'O orçamento mensal de IA das operações internas foi atingido.',
  global_budget_exhausted:
    'O orçamento mensal de IA da plataforma foi atingido.',
  cost_not_estimable:
    'Não foi possível limitar o custo desta operação de IA com segurança.',
  duplicate_attempt: 'Esta operação de IA já foi enviada ao provedor.',
  control_unavailable:
    'O controle de consumo de IA está indisponível. Tente novamente.',
  insufficient_credits: 'Não há créditos de IA suficientes para esta operação.',
  credits_not_estimable:
    'Não foi possível calcular o consumo de créditos desta operação.',
} as const;

export type AiSpendDenialReason = keyof typeof AI_SPEND_DENIAL_MESSAGES;

/**
 * A paid call refused before it left. It is an `HttpException`, so a request
 * that does not handle it answers 429 with `{ code, message }`; `message` is
 * the bare code, so workers that persist `error.message` keep the reason.
 */
export class AiSpendDeniedError extends HttpException {
  /** Attempts of the same operation that had already left for the provider. */
  attemptsSent = 0;
  readonly userMessage: string;

  constructor(readonly reason: AiSpendDenialReason) {
    const code = `ai_spend_${reason}`;
    const userMessage = AI_SPEND_DENIAL_MESSAGES[reason];
    super({ statusCode: 429, code, message: userMessage }, 429);
    this.userMessage = userMessage;
    this.message = code;
    this.name = 'AiSpendDeniedError';
  }
}

export type AiSpendRequest = {
  /** One per attempt that may be billed. */
  key: string;
  context: {
    feature: AiFeature;
    tenantId: string;
    workspaceId: string;
    agencyClientId: string | null;
    companyContextId: string | null;
    logicalId: string;
    clientUnresolved?: boolean;
    /** Who asked; absent = a worker on its own or an inbound message. */
    executorUserId?: string | null;
  };
  provider: string;
  model: string | null;
  /** Upper bound of the call in USD; null = it cannot be bounded. */
  estimateUsd: string | null;
  /** The cost ledger row that will tell what this attempt cost. */
  ledgerSource?: { type: string; id: string };
  /** Ceiling of what the attempt may consume, for a credit rate. */
  units?: AiCreditUnits;
};

type Admission = {
  reason: AiSpendDenialReason | null;
  id: string | null;
  /** The call must not be made. */
  blocked: boolean;
};

export type AiSpendConfig = {
  mode: AiSpendMode;
  killSwitch: boolean;
  /** Feature ids and/or product names. */
  disabled: ReadonlySet<string>;
  /** Monthly (UTC) ceilings in USD. No default: the owner sets them. */
  globalUsd: string | null;
  tenantUsd: string | null;
  platformUsd: string | null;
};

/** A value that cannot be read fails the boot: never a silent "no limit". */
export function aiSpendConfig(env: NodeJS.ProcessEnv): AiSpendConfig {
  const mode = env.AI_SPEND_CONTROL_MODE?.trim() || 'observe';
  if (mode !== 'observe' && mode !== 'enforce')
    throw new Error('AI_SPEND_CONTROL_MODE must be "observe" or "enforce".');
  const usd = (name: string) => {
    const value = env[name]?.trim();
    if (!value) return null;
    if (!/^\d{1,9}(\.\d{1,6})?$/.test(value))
      throw new Error(`${name} must be a USD amount such as 25 or 25.50.`);
    return value;
  };
  return {
    mode,
    killSwitch: env.AI_SPEND_KILL_SWITCH?.trim() === 'true',
    disabled: new Set(
      (env.AI_SPEND_DISABLED_FEATURES ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
    globalUsd: usd('AI_SPEND_GLOBAL_MONTHLY_USD'),
    tenantUsd: usd('AI_SPEND_TENANT_MONTHLY_USD'),
    platformUsd: usd('AI_SPEND_PLATFORM_MONTHLY_USD'),
  };
}

/**
 * The measurement never holds an answer back for longer than this, waiting for
 * a connection included: before the call, and after it. Enforcing waits longer
 * before the call, because giving up there refuses it.
 */
export const AI_ADMISSION_DEADLINE_MS = { observe: 3_000, enforce: 10_000 };
export const AI_BOOKKEEPING_DEADLINE_MS = 2_000;

/** Stops waiting after `ms`; the work itself is not cancelled. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error('AI measurement deadline exceeded');
          error.name = 'AiMeasurementTimeout';
          reject(error);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Longer than any synchronous call; video jobs are settled by the ledger. */
const RESERVATION_TTL = '30 minutes';

const ACTIVE = `('reserved','captured','held')`;

/**
 * What this month's reservations hold. Captured rows count what they cost,
 * open and indeterminate ones what they reserved. `$2` picks the pool: Lyra's
 * own operational spend, or what is attributable to the tenant `$1`.
 */
const COMMITTED_SQL = `
  SELECT COALESCE(SUM(amount), 0)::text AS global,
         COALESCE(SUM(amount) FILTER (WHERE CASE
           WHEN $2::boolean THEN economic_class = 'platform'
           ELSE economic_class <> 'platform' AND tenant_id = $1::uuid
         END), 0)::text AS scoped
    FROM (SELECT tenant_id, economic_class,
                 CASE WHEN status = 'captured' THEN captured_usd
                      ELSE COALESCE(reserved_usd, 0) END AS amount
            FROM ai_spend_reservations
           WHERE status IN ${ACTIVE}
             AND created_at >= (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
         ) AS spend`;

/**
 * AI-ECO-E2 — the single gate of paid AI: authorize → reserve → execute →
 * capture/release/hold.
 *
 * `reserve` runs before every attempt, under one advisory lock (the platform
 * ceiling is shared), so concurrent calls can never pass a limit only one of
 * them fits under. The row is durable before the provider is called: whatever
 * happens next, the money stays accounted until proven otherwise.
 *
 * `observe` (default) records what `enforce` would refuse and refuses nothing,
 * not even when its own table is unreachable; it is not a financial
 * protection. `enforce` refuses whatever it cannot prove. The kill switch, the
 * disabled features and Social AI asked by a client's own user refuse in both.
 *
 * `reserve` returns the id of the row it booked, and only that id settles it:
 * a late or repeated settlement can never touch another attempt.
 *
 * It adds to the module limits (Inbox, Orion, images); it replaces none.
 *
 * AI-ECO-E3.1: the same reservation holds the beneficiary's credits, when the
 * feature has a rate and `AI_CREDITS_MODE=enforce` (off by default). Settling
 * them is apart: `deliver` / `undelivered`, about the result, not the cost.
 */
@Injectable()
export class AiSpendGate {
  private readonly logger = new Logger(AiSpendGate.name);
  readonly config: AiSpendConfig = aiSpendConfig(process.env);

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly access: AiSpendAccessPolicy,
    private readonly credits?: AiCreditMeter,
  ) {}

  get enforcing(): boolean {
    return this.config.mode === 'enforce';
  }

  /** Is this operation debited from a wallet? */
  meters(context: AiSpendRequest['context']): boolean {
    return Boolean(this.credits?.rateFor(context));
  }

  /**
   * Throws `AiSpendDeniedError` when the call must not be made. Returns the
   * reservation to settle, or null when none was booked for this attempt.
   */
  async reserve(request: AiSpendRequest): Promise<string | null> {
    const { context } = request;
    const product = AI_FEATURES[context.feature].product;
    if (this.config.killSwitch) this.refuse('kill_switch', request);
    if (
      this.config.disabled.has(context.feature) ||
      this.config.disabled.has(product)
    )
      this.refuse('feature_disabled', request);
    // Apart from the budget: a policy, so it never fails open.
    if (product === 'social' && context.executorUserId) {
      let client: boolean;
      try {
        client = await within(
          AI_ADMISSION_DEADLINE_MS[this.config.mode],
          this.access.isClientUser(context.tenantId, context.executorUserId),
        );
      } catch (error) {
        this.failed(error, request);
        throw new AiSpendDeniedError('control_unavailable');
      }
      if (client) this.refuse('client_social_ai_unavailable', request);
    }
    const admission = { abandoned: false };
    // A debit that cannot be held refuses too, whatever the USD mode.
    const strict = this.enforcing || this.meters(context);
    try {
      if (!context.tenantId || !context.workspaceId) {
        this.note('context_missing', request);
        if (strict) throw new AiSpendDeniedError('context_missing');
        return null;
      }
      const { reason, id, blocked } = await within(
        AI_ADMISSION_DEADLINE_MS[strict ? 'enforce' : 'observe'],
        this.admit(request, product, admission, strict),
      );
      if (!reason) return id;
      this.note(reason, request, blocked);
      if (blocked) throw new AiSpendDeniedError(reason);
      return id;
    } catch (error) {
      if (error instanceof AiSpendDeniedError) throw error;
      admission.abandoned = true;
      this.failed(error, request);
      if (strict) throw new AiSpendDeniedError('control_unavailable');
      return null;
    }
  }

  /** The call cost `amountUsd`. Repeating it changes nothing. */
  async capture(id: string | null, amountUsd: string): Promise<void> {
    await this.settle('capture', id, async (manager) => {
      const [row]: Array<{ overrun: string; feature: string }> =
        await manager.query(
          `WITH settled AS (
             UPDATE ai_spend_reservations
                SET status = 'captured', captured_usd = $2::numeric,
                    overrun_usd = GREATEST($2::numeric - reserved_usd, 0),
                    note = NULL, settled_at = now()
              WHERE id = $1 AND status IN ('reserved','held')
              RETURNING overrun_usd, feature)
           SELECT overrun_usd::text AS overrun, feature FROM settled`,
          [id, amountUsd],
        );
      if (row && toScaled(row.overrun ?? '0') > 0n)
        this.logger.warn(
          `ai spend above its reservation feature=${row.feature} overrunUsd=${row.overrun}`,
        );
    });
  }

  /** Only with proof that the provider billed nothing. */
  async release(id: string | null, note: string): Promise<void> {
    await this.settle('release', id, (manager) =>
      manager.query(
        `UPDATE ai_spend_reservations
            SET status = 'released', note = $2, settled_at = now()
          WHERE id = $1 AND status IN ('reserved','held')`,
        [id, note.slice(0, 40)],
      ),
    );
    // Not billed is not delivered either.
    await this.undelivered(id, note);
  }

  /** The result reached its consumer: debit the credits held for it. */
  async deliver(
    id: string | null,
    units: AiCreditUnits,
    evidence: AiCreditEvidence,
  ): Promise<void> {
    // In any mode: what was held is settled even after the mode goes off.
    if (!id || !this.credits) return;
    await this.bounded(
      'deliver',
      id,
      this.credits.deliver(id, { units, evidence }),
    );
  }

  /** Nothing was delivered by this attempt: give its credits back. */
  async undelivered(id: string | null, note: string): Promise<void> {
    if (!id || !this.credits) return;
    await this.bounded('undelivered', id, this.credits.undelivered(id, note));
  }

  /**
   * What an asynchronous attempt cost, written apart from its settlement: if
   * the capture is lost, the sweep takes it from here, attempt by attempt.
   */
  async receipt(
    id: string | null,
    amountUsd: string,
    evidence: AiCreditEvidence,
  ): Promise<void> {
    await this.settle('receipt', id, (manager) =>
      manager.query(
        `INSERT INTO ai_attempt_receipts
           (spend_reservation_id, cost_usd, evidence)
         VALUES ($1, $2::numeric, $3)
         ON CONFLICT (spend_reservation_id) DO NOTHING`,
        [id, amountUsd, JSON.stringify(evidence)],
      ),
    );
  }

  /** The cost is indeterminate: the reserved amount stays committed. */
  async hold(id: string | null, note: string): Promise<void> {
    await this.settle('hold', id, (manager) =>
      manager.query(
        `UPDATE ai_spend_reservations SET status = 'held', note = $2
          WHERE id = $1 AND status = 'reserved'`,
        [id, note.slice(0, 40)],
      ),
    );
  }

  /**
   * The unsettled reservation of an attempt, for a process that did not book
   * it (a video job resumed later). Null when there is none, or unreadable.
   */
  async openReservation(key: string, tenantId: string): Promise<string | null> {
    try {
      const [row]: Array<{ id: string }> = await within(
        AI_BOOKKEEPING_DEADLINE_MS,
        this.dataSource.query(
          `SELECT id FROM ai_spend_reservations
            WHERE reservation_key = $1 AND tenant_id = $2
              AND status IN ('reserved','held')`,
          [key, tenantId],
        ),
      );
      return row?.id ?? null;
    } catch (error) {
      this.logger.warn(
        `ai spend reservation not read (${(error as Error)?.name ?? 'error'}) key=${key}`,
      );
      return null;
    }
  }

  /**
   * Late settlement (video jobs, a capture that failed, a process that died):
   * whatever the cost ledger already knows is captured; a reservation nobody
   * settled in time is held, never released.
   */
  @Interval(60_000)
  async sweep(): Promise<void> {
    try {
      await this.dataSource.query(
        `UPDATE ai_spend_reservations AS r
            SET status = 'captured', captured_usd = c.provider_cost,
                overrun_usd = GREATEST(c.provider_cost - r.reserved_usd, 0),
                note = 'from_ledger', settled_at = now()
           FROM ai_operational_costs AS c
          WHERE r.status IN ('reserved','held')
            AND c.source_domain = r.source_domain
            AND c.source_type = r.ledger_source_type
            AND c.source_id = r.ledger_source_id
            AND c.tenant_id = r.tenant_id
            AND c.workspace_id = r.workspace_id
            AND c.agency_client_id IS NOT DISTINCT FROM r.agency_client_id
            AND c.company_context_id IS NOT DISTINCT FROM r.company_context_id
            -- An image row totals the generation: it is one attempt's cost
            -- only when there was a single attempt.
            AND (c.source_type <> 'image_generation'
                 OR c.metadata->>'attempts' = '1')
            AND c.cost_status = 'known' AND c.provider_currency = 'USD'`,
      );
      await this.dataSource.query(
        `UPDATE ai_spend_reservations AS r
            SET status = 'captured', captured_usd = c.cost_usd,
                overrun_usd = GREATEST(c.cost_usd - r.reserved_usd, 0),
                note = 'from_receipt', settled_at = now()
           FROM ai_attempt_receipts AS c
          WHERE r.status IN ('reserved','held')
            AND c.spend_reservation_id = r.id`,
      );
      await this.dataSource.query(
        `UPDATE ai_spend_reservations SET status = 'held', note = 'orphaned'
          WHERE status = 'reserved' AND expires_at < now()`,
      );
    } catch (error) {
      this.logger.warn(
        `ai spend sweep failed: ${(error as Error)?.name ?? 'error'}`,
      );
    }
  }

  private async admit(
    request: AiSpendRequest,
    product: AiProduct,
    admission: { abandoned: boolean },
    strict: boolean,
  ): Promise<Admission> {
    const denied = await this.access.refusal({
      tenantId: request.context.tenantId,
      product,
    });
    return this.dataSource.transaction(async (manager) => {
      const booked = await this.book(manager, request, denied);
      // Enforcing, nobody will make this call anymore: nothing is left held.
      // Observing, the call went on and a late row is still a true record.
      if (strict && admission.abandoned)
        throw new Error('ai spend admission abandoned');
      return booked;
    });
  }

  private async book(
    manager: EntityManager,
    request: AiSpendRequest,
    denied: AiSpendDenialReason | null,
  ): Promise<Admission> {
    const { context } = request;
    const feature = AI_FEATURES[context.feature];
    const economicClass = economicClassOf(context.feature, context);
    // A stuck lock must not stall the attendance: `observe` goes on without it.
    await manager.query(`SET LOCAL statement_timeout = '3s'`);
    await manager.query(`SELECT pg_advisory_xact_lock(hashtext('ai-spend'))`);
    const existing: unknown[] = await manager.query(
      `SELECT 1 FROM ai_spend_reservations
        WHERE reservation_key = $1 AND status IN ${ACTIVE}`,
      [request.key],
    );
    // The row that exists keeps speaking for this attempt.
    if (existing.length)
      return {
        reason: 'duplicate_attempt',
        id: null,
        blocked: this.enforcing || this.meters(context),
      };
    const usd =
      denied ?? (await this.budgetRefusal(manager, request, economicClass));
    // No credits are touched by an attempt the USD control already refuses.
    const credit: AiCreditHold | null =
      usd && this.enforcing
        ? null
        : ((await this.credits?.hold(manager, context, request.units)) ?? null);
    const refusal = credit && 'refusal' in credit ? credit.refusal : null;
    const reason = refusal ?? usd;
    const blocked = Boolean(refusal) || Boolean(usd && this.enforcing);
    const [row]: Array<{ id: string }> = await manager.query(
      `INSERT INTO ai_spend_reservations
         (reservation_key, tenant_id, workspace_id, agency_client_id,
          company_context_id, feature, source_domain, economic_class,
          logical_id, provider, model, mode, status, denial_reason,
          reserved_usd, ledger_source_type, ledger_source_id, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
               now() + interval '${RESERVATION_TTL}')
       RETURNING id`,
      [
        request.key,
        context.tenantId,
        context.workspaceId,
        context.agencyClientId,
        context.agencyClientId ? context.companyContextId : null,
        context.feature,
        feature.sourceDomain,
        economicClass,
        context.logicalId.slice(0, 160),
        request.provider,
        request.model,
        this.config.mode,
        blocked ? 'denied' : 'reserved',
        reason,
        request.estimateUsd,
        request.ledgerSource?.type ?? null,
        request.ledgerSource?.id ?? null,
      ],
    );
    if (!blocked && credit && 'commit' in credit) await credit.commit(row.id);
    // A refused attempt leaves a record, never something to settle.
    return { reason, id: blocked ? null : row.id, blocked };
  }

  private async budgetRefusal(
    manager: EntityManager,
    request: AiSpendRequest,
    economicClass: string,
  ): Promise<AiSpendDenialReason | null> {
    if (request.estimateUsd === null) return 'cost_not_estimable';
    const platform = economicClass === 'platform';
    const limit = platform ? this.config.platformUsd : this.config.tenantUsd;
    if (this.config.globalUsd === null || limit === null)
      return 'budget_not_configured';
    const [committed]: Array<{ global: string; scoped: string }> =
      await manager.query(COMMITTED_SQL, [request.context.tenantId, platform]);
    const amount = toScaled(request.estimateUsd);
    if (toScaled(committed.global) + amount > toScaled(this.config.globalUsd))
      return 'global_budget_exhausted';
    if (toScaled(committed.scoped) + amount > toScaled(limit))
      return platform ? 'platform_budget_exhausted' : 'tenant_budget_exhausted';
    return null;
  }

  private refuse(reason: AiSpendDenialReason, request: AiSpendRequest): never {
    this.note(reason, request, true);
    throw new AiSpendDeniedError(reason);
  }

  private note(
    reason: AiSpendDenialReason,
    request: AiSpendRequest,
    blocked = this.enforcing,
  ): void {
    this.logger.warn(
      `ai spend ${blocked ? 'denied' : 'would deny'} reason=${reason} feature=${request.context.feature} tenant=${request.context.tenantId} estimateUsd=${request.estimateUsd ?? '-'}`,
    );
  }

  private failed(error: unknown, request: AiSpendRequest): void {
    this.logger.error(
      `ai spend control failed (${(error as Error)?.name ?? 'error'}) mode=${this.config.mode} feature=${request.context.feature} key=${request.key}`,
    );
  }

  /** A paid answer is never lost, nor the call repeated, over bookkeeping. */
  private async settle(
    action: string,
    id: string | null,
    run: (manager: EntityManager) => Promise<unknown>,
  ): Promise<void> {
    if (!id) return;
    const work = this.dataSource
      .transaction(async (manager) => {
        // It may outlive the wait below, never hold a connection for good.
        await manager.query(`SET LOCAL statement_timeout = '10s'`);
        await run(manager);
      })
      .catch((error: unknown) => {
        this.logger.error(
          `ai spend ${action} not persisted (${(error as Error)?.name ?? 'error'}) reservation=${id}`,
        );
      });
    await this.bounded(action, id, work);
  }

  /** The answer waits for bookkeeping only so long; it goes on by itself. */
  private async bounded(
    action: string,
    id: string,
    work: Promise<unknown>,
  ): Promise<void> {
    await within(AI_BOOKKEEPING_DEADLINE_MS, work).catch(() =>
      this.logger.warn(`ai spend ${action} still pending reservation=${id}`),
    );
  }
}

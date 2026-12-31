import { HttpException, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import { toScaled } from './ai-cost-money';
import { AI_FEATURES, economicClassOf, type AiFeature } from './ai-features';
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
 * It adds to the module limits (Inbox, Orion, images); it replaces none.
 */
@Injectable()
export class AiSpendGate {
  private readonly logger = new Logger(AiSpendGate.name);
  readonly config: AiSpendConfig = aiSpendConfig(process.env);

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly access: AiSpendAccessPolicy,
  ) {}

  get enforcing(): boolean {
    return this.config.mode === 'enforce';
  }

  /** Throws `AiSpendDeniedError` when the call must not be made. */
  async reserve(request: AiSpendRequest): Promise<void> {
    const { context } = request;
    const product = AI_FEATURES[context.feature].product;
    if (this.config.killSwitch) this.refuse('kill_switch', request);
    if (
      this.config.disabled.has(context.feature) ||
      this.config.disabled.has(product)
    )
      this.refuse('feature_disabled', request);
    // Outside the try: a policy, not a budget, so it never fails open.
    if (
      product === 'social' &&
      context.executorUserId &&
      (await this.access.isClientUser(context.tenantId, context.executorUserId))
    )
      this.refuse('client_social_ai_unavailable', request);
    try {
      if (!context.tenantId || !context.workspaceId) {
        this.note('context_missing', request);
        if (this.enforcing) throw new AiSpendDeniedError('context_missing');
        return;
      }
      const denied = await this.access.refusal({
        tenantId: context.tenantId,
        product,
      });
      const reason = await this.dataSource.transaction((manager) =>
        this.book(manager, request, denied),
      );
      if (!reason) return;
      this.note(reason, request);
      if (this.enforcing) throw new AiSpendDeniedError(reason);
    } catch (error) {
      if (error instanceof AiSpendDeniedError) throw error;
      this.logger.error(
        `ai spend control failed (${(error as Error)?.name ?? 'error'}) mode=${this.config.mode} feature=${context.feature}`,
      );
      if (this.enforcing) throw new AiSpendDeniedError('control_unavailable');
    }
  }

  /** The call cost `amountUsd`. Repeating it changes nothing. */
  async capture(key: string, amountUsd: string): Promise<void> {
    await this.settle('capture', key, async () => {
      const [row]: Array<{ overrun: string; feature: string }> =
        await this.dataSource.query(
          `WITH settled AS (
             UPDATE ai_spend_reservations
                SET status = 'captured', captured_usd = $2::numeric,
                    overrun_usd = GREATEST($2::numeric - reserved_usd, 0),
                    note = NULL, settled_at = now()
              WHERE reservation_key = $1 AND status IN ('reserved','held')
              RETURNING overrun_usd, feature)
           SELECT overrun_usd::text AS overrun, feature FROM settled`,
          [key, amountUsd],
        );
      if (row && toScaled(row.overrun ?? '0') > 0n)
        this.logger.warn(
          `ai spend above its reservation feature=${row.feature} overrunUsd=${row.overrun}`,
        );
    });
  }

  /** Only with proof that the provider billed nothing. */
  async release(key: string, note: string): Promise<void> {
    await this.settle('release', key, () =>
      this.dataSource.query(
        `UPDATE ai_spend_reservations
            SET status = 'released', note = $2, settled_at = now()
          WHERE reservation_key = $1 AND status IN ('reserved','held')`,
        [key, note.slice(0, 40)],
      ),
    );
  }

  /** The cost is indeterminate: the reserved amount stays committed. */
  async hold(key: string, note: string): Promise<void> {
    await this.settle('hold', key, () =>
      this.dataSource.query(
        `UPDATE ai_spend_reservations SET status = 'held', note = $2
          WHERE reservation_key = $1 AND status = 'reserved'`,
        [key, note.slice(0, 40)],
      ),
    );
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
            AND c.cost_status = 'known' AND c.provider_currency = 'USD'`,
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

  private async book(
    manager: EntityManager,
    request: AiSpendRequest,
    denied: AiSpendDenialReason | null,
  ): Promise<AiSpendDenialReason | null> {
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
    if (existing.length) return 'duplicate_attempt';
    const reason =
      denied ?? (await this.budgetRefusal(manager, request, economicClass));
    await manager.query(
      `INSERT INTO ai_spend_reservations
         (reservation_key, tenant_id, workspace_id, agency_client_id,
          company_context_id, feature, source_domain, economic_class,
          logical_id, provider, model, mode, status, denial_reason,
          reserved_usd, ledger_source_type, ledger_source_id, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
               now() + interval '${RESERVATION_TTL}')`,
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
        reason && this.enforcing ? 'denied' : 'reserved',
        reason,
        request.estimateUsd,
        request.ledgerSource?.type ?? null,
        request.ledgerSource?.id ?? null,
      ],
    );
    return reason;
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

  /** A paid answer is never lost, nor the call repeated, over bookkeeping. */
  private async settle(
    action: string,
    key: string,
    run: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.error(
        `ai spend ${action} not persisted (${(error as Error)?.name ?? 'error'}) key=${key}`,
      );
    }
  }
}

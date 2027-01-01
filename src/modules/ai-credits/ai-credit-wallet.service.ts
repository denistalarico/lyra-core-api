import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { DataSource, type EntityManager } from 'typeorm';
import { AiCreditMeter, releaseHeld } from './ai-credit-meter.service';
import { insertEntry, lockWallet } from './ai-credit-sql';

export type AiCreditCategory = 'purchased' | 'included' | 'promotional';
export type AiCreditGrantKind =
  | 'grant_manual'
  | 'grant_plan'
  | 'grant_purchase';

const GRANTS: Record<
  AiCreditGrantKind,
  { origin: string; categories: readonly AiCreditCategory[] }
> = {
  grant_manual: {
    origin: 'manual',
    categories: ['included', 'promotional'],
  },
  grant_plan: { origin: 'plan', categories: ['included'] },
  // Contract for the future gateway integration: no endpoint reaches it.
  grant_purchase: { origin: 'purchase', categories: ['purchased'] },
};

export const AI_CREDIT_MAX_AMOUNT = 1_000_000_000_000;

type OperationInput = {
  beneficiaryTenantId: string;
  idempotencyKey: string;
  reason: string;
  /** The granting admin; null for a system origin (plan, payment). */
  actorAdminId: string | null;
};

export type AiCreditGrantInput = OperationInput & {
  kind: AiCreditGrantKind;
  category: AiCreditCategory;
  credits: number;
  expiresAt?: Date | null;
  sourceReference?: string | null;
  payerTenantId?: string | null;
};

export type AiCreditAdjustInput = OperationInput & {
  lotId: string;
  /** Signed. */
  credits: number;
};

export type AiCreditReversalInput = OperationInput & {
  /** A grant (what is left of it) or a consumption; exactly one of them. */
  lotId?: string | null;
  reservationId?: string | null;
  /** Default: everything that can be reversed. */
  credits?: number | null;
};

export type AiCreditOperationResult = {
  operationId: string;
  replayed: boolean;
  lotId: string | null;
  reservationId: string | null;
  credits: number;
};

/** Written in the operation's own transaction (the admin audit). */
export type AiCreditOnApplied = (
  manager: EntityManager,
  result: AiCreditOperationResult,
) => Promise<void>;

export type AiCreditBalance = {
  available: number;
  reserved: number;
  byCategory: Record<
    AiCreditCategory,
    { available: number; reserved: number; nextExpiration: string | null }
  >;
};

/**
 * AI-ECO-E3.1 — grants, adjustments, reversals, expiry and reading of the
 * wallets. Every write is one transaction under the wallet's lock; repeating an
 * idempotency key returns the first result, and the same key with another
 * request is a conflict. A wallet belongs to its beneficiary: no operation
 * moves credits from one wallet to another.
 */
@Injectable()
export class AiCreditWalletService {
  private readonly logger = new Logger(AiCreditWalletService.name);

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly meter: AiCreditMeter,
  ) {}

  async grant(
    input: AiCreditGrantInput,
    onApplied?: AiCreditOnApplied,
  ): Promise<AiCreditOperationResult> {
    const kind = GRANTS[input.kind];
    if (!kind.categories.includes(input.category))
      throw new BadRequestException(
        `${input.kind} cannot grant ${input.category} credits.`,
      );
    const credits = positive(input.credits);
    const expiresAt = input.expiresAt ?? null;
    return this.apply(
      input,
      input.kind,
      {
        category: input.category,
        credits: input.credits,
        expiresAt: expiresAt?.toISOString() ?? null,
        payerTenantId: input.payerTenantId ?? null,
        sourceReference: input.sourceReference ?? null,
      },
      async (manager, wallet, operationId) => {
        // Only a new grant needs a valid, active beneficiary; a replay above
        // answers whatever happened to it since.
        const [account]: Array<{ status: string }> = await manager.query(
          `SELECT status FROM platform_accounts WHERE tenant_id = $1`,
          [input.beneficiaryTenantId],
        );
        if (!account) throw new NotFoundException('Beneficiary not found.');
        if (account.status !== 'active')
          throw new ConflictException('The beneficiary account is not active.');
        if (expiresAt && expiresAt.getTime() <= Date.now())
          throw new BadRequestException('expiresAt must be in the future.');
        const [lot]: Array<{ id: string }> = await manager.query(
          `INSERT INTO ai_credit_lots
             (wallet_id, category, origin, expires_at, granted)
           VALUES ($1,$2,$3,$4,$5) RETURNING id`,
          [wallet, input.category, kind.origin, expiresAt, credits.toString()],
        );
        await insertEntry(manager, {
          wallet,
          lot: lot.id,
          type: input.kind,
          available: credits,
          reserved: 0n,
          operation: operationId,
        });
        return {
          lotId: lot.id,
          reservationId: null,
          credits: input.credits,
        };
      },
      onApplied,
    );
  }

  /** A correction of one lot. It never creates purchased credits. */
  async adjust(
    input: AiCreditAdjustInput,
    onApplied?: AiCreditOnApplied,
  ): Promise<AiCreditOperationResult> {
    const credits = BigInt(input.credits);
    if (credits === 0n || Math.abs(input.credits) > AI_CREDIT_MAX_AMOUNT)
      throw new BadRequestException('Invalid adjustment.');
    return this.apply(
      input,
      'adjust',
      { lotId: input.lotId, credits: input.credits },
      async (manager, wallet, operationId) => {
        const lot = await this.lot(manager, wallet, input.lotId);
        if (credits > 0n && lot.category === 'purchased')
          throw new ConflictException(
            'Purchased credits only come from a purchase.',
          );
        if (credits > 0n && lot.expired)
          throw new ConflictException('The lot has expired.');
        if (credits < 0n && -credits > lot.available)
          throw new ConflictException('Not enough available credits.');
        await insertEntry(manager, {
          wallet,
          lot: input.lotId,
          type: 'adjust',
          available: credits,
          reserved: 0n,
          operation: operationId,
        });
        return {
          lotId: input.lotId,
          reservationId: null,
          credits: input.credits,
        };
      },
      onApplied,
    );
  }

  /**
   * A lot: takes back what is still available of it. A consumption: gives it
   * back if already debited, or releases it if still held.
   */
  async reverse(
    input: AiCreditReversalInput,
    onApplied?: AiCreditOnApplied,
  ): Promise<AiCreditOperationResult> {
    if (!input.lotId === !input.reservationId)
      throw new BadRequestException('Inform lotId or reservationId.');
    const asked = input.credits == null ? null : positive(input.credits);
    return this.apply(
      input,
      'reversal',
      {
        lotId: input.lotId ?? null,
        reservationId: input.reservationId ?? null,
        credits: input.credits ?? null,
      },
      async (manager, wallet, operationId) => {
        if (input.lotId) {
          const lot = await this.lot(manager, wallet, input.lotId);
          const credits = asked ?? lot.available;
          if (credits === 0n || credits > lot.available)
            throw new ConflictException('Not enough available credits.');
          await insertEntry(manager, {
            wallet,
            lot: input.lotId,
            type: 'reversal',
            available: -credits,
            reserved: 0n,
            operation: operationId,
          });
          return {
            lotId: input.lotId,
            reservationId: null,
            credits: Number(credits),
          };
        }
        const credits = await this.reverseConsumption(
          manager,
          wallet,
          input.reservationId as string,
          asked,
          operationId,
        );
        return {
          lotId: null,
          reservationId: input.reservationId as string,
          credits: Number(credits),
        };
      },
      onApplied,
    );
  }

  /** The stable identity of a client as beneficiary; null = it has none yet. */
  async beneficiaryOfClient(
    tenantId: string,
    agencyClientId: string,
  ): Promise<string | null> {
    const [client]: Array<{ managed: string | null }> =
      await this.dataSource.query(
        `SELECT managed_tenant_id AS managed FROM agency_clients
          WHERE id = $1 AND tenant_id = $2`,
        [agencyClientId, tenantId],
      );
    return client?.managed ?? null;
  }

  async balance(beneficiaryTenantId: string | null): Promise<AiCreditBalance> {
    const rows: Array<{
      category: AiCreditCategory;
      available: string;
      reserved: string;
      next: Date | null;
    }> = await this.dataSource.query(
      `SELECT l.category,
              COALESCE(SUM(l.available) FILTER (
                WHERE l.expires_at IS NULL OR l.expires_at > now()), 0)::text
                AS available,
              SUM(l.reserved)::text AS reserved,
              MIN(l.expires_at) FILTER (
                WHERE l.expires_at > now() AND l.available > 0) AS next
         FROM ai_credit_lots l
         JOIN ai_credit_wallets w ON w.id = l.wallet_id
        WHERE w.beneficiary_tenant_id = $1
        GROUP BY l.category`,
      [beneficiaryTenantId],
    );
    const empty = () => ({
      available: 0,
      reserved: 0,
      nextExpiration: null as string | null,
    });
    const byCategory: AiCreditBalance['byCategory'] = {
      purchased: empty(),
      included: empty(),
      promotional: empty(),
    };
    for (const row of rows)
      byCategory[row.category] = {
        available: Number(row.available),
        reserved: Number(row.reserved),
        nextExpiration: row.next?.toISOString() ?? null,
      };
    const sum = (key: 'available' | 'reserved') =>
      Object.values(byCategory).reduce((total, part) => total + part[key], 0);
    return {
      available: sum('available'),
      reserved: sum('reserved'),
      byCategory,
    };
  }

  async lots(beneficiaryTenantId: string) {
    const rows: Array<
      Record<'granted' | 'available' | 'reserved', string> & {
        id: string;
        category: AiCreditCategory;
        origin: string;
        expiresAt: Date | null;
        createdAt: Date;
      }
    > = await this.dataSource.query(
      `SELECT l.id, l.category, l.origin, l.expires_at AS "expiresAt",
              l.created_at AS "createdAt", l.granted::text AS granted,
              l.available::text AS available, l.reserved::text AS reserved
         FROM ai_credit_lots l
         JOIN ai_credit_wallets w ON w.id = l.wallet_id
        WHERE w.beneficiary_tenant_id = $1
        ORDER BY l.created_at DESC, l.id
        LIMIT 200`,
      [beneficiaryTenantId],
    );
    return rows.map((row) => ({
      ...row,
      granted: Number(row.granted),
      available: Number(row.available),
      reserved: Number(row.reserved),
    }));
  }

  /** Consumptions still held: in flight, or waiting for a person. */
  async openReservations(beneficiaryTenantId: string) {
    const rows: Array<
      { id: string; amount: string } & Record<string, unknown>
    > = await this.dataSource.query(
      `SELECT r.id, r.feature, r.amount::text AS amount, r.note,
                r.created_at AS "createdAt"
           FROM ai_credit_reservations r
           JOIN ai_credit_wallets w ON w.id = r.wallet_id
          WHERE w.beneficiary_tenant_id = $1 AND r.status = 'reserved'
          ORDER BY r.created_at
          LIMIT 100`,
      [beneficiaryTenantId],
    );
    return rows.map((row) => ({ ...row, amount: Number(row.amount) }));
  }

  /**
   * Newest first, by ledger sequence. `audit` adds who, why and the evidence
   * (with provider cost in USD): for the Admin only, never for a product.
   */
  async statement(
    beneficiaryTenantId: string | null,
    page: { before?: string; limit?: number; audit?: boolean },
  ) {
    const limit = Math.min(Math.max(page.limit ?? 50, 1), 100);
    const audit = page.audit
      ? `, o.reason, o.actor_admin_id AS "actorAdminId",
           o.source_reference AS "sourceReference",
           o.payer_tenant_id AS "payerTenantId",
           o.contracting_tenant_id AS "contractingTenantId",
           r.tenant_id AS "tenantId", r.workspace_id AS "workspaceId",
           r.agency_client_id AS "agencyClientId",
           r.company_context_id AS "companyContextId",
           r.executor_user_id AS "executorUserId",
           r.rate_card_version AS "rateCardVersion", r.evidence`
      : '';
    const rows: Array<
      { id: string; available: string; reserved: string } & Record<
        string,
        unknown
      >
    > = await this.dataSource.query(
      `SELECT e.seq::text AS id, e.entry_type AS type, l.category,
              e.available_delta::text AS available,
              e.reserved_delta::text AS reserved, e.lot_id AS "lotId",
              e.reservation_id AS "reservationId", r.feature,
              l.expires_at AS "expiresAt", e.created_at AS "createdAt"${audit}
         FROM ai_credit_entries e
         JOIN ai_credit_wallets w ON w.id = e.wallet_id
         JOIN ai_credit_lots l ON l.id = e.lot_id
         LEFT JOIN ai_credit_reservations r ON r.id = e.reservation_id
         LEFT JOIN ai_credit_operations o ON o.id = e.operation_id
        WHERE w.beneficiary_tenant_id = $1
          AND ($2::bigint IS NULL OR e.seq < $2::bigint)
        ORDER BY e.seq DESC
        LIMIT $3`,
      [beneficiaryTenantId, page.before ?? null, limit + 1],
    );
    const items = rows.slice(0, limit).map((row) => ({
      ...row,
      available: Number(row.available),
      reserved: Number(row.reserved),
    }));
    return {
      items,
      nextCursor: rows.length > limit ? items[items.length - 1].id : null,
    };
  }

  /** Debited credits by feature, net of reversals, by when they were debited. */
  async consumption(
    beneficiaryTenantId: string | null,
    period: { from?: Date; to?: Date },
  ) {
    const now = new Date();
    const from =
      period.from ??
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const rows: Array<{
      feature: string;
      operations: string;
      credits: string;
    }> = await this.dataSource.query(
      `SELECT r.feature, count(*)::text AS operations,
              SUM(r.captured - r.refunded)::text AS credits
         FROM ai_credit_reservations r
         JOIN ai_credit_wallets w ON w.id = r.wallet_id
        WHERE w.beneficiary_tenant_id = $1 AND r.status = 'captured'
          AND r.settled_at >= $2::timestamptz
          AND r.settled_at < COALESCE($3::timestamptz, 'infinity')
        GROUP BY r.feature
        ORDER BY SUM(r.captured - r.refunded) DESC, r.feature`,
      [beneficiaryTenantId, from, period.to ?? null],
    );
    const features = rows.map((row) => ({
      feature: row.feature,
      operations: Number(row.operations),
      credits: Number(row.credits),
    }));
    return {
      from: from.toISOString(),
      to: period.to?.toISOString() ?? null,
      total: features.reduce((total, row) => total + row.credits, 0),
      features,
    };
  }

  /** Expired credits leave by an entry; what is held expires once given back. */
  @Interval(60_000)
  async sweep(): Promise<void> {
    try {
      await this.expire();
      await this.meter.recover();
    } catch (error) {
      this.logger.warn(
        `ai credits sweep failed: ${(error as Error)?.name ?? 'error'}`,
      );
    }
  }

  async expire(): Promise<number> {
    const due: Array<{ id: string; beneficiary: string }> =
      await this.dataSource.query(
        `SELECT l.id, w.beneficiary_tenant_id AS beneficiary
           FROM ai_credit_lots l
           JOIN ai_credit_wallets w ON w.id = l.wallet_id
          WHERE l.available > 0 AND l.expires_at <= now()
          LIMIT 200`,
      );
    for (const { id, beneficiary } of due)
      await this.dataSource.transaction(async (manager) => {
        await lockWallet(manager, beneficiary);
        const [lot]: Array<{ wallet: string; available: string }> =
          await manager.query(
            `SELECT wallet_id AS wallet, available::text AS available
               FROM ai_credit_lots WHERE id = $1`,
            [id],
          );
        const available = BigInt(lot.available);
        if (available > 0n)
          await insertEntry(manager, {
            wallet: lot.wallet,
            lot: id,
            type: 'expire',
            available: -available,
            reserved: 0n,
          });
      });
    return due.length;
  }

  private async apply(
    input: OperationInput,
    kind: string,
    request: Record<string, unknown>,
    run: (
      manager: EntityManager,
      walletId: string,
      operationId: string,
    ) => Promise<
      Pick<AiCreditOperationResult, 'lotId' | 'reservationId' | 'credits'>
    >,
    onApplied?: AiCreditOnApplied,
  ): Promise<AiCreditOperationResult> {
    const beneficiary = input.beneficiaryTenantId.toLowerCase();
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          kind,
          beneficiary,
          reason: input.reason,
          ...request,
        }),
      )
      .digest('hex');
    const key = `${kind.split('_')[0]}:${input.idempotencyKey}`;

    return this.dataSource.transaction(async (manager) => {
      await manager.query(`SET LOCAL statement_timeout = '10s'`);
      await lockWallet(manager, beneficiary);
      await manager.query(
        `INSERT INTO ai_credit_wallets (beneficiary_tenant_id) VALUES ($1)
         ON CONFLICT (beneficiary_tenant_id) DO NOTHING`,
        [beneficiary],
      );
      const [wallet]: Array<{ id: string }> = await manager.query(
        `SELECT id FROM ai_credit_wallets WHERE beneficiary_tenant_id = $1`,
        [beneficiary],
      );
      const [operation]: Array<{ id: string }> = await manager.query(
        `INSERT INTO ai_credit_operations
           (operation_key, fingerprint, kind, wallet_id, actor_admin_id,
            reason, source_reference, payer_tenant_id, contracting_tenant_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,
                 (SELECT tenant_id FROM agency_clients
                   WHERE managed_tenant_id = $9 LIMIT 1))
         ON CONFLICT (operation_key) DO NOTHING
         RETURNING id`,
        [
          key,
          fingerprint,
          kind,
          wallet.id,
          input.actorAdminId,
          input.reason,
          request.sourceReference ?? null,
          request.payerTenantId ?? null,
          beneficiary,
        ],
      );
      // Throwing below rolls the wallet and the operation back with it.
      if (!operation) return this.replay(manager, key, fingerprint);

      const result = {
        operationId: operation.id,
        replayed: false,
        ...(await run(manager, wallet.id, operation.id)),
      };
      await onApplied?.(manager, result);
      return result;
    });
  }

  private async replay(
    manager: EntityManager,
    key: string,
    fingerprint: string,
  ): Promise<AiCreditOperationResult> {
    const [first]: Array<{ id: string; fingerprint: string }> =
      await manager.query(
        `SELECT id, fingerprint FROM ai_credit_operations
          WHERE operation_key = $1`,
        [key],
      );
    if (first.fingerprint !== fingerprint)
      throw new ConflictException(
        'This idempotency key was used by another request.',
      );
    const [entry]: Array<{
      lot: string;
      reservation: string | null;
      credits: string;
      kind: string;
    }> = await manager.query(
      `SELECT min(e.lot_id::text) AS lot, e.reservation_id AS reservation,
              SUM(e.available_delta)::text AS credits, o.kind
         FROM ai_credit_entries e
         JOIN ai_credit_operations o ON o.id = e.operation_id
        WHERE e.operation_id = $1
        GROUP BY e.reservation_id, o.kind`,
      [first.id],
    );
    const credits = Number(entry.credits);
    return {
      operationId: first.id,
      replayed: true,
      lotId: entry.reservation ? null : entry.lot,
      reservationId: entry.reservation,
      // A reversal reports how much it reversed, whatever the direction.
      credits: entry.kind === 'reversal' ? Math.abs(credits) : credits,
    };
  }

  /** A lot of another wallet does not exist here. */
  private async lot(manager: EntityManager, wallet: string, lotId: string) {
    const [lot]: Array<{
      category: AiCreditCategory;
      available: string;
      expired: boolean;
    }> = await manager.query(
      `SELECT category, available::text AS available,
              COALESCE(expires_at <= now(), false) AS expired
         FROM ai_credit_lots WHERE id = $1 AND wallet_id = $2`,
      [lotId, wallet],
    );
    if (!lot) throw new NotFoundException('Credit lot not found.');
    return { ...lot, available: BigInt(lot.available) };
  }

  private async reverseConsumption(
    manager: EntityManager,
    wallet: string,
    reservationId: string,
    asked: bigint | null,
    operationId: string,
  ): Promise<bigint> {
    const [row]: Array<{
      status: string;
      amount: string;
      captured: string | null;
      refunded: string;
    }> = await manager.query(
      `SELECT status, amount::text AS amount, captured::text AS captured,
              refunded::text AS refunded
         FROM ai_credit_reservations
        WHERE id = $1 AND wallet_id = $2
        FOR UPDATE`,
      [reservationId, wallet],
    );
    if (!row) throw new NotFoundException('Consumption not found.');
    if (row.status === 'released')
      throw new ConflictException('This consumption was never debited.');
    if (row.status === 'reserved') {
      if (asked !== null && asked !== BigInt(row.amount))
        throw new ConflictException('A held consumption is released whole.');
      await releaseHeld(
        manager,
        reservationId,
        wallet,
        'admin_release',
        operationId,
      );
      return BigInt(row.amount);
    }
    const left = BigInt(row.captured ?? '0') - BigInt(row.refunded);
    const credits = asked ?? left;
    if (credits === 0n || credits > left)
      throw new ConflictException('Nothing left to give back.');
    // Back to the lots it was taken from, net of what already returned.
    const taken: Array<{ lot: string; credits: string; expired: boolean }> =
      await manager.query(
        `SELECT e.lot_id AS lot,
                (-SUM(e.reserved_delta) FILTER (WHERE e.entry_type = 'capture')
                 - COALESCE(SUM(e.available_delta)
                     FILTER (WHERE e.entry_type = 'reversal'), 0))::text
                  AS credits,
                COALESCE(bool_or(l.expires_at <= now()), false) AS expired
           FROM ai_credit_entries e
           JOIN ai_credit_lots l ON l.id = e.lot_id
          WHERE e.reservation_id = $1
            AND e.entry_type IN ('capture', 'reversal')
          GROUP BY e.lot_id
          ORDER BY min(e.seq)`,
        [reservationId],
      );
    let rest = credits;
    for (const { lot, credits: held, expired } of taken) {
      const take = BigInt(held) < rest ? BigInt(held) : rest;
      if (take <= 0n) continue;
      // Giving back into an expired lot would vanish on the next sweep.
      if (expired)
        throw new ConflictException(
          'The original credits expired: grant new ones instead.',
        );
      rest -= take;
      await insertEntry(manager, {
        wallet,
        lot,
        type: 'reversal',
        available: take,
        reserved: 0n,
        operation: operationId,
        reservation: reservationId,
      });
    }
    await manager.query(
      `UPDATE ai_credit_reservations SET refunded = refunded + $2
        WHERE id = $1`,
      [reservationId, credits.toString()],
    );
    return credits;
  }
}

function positive(credits: number): bigint {
  if (
    !Number.isSafeInteger(credits) ||
    credits <= 0 ||
    credits > AI_CREDIT_MAX_AMOUNT
  )
    throw new BadRequestException('Credits must be a positive integer.');
  return BigInt(credits);
}

import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import type { AiFeature } from '../ai-costs/ai-features';
import { CLIENT_IDENTITY_SQL } from '../ai-costs/ai-spend-access.policy';
import {
  AI_CREDIT_RATE_CARDS_TOKEN,
  AI_CREDIT_UNITS,
  assertAiCreditRateCards,
  creditsFor,
  findAiCreditRate,
  isAiCreditBillable,
  type AiCreditRate,
  type AiCreditRateCard,
  type AiCreditUnits,
} from './ai-credit-rate-card';
import { insertEntry, lockWallet } from './ai-credit-sql';

export type AiCreditsMode = 'off' | 'enforce';

/** A value that cannot be read fails the boot. */
export function aiCreditsMode(env: NodeJS.ProcessEnv): AiCreditsMode {
  const mode = env.AI_CREDITS_MODE?.trim() || 'off';
  if (mode !== 'off' && mode !== 'enforce')
    throw new Error('AI_CREDITS_MODE must be "off" or "enforce".');
  return mode;
}

export type AiCreditSubject = {
  feature: AiFeature;
  tenantId: string;
  workspaceId: string;
  agencyClientId: string | null;
  companyContextId: string | null;
  logicalId: string;
  clientUnresolved?: boolean;
  executorUserId?: string | null;
};

/** What a debit is justified by. Ids and numbers, never content. */
export type AiCreditEvidence = Record<string, unknown>;

export type AiCreditHold =
  | { refusal: 'insufficient_credits' | 'credits_not_estimable' }
  | { commit: (spendReservationId: string) => Promise<void> };

/**
 * AI-ECO-E3.1 — consumption of credits, driven by the E2 gate: held in the
 * same transaction as the spend reservation, then captured when the result was
 * delivered, or released. Cost (USD) and consumption (credits) settle apart: a
 * provider may bill a call that delivered nothing, which debits no credits.
 *
 * Every settlement goes by the immutable spend reservation id, under the
 * wallet's lock, and only moves a `reserved` row: repeating it does nothing.
 */
@Injectable()
export class AiCreditMeter {
  private readonly logger = new Logger(AiCreditMeter.name);
  readonly mode: AiCreditsMode = aiCreditsMode(process.env);

  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    @Inject(AI_CREDIT_RATE_CARDS_TOKEN)
    private readonly cards: readonly AiCreditRateCard[],
  ) {
    assertAiCreditRateCards(cards);
  }

  get enforcing(): boolean {
    return this.mode === 'enforce';
  }

  /** Is this operation debited? With no rate, never: nothing changes for it. */
  rateFor(
    subject: AiCreditSubject,
    at = new Date(),
  ): { version: string; rate: AiCreditRate } | null {
    if (
      !this.enforcing ||
      !isAiCreditBillable(subject.feature) ||
      // Who the beneficiary is must be known before anyone's balance moves.
      subject.clientUnresolved
    )
      return null;
    return findAiCreditRate(this.cards, subject.feature, at);
  }

  /**
   * Inside the gate's transaction: locks the wallet and checks the balance.
   * `units` is the ceiling of this attempt. Null = not debited.
   */
  async hold(
    manager: EntityManager,
    subject: AiCreditSubject,
    units: AiCreditUnits | undefined,
  ): Promise<AiCreditHold | null> {
    const priced = this.rateFor(subject);
    if (!priced) return null;
    const amount = creditsFor(priced.rate, units ?? {});
    if (amount === null) return { refusal: 'credits_not_estimable' };
    if (amount === 0n) return null;

    let beneficiary = subject.tenantId;
    if (subject.agencyClientId) {
      const [client]: Array<{ managed: string | null }> = await manager.query(
        `SELECT managed_tenant_id AS managed FROM agency_clients
          WHERE id = $1 AND tenant_id = $2`,
        [subject.agencyClientId, subject.tenantId],
      );
      // No stable identity = no wallet. Never the agency's in its place.
      if (!client?.managed) return { refusal: 'insufficient_credits' };
      beneficiary = client.managed;
    }
    await lockWallet(manager, beneficiary);
    const lots: Array<{ id: string; wallet: string; available: string }> =
      await manager.query(
        `SELECT l.id, l.wallet_id AS wallet, l.available::text AS available
           FROM ai_credit_lots l
           JOIN ai_credit_wallets w ON w.id = l.wallet_id
          WHERE w.beneficiary_tenant_id = $1 AND l.available > 0
            AND (l.expires_at IS NULL OR l.expires_at > now())
            AND ($2::boolean OR l.category <> 'purchased')
          ORDER BY l.expires_at NULLS LAST,
                   array_position(ARRAY['promotional','included','purchased'],
                                  l.category::text),
                   l.created_at, l.id`,
        [beneficiary, await this.maySpendPurchased(manager, subject)],
      );

    const allocations: Array<{ lot: string; credits: bigint }> = [];
    let left = amount;
    for (const lot of lots) {
      if (left === 0n) break;
      const available = BigInt(lot.available);
      const take = available < left ? available : left;
      allocations.push({ lot: lot.id, credits: take });
      left -= take;
    }
    if (left > 0n) return { refusal: 'insufficient_credits' };
    const wallet = lots[0].wallet;

    return {
      commit: async (spendReservationId) => {
        const [row]: Array<{ id: string }> = await manager.query(
          `INSERT INTO ai_credit_reservations
             (wallet_id, spend_reservation_id, tenant_id, workspace_id,
              agency_client_id, company_context_id, executor_user_id, feature,
              logical_id, rate_card_version, rate, amount, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'reserved')
           RETURNING id`,
          [
            wallet,
            spendReservationId,
            subject.tenantId,
            subject.workspaceId,
            subject.agencyClientId,
            subject.agencyClientId ? subject.companyContextId : null,
            subject.executorUserId ?? null,
            subject.feature,
            subject.logicalId.slice(0, 160),
            priced.version,
            JSON.stringify(priced.rate),
            amount.toString(),
          ],
        );
        for (const { lot, credits } of allocations)
          await insertEntry(manager, {
            wallet,
            lot,
            type: 'reserve',
            available: -credits,
            reserved: credits,
            reservation: row.id,
          });
      },
    };
  }

  /**
   * The result reached its consumer: debit what the rate says for the units
   * actually used, never above what was held, and give the rest back. With the
   * units unknown nothing is debited: it stays held for a person to resolve.
   */
  async deliver(
    spendReservationId: string,
    input: { units: AiCreditUnits; evidence: AiCreditEvidence },
  ): Promise<void> {
    await this.settle(spendReservationId, async (manager, held) => {
      const actual = creditsFor(held.rate, input.units);
      if (actual === null) {
        await manager.query(
          `UPDATE ai_credit_reservations SET note = 'units_unknown'
            WHERE id = $1`,
          [held.id],
        );
        this.logger.warn(`ai credits units unknown reservation=${held.id}`);
        return;
      }
      const amount = BigInt(held.amount);
      if (actual > amount)
        this.logger.warn(
          `ai credits above the reservation feature=${held.feature} reservation=${held.id} over=${actual - amount}`,
        );
      const captured = actual < amount ? actual : amount;
      let left = captured;
      for (const { lot, credits } of await allocationsOf(manager, held.id)) {
        const take = credits < left ? credits : left;
        left -= take;
        const rest = credits - take;
        const entry = {
          wallet: held.wallet,
          lot,
          reservation: held.id,
        };
        if (take > 0n)
          await insertEntry(manager, {
            ...entry,
            type: 'capture',
            available: 0n,
            reserved: -take,
          });
        if (rest > 0n)
          await insertEntry(manager, {
            ...entry,
            type: 'release',
            available: rest,
            reserved: -rest,
          });
      }
      await manager.query(
        `UPDATE ai_credit_reservations
            SET status = 'captured', captured = $2, evidence = $3,
                note = NULL, settled_at = now()
          WHERE id = $1`,
        [
          held.id,
          captured.toString(),
          JSON.stringify({
            ...input.evidence,
            units: input.units,
            rateCardVersion: held.version,
          }),
        ],
      );
    });
  }

  /** Nothing was delivered: everything held goes back. */
  async undelivered(spendReservationId: string, note: string): Promise<void> {
    await this.settle(spendReservationId, (manager, held) =>
      releaseHeld(manager, held.id, held.wallet, note),
    );
  }

  /**
   * Per-attempt recovery of what a process did not settle. Proof only: an
   * attempt whose spend was released delivered nothing, and a synchronous one
   * says in the cost ledger whether it delivered. Anything else stays held.
   * Runs in every mode, so switching the mode off strands nothing.
   */
  async recover(): Promise<void> {
    const released: Array<{ id: string }> = await this.dataSource.query(
      `SELECT r.spend_reservation_id AS id
         FROM ai_credit_reservations r
         JOIN ai_spend_reservations s ON s.id = r.spend_reservation_id
        WHERE r.status = 'reserved' AND s.status = 'released'
        LIMIT 200`,
    );
    for (const { id } of released) await this.undelivered(id, 'not_billed');

    const answered: Array<{
      id: string;
      outcome: string;
      sourceId: string;
      provider: string;
      model: string | null;
      metrics: Record<string, number> | null;
    }> = await this.dataSource.query(
      `SELECT r.spend_reservation_id AS id, c.outcome,
              c.source_id AS "sourceId", c.provider, c.model,
              c.usage_metrics AS metrics
         FROM ai_credit_reservations r
         JOIN ai_spend_reservations s ON s.id = r.spend_reservation_id
         JOIN ai_operational_costs c
           ON c.source_domain = s.source_domain
          AND c.source_type = s.ledger_source_type
          AND c.source_id = s.ledger_source_id
          AND c.tenant_id = r.tenant_id
          AND c.workspace_id = r.workspace_id
          AND c.agency_client_id IS NOT DISTINCT FROM r.agency_client_id
          AND c.company_context_id IS NOT DISTINCT FROM r.company_context_id
        WHERE r.status = 'reserved' AND r.note IS NULL
          AND c.source_type = 'provider_attempt'
        LIMIT 200`,
    );
    for (const row of answered) {
      if (row.outcome !== 'succeeded') {
        await this.undelivered(row.id, 'not_delivered');
        continue;
      }
      await this.deliver(row.id, {
        units: creditUnits(row.metrics),
        evidence: {
          recovered: true,
          costSource: { type: 'provider_attempt', id: row.sourceId },
          provider: row.provider,
          model: row.model,
          usage: row.metrics,
        },
      });
    }
  }

  /** Staff of the agency never spend what a client bought. */
  private async maySpendPurchased(
    manager: EntityManager,
    subject: AiCreditSubject,
  ): Promise<boolean> {
    if (!subject.agencyClientId || !subject.executorUserId) return true;
    const rows: unknown[] = await manager.query(CLIENT_IDENTITY_SQL, [
      subject.tenantId,
      subject.executorUserId,
    ]);
    return rows.length > 0;
  }

  /** Never throws: the paid answer is kept, the paid call never repeated. */
  private async settle(
    spendReservationId: string,
    run: (manager: EntityManager, held: HeldReservation) => Promise<void>,
  ): Promise<void> {
    try {
      await this.dataSource.transaction(async (manager) => {
        await manager.query(`SET LOCAL statement_timeout = '10s'`);
        const [owner]: Array<{ beneficiary: string }> = await manager.query(
          `SELECT w.beneficiary_tenant_id AS beneficiary
             FROM ai_credit_reservations r
             JOIN ai_credit_wallets w ON w.id = r.wallet_id
            WHERE r.spend_reservation_id = $1 AND r.status = 'reserved'`,
          [spendReservationId],
        );
        if (!owner) return;
        await lockWallet(manager, owner.beneficiary);
        const [held]: HeldReservation[] = await manager.query(
          `SELECT id, wallet_id AS wallet, amount::text AS amount, rate,
                  rate_card_version AS version, feature
             FROM ai_credit_reservations
            WHERE spend_reservation_id = $1 AND status = 'reserved'
            FOR UPDATE`,
          [spendReservationId],
        );
        if (held) await run(manager, held);
      });
    } catch (error) {
      this.logger.error(
        `ai credits not settled (${(error as Error)?.name ?? 'error'}) spendReservation=${spendReservationId}`,
      );
    }
  }
}

type HeldReservation = {
  id: string;
  wallet: string;
  amount: string;
  rate: AiCreditRate;
  version: string;
  feature: string;
};

/** The units a rate can be charged by, out of a provider's usage metrics. */
export function creditUnits(
  metrics: Record<string, number> | null | undefined,
): AiCreditUnits {
  const units: AiCreditUnits = {};
  for (const unit of AI_CREDIT_UNITS) {
    const value = metrics?.[unit];
    if (typeof value === 'number') units[unit] = value;
  }
  return units;
}

/** Where a reservation's credits came from, in the order they were taken. */
async function allocationsOf(
  manager: EntityManager,
  reservationId: string,
): Promise<Array<{ lot: string; credits: bigint }>> {
  const rows: Array<{ lot: string; credits: string }> = await manager.query(
    `SELECT lot_id AS lot, reserved_delta::text AS credits
       FROM ai_credit_entries
      WHERE reservation_id = $1 AND entry_type = 'reserve'
      ORDER BY seq`,
    [reservationId],
  );
  return rows.map((row) => ({ lot: row.lot, credits: BigInt(row.credits) }));
}

/** Under the wallet lock, on a `reserved` row. */
export async function releaseHeld(
  manager: EntityManager,
  reservationId: string,
  walletId: string,
  note: string,
  operationId?: string,
): Promise<void> {
  for (const { lot, credits } of await allocationsOf(manager, reservationId))
    await insertEntry(manager, {
      wallet: walletId,
      lot,
      type: 'release',
      available: credits,
      reserved: -credits,
      reservation: reservationId,
      operation: operationId,
    });
  await manager.query(
    `UPDATE ai_credit_reservations
        SET status = 'released', note = $2, settled_at = now()
      WHERE id = $1`,
    [reservationId, note.slice(0, 40)],
  );
}

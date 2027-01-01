import type { EntityManager } from 'typeorm';

/** One wallet writer at a time, until the transaction ends. */
export async function lockWallet(
  manager: EntityManager,
  beneficiaryTenantId: string,
): Promise<void> {
  await manager.query(
    `SELECT pg_advisory_xact_lock(hashtext('ai-credits:' || $1::text))`,
    [beneficiaryTenantId.toLowerCase()],
  );
}

/** The only write of a balance: the lot follows the entry, in the database. */
export async function insertEntry(
  manager: EntityManager,
  entry: {
    wallet: string;
    lot: string;
    type: string;
    available: bigint;
    reserved: bigint;
    operation?: string;
    reservation?: string;
  },
): Promise<void> {
  await manager.query(
    `INSERT INTO ai_credit_entries
       (wallet_id, lot_id, entry_type, available_delta, reserved_delta,
        operation_id, reservation_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      entry.wallet,
      entry.lot,
      entry.type,
      entry.available.toString(),
      entry.reserved.toString(),
      entry.operation ?? null,
      entry.reservation ?? null,
    ],
  );
}

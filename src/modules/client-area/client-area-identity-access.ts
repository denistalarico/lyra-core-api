import { randomInt } from 'crypto';
import type { EntityManager } from 'typeorm';

/**
 * 2026-12-01 — per-identity state of an access the agency prepared with an
 * initial password (`client_area_identity_preferences`). Raw SQL on purpose:
 * the row may not exist yet, and an upsert must never overwrite the person's
 * theme/locale/sidebar choices with defaults.
 */
export type ClientAreaIdentityAccessPatch = {
  provisionedAt?: Date | null;
  provisionedByUserId?: string | null;
  credentialsSentAt?: Date | null;
  passwordChangeRequired?: boolean;
  twoFactorRemindedAt?: Date | null;
};

const COLUMNS: Record<keyof ClientAreaIdentityAccessPatch, string> = {
  provisionedAt: 'provisioned_at',
  provisionedByUserId: 'provisioned_by_user_id',
  credentialsSentAt: 'credentials_sent_at',
  passwordChangeRequired: 'password_change_required',
  twoFactorRemindedAt: 'two_factor_reminded_at',
};

export async function upsertClientAreaIdentityAccess(
  manager: EntityManager,
  scope: { tenantId: string; userId: string },
  patch: ClientAreaIdentityAccessPatch,
): Promise<void> {
  const entries = (
    Object.keys(COLUMNS) as (keyof ClientAreaIdentityAccessPatch)[]
  )
    .filter((key) => patch[key] !== undefined)
    .map((key) => [COLUMNS[key], patch[key]] as const);
  if (entries.length === 0) return;
  const columns = entries.map(([column]) => column);
  await manager.query(
    `INSERT INTO client_area_identity_preferences (tenant_id, user_id, ${columns.join(', ')})
     VALUES ($1, $2, ${columns.map((_, index) => `$${index + 3}`).join(', ')})
     ON CONFLICT (tenant_id, user_id) DO UPDATE SET ${columns
       .map((column) => `${column} = EXCLUDED.${column}`)
       .join(', ')}`,
    [scope.tenantId, scope.userId, ...entries.map(([, value]) => value)],
  );
}

/** The person chose their own password: the temporary one is gone. */
export async function clearClientAreaPasswordChangeRequired(
  manager: EntityManager,
  scope: { tenantId: string; userId: string },
): Promise<void> {
  await manager.query(
    `UPDATE client_area_identity_preferences SET password_change_required = false
     WHERE tenant_id = $1 AND user_id = $2 AND password_change_required = true`,
    [scope.tenantId, scope.userId],
  );
}

export async function isClientAreaPasswordChangeRequired(
  manager: EntityManager,
  scope: { tenantId: string; userId: string },
): Promise<boolean> {
  const rows: Array<{ password_change_required: boolean }> =
    await manager.query(
      `SELECT password_change_required FROM client_area_identity_preferences
       WHERE tenant_id = $1 AND user_id = $2`,
      [scope.tenantId, scope.userId],
    );
  return rows[0]?.password_change_required === true;
}

/** No look-alike characters (0/O, 1/l/I) and nothing HTML-significant. */
const TEMPORARY_PASSWORD_ALPHABET =
  'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

/** 14 characters ≈ 81 bits; above the Client Area 10-character policy. */
export function generateClientAreaTemporaryPassword(length = 14): string {
  let password = '';
  for (let index = 0; index < length; index += 1)
    password +=
      TEMPORARY_PASSWORD_ALPHABET[
        randomInt(TEMPORARY_PASSWORD_ALPHABET.length)
      ];
  return password;
}

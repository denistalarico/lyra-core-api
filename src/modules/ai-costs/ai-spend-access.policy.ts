import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { isActiveProductEntitlement } from '../../common/context/product-entitlement-availability';
import type { AiProduct } from './ai-features';

export type AiSpendAccessRefusal = 'account_suspended' | 'product_not_entitled';

/**
 * A person of a client company (Client Area membership, any status): agency
 * operators are never members, so this tells the client from the team, in an
 * HTTP request and in a worker alike. `$1` tenant, `$2` user id.
 */
export const CLIENT_IDENTITY_SQL = `SELECT 1 FROM client_area_memberships
  WHERE tenant_id = $1 AND user_id::text = $2 LIMIT 1`;

/** Products sold by entitlement. The Orion and the agency core have none. */
const ENTITLED_PRODUCTS: readonly AiProduct[] = ['leadflow', 'social'];

/**
 * AI-ECO-E2 — may this tenant spend on AI at all?
 *
 * THE CONTRACT WITH AD-02.4: the gate asks only this class. AD-02.4 owns the
 * administrative state (who suspends, why, and what each kind of suspension
 * stops); when it lands, its rules replace this body and nothing else moves.
 *
 * Today it only reads what already exists, without inventing governance: the
 * platform account status and, for LeadFlow and Social, the entitlement row. A
 * missing row is not a refusal (compatibility tenants have none). Per managed
 * client company (the entitlement of its managed tenant) is left to AD-02.4.
 */
@Injectable()
export class AiSpendAccessPolicy {
  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
  ) {}

  /**
   * TEMPORARY POLICY (AI-ECO-E2, from 2027-01-04, until E3/E4): Talarico Labs
   * pays its clients' LeadFlow AI, and its clients do not run paid Social AI.
   * Never by tenant: clients live inside the agency's own.
   */
  async isClientUser(tenantId: string, userId: string): Promise<boolean> {
    const rows: unknown[] = await this.dataSource.query(CLIENT_IDENTITY_SQL, [
      tenantId,
      userId,
    ]);
    return rows.length > 0;
  }

  async refusal(input: {
    tenantId: string;
    product: AiProduct;
  }): Promise<AiSpendAccessRefusal | null> {
    const [account]: Array<{ status: string }> = await this.dataSource.query(
      `SELECT status FROM platform_accounts WHERE tenant_id = $1`,
      [input.tenantId],
    );
    if (account && account.status !== 'active') return 'account_suspended';
    if (!ENTITLED_PRODUCTS.includes(input.product)) return null;
    const [entitlement]: Array<
      Parameters<typeof isActiveProductEntitlement>[0]
    > = await this.dataSource.query(
      `SELECT status, starts_at AS "startsAt", ends_at AS "endsAt",
              trial_ends_at AS "trialEndsAt"
         FROM tenant_product_entitlements
        WHERE tenant_id = $1 AND product_key = $2`,
      [input.tenantId, input.product],
    );
    return entitlement && !isActiveProductEntitlement(entitlement)
      ? 'product_not_entitled'
      : null;
  }
}

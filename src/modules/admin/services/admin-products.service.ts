import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  PLATFORM_PRODUCT_KEYS,
  getProductModuleKeys,
} from '../../platform/catalog/platform-products.catalog';
import { TenantProductEntitlementEntity } from '../../platform/entities/tenant-product-entitlement.entity';
import { ProductEntitlementStatus } from '../../platform/enums/platform-product.enums';

const AGENCY_CONNECTION = 'agency';
const STATUSES = Object.values(ProductEntitlementStatus);

export type AdminProductView = {
  productKey: string;
  modules: Array<{ moduleKey: string }>;
  entitlements: {
    total: number;
    byStatus: Record<string, number>;
    /** Status active|trial inside its validity window (canonical helper rule). */
    entitledNow: number;
    /** Status active|trial whose `starts_at` is still in the future. */
    scheduled: number;
    /** Status active|trial whose window already ended (record not updated). */
    lapsed: number;
  };
};

@Injectable()
export class AdminProductsService {
  constructor(
    @InjectRepository(TenantProductEntitlementEntity, AGENCY_CONNECTION)
    private readonly entitlements: Repository<TenantProductEntitlementEntity>,
  ) {}

  async list(now = new Date()): Promise<{
    items: AdminProductView[];
    meta: { generatedAt: string; catalog: 'code' };
  }> {
    // The SQL below mirrors `isActiveProductEntitlement`; the PostgreSQL spec
    // asserts the parity so the two cannot drift silently.
    const available = "e.status IN ('active','trial')";
    const started = '(e.startsAt IS NULL OR e.startsAt <= :now)';
    const notEnded = '(e.endsAt IS NULL OR e.endsAt > :now)';
    const trialOk =
      "NOT (e.status = 'trial' AND e.trialEndsAt IS NOT NULL AND e.trialEndsAt <= :now)";

    const rows = await this.entitlements
      .createQueryBuilder('e')
      .select('e.productKey', 'product_key')
      .addSelect('e.status', 'status')
      .addSelect('COUNT(*)', 'total')
      .addSelect(
        `COUNT(*) FILTER (WHERE ${available} AND ${started} AND ${notEnded} AND ${trialOk})`,
        'entitled_now',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE ${available} AND e.startsAt > :now)`,
        'scheduled',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE ${available} AND ${started} AND (e.endsAt <= :now OR (e.status = 'trial' AND e.trialEndsAt <= :now)))`,
        'lapsed',
      )
      .setParameter('now', now)
      .groupBy('e.productKey')
      .addGroupBy('e.status')
      .getRawMany<{
        product_key: string;
        status: string;
        total: string;
        entitled_now: string;
        scheduled: string;
        lapsed: string;
      }>();

    const items = PLATFORM_PRODUCT_KEYS.map((productKey): AdminProductView => {
      const own = rows.filter(
        (row) => row.product_key === (productKey as string),
      );
      const byStatus = Object.fromEntries(
        STATUSES.map((status: string) => [
          status,
          Number(own.find((row) => row.status === status)?.total ?? 0),
        ]),
      );
      const sum = (key: 'entitled_now' | 'scheduled' | 'lapsed') =>
        own.reduce((acc, row) => acc + Number(row[key]), 0);
      return {
        productKey,
        modules: getProductModuleKeys(productKey).map((moduleKey) => ({
          moduleKey,
        })),
        entitlements: {
          total: own.reduce((acc, row) => acc + Number(row.total), 0),
          byStatus,
          entitledNow: sum('entitled_now'),
          scheduled: sum('scheduled'),
          lapsed: sum('lapsed'),
        },
      };
    });
    return { items, meta: { generatedAt: now.toISOString(), catalog: 'code' } };
  }
}

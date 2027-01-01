import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import {
  AiCreditWalletService,
  type AiCreditOperationResult,
} from '../../ai-credits/ai-credit-wallet.service';
import type {
  AdjustAiCreditsDto,
  GrantAiCreditsDto,
  ReverseAiCreditsDto,
} from '../dto/admin-ai-credits.dto';
import { PlatformAdminAuditEventEntity } from '../entities';
import type { AdminPrincipal } from '../types/admin-access.types';
import { sanitizeAdminAuditMetadata } from './admin-audit.service';
import { ADMIN_CUSTOMER_AUDIT_TARGET } from './admin-audit-query.service';

export type AdminRequestOrigin = {
  ipAddress?: string | null;
  userAgent?: string | null;
};

/**
 * AI-ECO-E3.1 — the Admin's wallet actions. The audit event commits with the
 * ledger or not at all; a replayed request writes neither again.
 */
@Injectable()
export class AdminAiCreditsService {
  constructor(private readonly wallets: AiCreditWalletService) {}

  async wallet(tenantId: string) {
    const beneficiaryTenantId = tenantId.toLowerCase();
    const [balance, lots, openReservations] = await Promise.all([
      this.wallets.balance(beneficiaryTenantId),
      this.wallets.lots(beneficiaryTenantId),
      this.wallets.openReservations(beneficiaryTenantId),
    ]);
    return { beneficiaryTenantId, ...balance, lots, openReservations };
  }

  grant(
    admin: AdminPrincipal,
    tenantId: string,
    dto: GrantAiCreditsDto,
    origin: AdminRequestOrigin,
  ) {
    return this.wallets.grant(
      {
        kind: 'grant_manual',
        beneficiaryTenantId: tenantId,
        actorAdminId: admin.adminId,
        category: dto.category,
        credits: dto.credits,
        expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
        sourceReference: dto.sourceReference ?? null,
        payerTenantId: dto.payerTenantId ?? null,
        reason: dto.reason,
        idempotencyKey: dto.idempotencyKey,
      },
      this.audit('admin.ai_credits.granted', admin, tenantId, origin, {
        category: dto.category,
      }),
    );
  }

  adjust(
    admin: AdminPrincipal,
    tenantId: string,
    dto: AdjustAiCreditsDto,
    origin: AdminRequestOrigin,
  ) {
    return this.wallets.adjust(
      {
        beneficiaryTenantId: tenantId,
        actorAdminId: admin.adminId,
        lotId: dto.lotId,
        credits: dto.credits,
        reason: dto.reason,
        idempotencyKey: dto.idempotencyKey,
      },
      this.audit('admin.ai_credits.adjusted', admin, tenantId, origin),
    );
  }

  reverse(
    admin: AdminPrincipal,
    tenantId: string,
    dto: ReverseAiCreditsDto,
    origin: AdminRequestOrigin,
  ) {
    return this.wallets.reverse(
      {
        beneficiaryTenantId: tenantId,
        actorAdminId: admin.adminId,
        lotId: dto.lotId,
        reservationId: dto.reservationId,
        credits: dto.credits,
        reason: dto.reason,
        idempotencyKey: dto.idempotencyKey,
      },
      this.audit('admin.ai_credits.reversed', admin, tenantId, origin),
    );
  }

  private audit(
    action: string,
    admin: AdminPrincipal,
    tenantId: string,
    origin: AdminRequestOrigin,
    extra: Record<string, unknown> = {},
  ) {
    return async (
      manager: EntityManager,
      result: AiCreditOperationResult,
    ): Promise<void> => {
      await manager.getRepository(PlatformAdminAuditEventEntity).save({
        actorAdminId: admin.adminId,
        actorUserId: admin.userId,
        action,
        targetType: ADMIN_CUSTOMER_AUDIT_TARGET,
        targetId: tenantId.toLowerCase(),
        outcome: 'success',
        ipAddress: origin.ipAddress ?? null,
        userAgent: origin.userAgent ?? null,
        metadata: sanitizeAdminAuditMetadata({
          operationId: result.operationId,
          credits: result.credits,
          lotId: result.lotId,
          reservationId: result.reservationId,
          ...extra,
        }) as Record<string, unknown>,
      });
    };
  }
}

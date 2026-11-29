// PRIV-01 — unified Agency privacy API (`/platform/privacy`), shared by
// LeadFlow and Social. The same company, the same rows and the same rules as
// the Client Area (`/client-area/companies/:id/consent*`).
//
// Authorization is two-layered, both server-side:
//  1. RBAC: the product-bound permission key resolved from the request's own
//     product (`{leadflow|social}.settings.telemetry.{view.admin|manage.owner_only}`),
//     exactly like `/platform/privacy/telemetry*` — no OR across products.
//  2. The PRIV-01 authority matrix (role × own/managed context × operation),
//     applied by the service for every decision.
//
// Scope: `PermissionsGuard` + `OperationalContextResolver` validate the
// client and company headers against this tenant/workspace and fence the
// product (`canAccessClientProduct`); the body never names a company.
//
// Out of scope here (PRIV-03): Wizard, UI, enforcing the essential gate.

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RequestContextData } from '../../common/context/request-context.decorator';
import type { RequestContext } from '../../common/context/request-context.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { LeadFlowTelemetryPrivacyService } from '../leadflow-privacy/services/leadflow-telemetry-privacy.service';
import {
  PermissionsGuard,
  PlatformPermissionService,
  RequireAnyPermission,
} from '../permissions';
import {
  PrivacyDecisionDto,
  PrivacyErasureDto,
  PrivacyHistoryQueryDto,
} from './dto/privacy-decision.dto';
import {
  resolveTelemetryPermissionKey,
  TELEMETRY_MANAGE_PERMISSIONS,
  TELEMETRY_VIEW_PERMISSIONS,
  type TelemetryVerb,
} from './platform-privacy-permission.helper';

@Controller('platform/privacy')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class PlatformPrivacyCenterController {
  constructor(
    private readonly privacy: LeadFlowTelemetryPrivacyService,
    private readonly permissionService: PlatformPermissionService,
  ) {}

  @Get()
  @RequireAnyPermission(...TELEMETRY_VIEW_PERMISSIONS)
  async overview(@RequestContextData() ctx: RequestContext) {
    await this.assertProductPermission(ctx, 'view');
    return this.privacy.getOverview(ctx);
  }

  @Get('history')
  @RequireAnyPermission(...TELEMETRY_VIEW_PERMISSIONS)
  async history(
    @RequestContextData() ctx: RequestContext,
    @Query() query: PrivacyHistoryQueryDto,
  ) {
    await this.assertProductPermission(ctx, 'view');
    return this.privacy.getHistory(ctx, query.page ?? 1, query.limit ?? 50);
  }

  @Post('decisions')
  @HttpCode(200)
  @RequireAnyPermission(...TELEMETRY_MANAGE_PERMISSIONS)
  async decide(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: PrivacyDecisionDto,
  ) {
    await this.assertProductPermission(ctx, 'manage');
    await this.privacy.decidePurpose(
      ctx,
      dto.purposeKey,
      dto.decision === 'accept'
        ? {
            operation: 'accept',
            noticeId: dto.noticeId ?? '',
            contentHash: dto.contentHash ?? '',
          }
        : { operation: dto.decision, reasonCode: dto.reasonCode ?? null },
    );
    return this.privacy.getOverview(ctx);
  }

  /**
   * Executes the existing synchronous erasure of contribution facts. The
   * response state is `erased` only because the facts were deleted in the
   * same transaction.
   */
  @Post('erasure')
  @HttpCode(200)
  @RequireAnyPermission(...TELEMETRY_MANAGE_PERMISSIONS)
  async erase(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: PrivacyErasureDto,
  ) {
    await this.assertProductPermission(ctx, 'manage');
    const erasure = await this.privacy.erasePurposeContributions(
      ctx,
      dto.purposeKey,
      dto.reasonCode,
    );
    // PRIV-02: the outcome is explicit (`completed` + counts) — the UI never
    // has to infer completion from a state.
    return { ...(await this.privacy.getOverview(ctx)), erasure };
  }

  private async assertProductPermission(
    ctx: RequestContext,
    verb: TelemetryVerb,
  ): Promise<void> {
    await this.permissionService.assertCan(
      {
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
        userId: ctx.userId ?? '',
        role: ctx.role ?? '',
      },
      resolveTelemetryPermissionKey(ctx.managedContext?.productKey, verb),
    );
  }
}

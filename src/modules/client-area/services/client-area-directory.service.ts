import {
  clientAreaSelfSettingsUiPermissions,
  clientAreaSettingsUiPermissions,
} from '../client-area-settings-ui-permissions';
import { Optional } from '@nestjs/common';
import { CompanyLogoRegistry } from '../../../common/client-area-bridge/company-logo.registry';
import { toCompanyAwareScope } from '../client-area-scope';
import { clientAreaUiPermissions } from '../client-area-agency-permission-projection';
import { Injectable } from '@nestjs/common';
import {
  AGENCY_SELF_CONTEXT_ID,
  type ClientAreaAnalyticsProduct,
  type ClientAreaContext,
  type ClientAreaIdentity,
  type ClientAreaRole,
  type ClientAreaSelfContext,
} from '../client-area.types';
import { ClientAreaAuthService } from './client-area-auth.service';
import { ClientAreaAuthorizationService } from './client-area-authorization.service';
import { ClientAreaManagementService } from './client-area-management.service';
import { ClientAreaSelfAccessService } from './client-area-self-access.service';

export type ClientAreaCompanyListItem = {
  companyContextId: string;
  companyLogoUrl?: string | null;
  displayName: string;
  role: ClientAreaContext['role'];
};

export type ClientAreaContextProjection = {
  companyContextId: string;
  companyLogoUrl?: string | null;
  displayName: string;
  role: ClientAreaContext['role'];
  permissions: string[];
  modules: NonNullable<ClientAreaContext['memberAccess']>;
  accountRole: NonNullable<ClientAreaContext['accountRole']>;
  uiPermissions: string[];
  consent: NonNullable<ClientAreaContext['consent']>;
  /** CA10 — D-13 toggles of the company, so cost actions render disabled and explained (UX only). */
  costActions: { ai: boolean; media: boolean };
  /** CA-AN1 (D-AN-9) — which product's Visão Geral comes first. */
  analyticsOverviewFirst: ClientAreaAnalyticsProduct;
  /** CA-AN1 — products the Analytics module shows for this company. */
  analyticsProducts: ClientAreaAnalyticsProduct[];
  branding: Awaited<ReturnType<ClientAreaManagementService['branding']>>;
};

/**
 * PD3 §16 — the directory entry of either kind. `kind` is the discriminator;
 * `companyContextId` is present only for `kind: 'company'`, so the agency
 * self-context never travels as a company id.
 */
export type ClientAreaDirectoryEntry =
  | {
      kind: 'company';
      contextId: string;
      companyContextId: string;
      companyLogoUrl?: string | null;
      displayName: string;
      role: ClientAreaContext['role'];
    }
  | {
      kind: 'agency_self';
      contextId: typeof AGENCY_SELF_CONTEXT_ID;
      displayName: string;
      role: ClientAreaRole;
    };

export type ClientAreaSelfContextProjection = {
  kind: typeof AGENCY_SELF_CONTEXT_ID;
  displayName: string;
  role: ClientAreaRole;
  permissions: string[];
  modules: ClientAreaSelfContext['modules'];
  /** CA15 — same shape the company workspace gates on (`modules` there). */
  memberAccess: NonNullable<ClientAreaSelfContext['memberAccess']> | null;
  /** F2 (D-02) — the self-context is the agency Owner's own area. */
  accountRole: ClientAreaSelfContext['accountRole'];
  uiPermissions: string[];
  branding: Awaited<ReturnType<ClientAreaManagementService['branding']>>;
};

/**
 * CA1 — "which companies may this person represent?".
 *
 * Deliberately not `ManagedContextDirectoryService`: that one starts from
 * `workspace_users.role`, bypasses grants for Owner/Admin and answers "which
 * clients may this operator operate". Here the only source is the person's
 * own active memberships; sharing a tenant or an Agency Client with another
 * company never widens the list.
 *
 * Projections are built field by field (portal-public.view pattern): no
 * tenant/workspace/Agency Client ids, managed tenant or Agency labels.
 */
@Injectable()
export class ClientAreaDirectoryService {
  constructor(
    private readonly authorization: ClientAreaAuthorizationService,
    private readonly auth: ClientAreaAuthService,
    private readonly management: ClientAreaManagementService,
    private readonly selfAccess: ClientAreaSelfAccessService,
    @Optional() private readonly logos?: CompanyLogoRegistry,
  ) {}

  async me(identity: ClientAreaIdentity) {
    const memberships =
      await this.authorization.listActiveMemberships(identity);

    return {
      user: await this.auth.buildUserResponse({
        tenantId: identity.tenantId,
        userId: identity.userId,
        currentEmail: identity.email,
      }),
      activeMembershipCount: memberships.length,
      // PD3 — lets the shell know a self-context exists without a second
      // round trip. Additive: CA1 clients ignore it.
      hasAgencySelfContext: await this.selfAccess.hasActiveSelfAccess(identity),
    };
  }

  /**
   * PD3 §16/§17 — the union directory. `/companies` keeps its exact CA1
   * contract for the existing frontend; this is the additive endpoint that
   * can also carry the agency self-context.
   */
  async listContexts(
    identity: ClientAreaIdentity,
  ): Promise<ClientAreaDirectoryEntry[]> {
    const companies = await this.listCompanies(identity);
    const entries: ClientAreaDirectoryEntry[] = companies.map((company) => ({
      kind: 'company' as const,
      contextId: company.companyContextId,
      companyContextId: company.companyContextId,
      displayName: company.displayName,
      ...(this.logos ? { companyLogoUrl: company.companyLogoUrl ?? null } : {}),
      role: company.role,
    }));

    const self = await this.selfAccess.resolveSelfContext(identity);
    if (self) {
      // The agency's own context leads the list: it is the person's own
      // organization, not one of the clients it is sorted among.
      entries.unshift({
        kind: AGENCY_SELF_CONTEXT_ID,
        contextId: AGENCY_SELF_CONTEXT_ID,
        displayName: self.agencyDisplayName,
        role: self.role,
      });
    }

    return entries;
  }

  async projectSelfContext(
    context: ClientAreaSelfContext,
  ): Promise<ClientAreaSelfContextProjection> {
    return {
      kind: AGENCY_SELF_CONTEXT_ID,
      displayName: context.agencyDisplayName,
      role: context.role,
      permissions: [...context.permissions].sort(),
      modules: {
        approvals: context.modules.approvals,
        conversations: context.modules.conversations,
      },
      memberAccess: context.memberAccess ?? null,
      accountRole: context.accountRole,
      // F2 (D-02): the Owner's view of the own area, minus what invariant 7
      // excludes (members, consent, billing). Superseded the CA15 "personal
      // settings only" projection (2026-11-24).
      uiPermissions: context.memberAccess
        ? [
            ...new Set([
              ...clientAreaSelfSettingsUiPermissions(context.memberAccess),
              ...clientAreaUiPermissions(
                context.memberAccess,
                context.accountRole,
              ),
            ]),
          ].sort()
        : [],
      // §32 — the self Client Area wears the agency's own branding, reusing
      // the PD1-corrected resolver. No separate self branding.
      branding: await this.management.branding(
        context.tenantId,
        context.workspaceId,
      ),
    };
  }

  async listCompanies(
    identity: ClientAreaIdentity,
  ): Promise<ClientAreaCompanyListItem[]> {
    const memberships =
      await this.authorization.listActiveMemberships(identity);
    const contexts = await Promise.all(
      memberships.map((membership) =>
        this.authorization.resolveMembershipContext(membership, identity),
      ),
    );

    const authorized = contexts.filter(
      (context): context is ClientAreaContext => context !== null,
    );
    const urls = await this.logos?.resolveMany(
      authorized.map((context) => ({
        ...toCompanyAwareScope(context),
        surface: 'client_area',
      })),
    );
    return authorized
      .map((context, index) => ({
        ...(this.logos ? { companyLogoUrl: urls?.[index] ?? null } : {}),
        companyContextId: context.companyContextId,
        displayName: context.companyDisplayName,
        role: context.role,
      }))
      .sort(
        (left, right) =>
          left.displayName.localeCompare(right.displayName, 'pt-BR') ||
          left.companyContextId.localeCompare(right.companyContextId),
      );
  }

  async projectContext(
    context: ClientAreaContext,
  ): Promise<ClientAreaContextProjection> {
    return {
      companyContextId: context.companyContextId,
      displayName: context.companyDisplayName,
      ...(this.logos
        ? {
            companyLogoUrl: await this.logos.resolve({
              ...toCompanyAwareScope(context),
              surface: 'client_area',
            }),
          }
        : {}),
      role: context.role,
      permissions: [...context.permissions].sort(),
      modules: context.memberAccess!,
      accountRole: context.accountRole!,
      uiPermissions: [
        ...new Set([
          ...clientAreaSettingsUiPermissions(context),
          ...context.permissions,
          ...(context.memberAccess
            ? clientAreaUiPermissions(
                context.memberAccess,
                context.accountRole,
                context.responsibilities,
              )
            : []),
        ]),
      ].sort(),
      consent: context.consent!,
      costActions: {
        ai: context.allowAiCostActions === true,
        media: context.allowMediaSpendActions === true,
      },
      analyticsOverviewFirst: context.analyticsOverviewFirst ?? 'leadflow',
      analyticsProducts: context.analyticsProducts ?? [],
      branding: await this.management.branding(
        context.tenantId,
        context.workspaceId,
      ),
    };
  }
}

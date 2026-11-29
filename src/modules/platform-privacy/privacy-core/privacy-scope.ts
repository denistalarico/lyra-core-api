// PRIV-01 §5 — the canonical company scope of an organizational privacy decision.
//
// It is the CC2C `CompanyAwareScope`, nothing new:
//   (tenant, workspace, null, null)                → the operating tenant's own
//                                                    context (agency itself or a
//                                                    direct company);
//   (tenant, workspace, agencyClientId, companyId) → one managed company.
// `(agencyClientId, null)` is the historical `legacy_unassigned` shape: it is
// never produced here, so pre-PRIV-01 managed-client rows written without a
// company are history, not the state of any company.
//
// The scope is the same whichever product (LeadFlow or Social) or surface
// (Agency or Client Area) asks, so one decision covers both products.
//
// Sources — always server-validated, never a body field:
//  - Agency: `resolveCompanyAwareScope(RequestContext)`; `managedContext` was
//    resolved by `OperationalContextResolver` (client active in this
//    tenant/workspace, company context active and owned by that client) and
//    fenced by `PermissionsGuard` (`canAccessClientProduct`).
//  - Client Area: `toCompanyAwareScope(ClientAreaContext)`, built from the
//    membership row the guard validated.

import { FindOperator, IsNull } from 'typeorm';
import {
  resolveCompanyAwareScope,
  type CompanyAwareScope,
} from '../../../common/context/company-aware-scope';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { LeadFlowSettingsContextType } from '../../leadflow-settings/enums/leadflow-settings-context-type.enum';

export type PrivacyCompanyScope = CompanyAwareScope;

export function privacyScopeFromRequestContext(
  ctx: RequestContext,
): PrivacyCompanyScope {
  return resolveCompanyAwareScope(ctx);
}

export function privacyContextType(
  scope: PrivacyCompanyScope,
): LeadFlowSettingsContextType {
  return scope.agencyClientId
    ? LeadFlowSettingsContextType.Client
    : LeadFlowSettingsContextType.Agency;
}

export function isManagedCompanyScope(scope: PrivacyCompanyScope): boolean {
  return Boolean(scope.agencyClientId && scope.companyContextId);
}

/** TypeORM `where` for decision rows of exactly this company. */
export function privacyDecisionWhere(scope: PrivacyCompanyScope): {
  tenantId: string;
  workspaceId: string;
  contextType: LeadFlowSettingsContextType;
  agencyClientId: string | FindOperator<string>;
  companyContextId: string | FindOperator<string>;
} {
  return {
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    contextType: privacyContextType(scope),
    agencyClientId: scope.agencyClientId ?? IsNull(),
    companyContextId: scope.companyContextId ?? IsNull(),
  };
}

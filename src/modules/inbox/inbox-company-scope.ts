import { BadRequestException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { RequestContext } from '../../common/context/request-context.interface';
import { resolveCompanyAwareScope } from '../../common/context/company-aware-scope';
import { LeadFlowAgentEntity } from '../leadflow-agents/entities/leadflow-agent.entity';

export type InboxScopeKind = 'agency' | 'company' | 'legacy_unassigned';

export type InboxCompanyScope =
  | {
      tenantId: string;
      workspaceId: string;
      agencyClientId: null;
      companyContextId: null;
      scopeKind: 'agency';
    }
  | {
      tenantId: string;
      workspaceId: string;
      agencyClientId: string;
      companyContextId: string;
      scopeKind: 'company';
    };

/**
 * Operational Inbox writes never create the legacy bucket. Historical rows
 * receive `legacy_unassigned` only in the CC2E migrations; request-driven
 * agency and company operations always resolve to one of the two live scopes.
 */
export function resolveInboxCompanyScope(
  ctx: RequestContext,
): InboxCompanyScope {
  const scope = resolveCompanyAwareScope(ctx);
  if (scope.agencyClientId && scope.companyContextId) {
    return {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      agencyClientId: scope.agencyClientId,
      companyContextId: scope.companyContextId,
      scopeKind: 'company',
    };
  }
  return {
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    agencyClientId: null,
    companyContextId: null,
    scopeKind: 'agency',
  };
}

/**
 * Whether an agent may serve a channel (or a conversation of it): the same
 * Agency Client and, when both name a Company Context, the same one. The
 * agency's own agents and channels carry neither.
 */
export function agentServesCompany(
  agent: { agencyClientId?: string | null; companyContextId?: string | null },
  target: { agencyClientId?: string | null; companyContextId?: string | null },
): boolean {
  return (
    (agent.agencyClientId ?? null) === (target.agencyClientId ?? null) &&
    (!agent.companyContextId ||
      !target.companyContextId ||
      agent.companyContextId === target.companyContextId)
  );
}

/** Refuses to store another company's agent as a channel or widget default. */
export async function assertDefaultAgentServesCompany(
  manager: EntityManager,
  agentId: string,
  scope: InboxCompanyScope,
): Promise<void> {
  const agent = await manager.findOneBy(LeadFlowAgentEntity, {
    id: agentId,
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
  });
  if (!agent || !agentServesCompany(agent, scope)) {
    throw new BadRequestException(
      'Default agent must belong to the current company.',
    );
  }
}

export function inboxEntityMatchesScope(
  ctx: RequestContext,
  entity: {
    agencyClientId: string | null;
    companyContextId: string | null;
    scopeKind: InboxScopeKind;
  },
): boolean {
  const scope = resolveInboxCompanyScope(ctx);
  return (
    entity.scopeKind === scope.scopeKind &&
    entity.agencyClientId === scope.agencyClientId &&
    entity.companyContextId === scope.companyContextId
  );
}

/**
 * The request context an unattended send (agent reply, automation)
 * runs under: the conversation's own scope, so a company-scoped channel is
 * found in its company and nowhere else. A bare `{ tenantId, workspaceId }`
 * resolves to agency scope and makes every company channel look missing.
 */
export function inboxScopeRequestContext(entity: {
  tenantId: string;
  workspaceId: string;
  scopeKind: InboxScopeKind;
  agencyClientId: string | null;
  companyContextId: string | null;
}): RequestContext {
  if (
    entity.scopeKind === 'company' &&
    entity.agencyClientId &&
    entity.companyContextId
  ) {
    return {
      tenantId: entity.tenantId,
      workspaceId: entity.workspaceId,
      managedContext: {
        productKey: 'leadflow',
        operatingMode: 'client',
        clientId: entity.agencyClientId,
        companyContextId: entity.companyContextId,
        managedTenantId: null,
      },
    };
  }
  return { tenantId: entity.tenantId, workspaceId: entity.workspaceId };
}

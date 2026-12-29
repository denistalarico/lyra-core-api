import { Optional, NotFoundException } from '@nestjs/common';
import { PermissionScopeEvaluatorService } from '../services/permission-scope-evaluator.service';
import {
  CLIENT_AREA_EXPOSED_METADATA,
  clientAreaExposedModules,
} from '../../../common/client-area-bridge/client-area-bridge.registry';
import { projectAgencyPermissions } from '../../client-area/client-area-agency-permission-projection';
import type {
  ClientAreaContext,
  ClientAreaModuleKey,
} from '../../client-area/client-area.types';
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AuthenticatedRequest } from '../../auth/types/authenticated-request.type';
import { OperationalContextResolver } from '../../../common/context/operational-context.resolver';
import {
  ANY_PERMISSION_KEYS_METADATA,
  CLIENT_ACCESS_METADATA,
  CLIENT_PRODUCT_ACCESS_METADATA,
  DANGEROUS_ACTION_METADATA,
  PERMISSION_KEY_METADATA,
  PRODUCT_ENTITLEMENT_METADATA,
  RequireClientAccessOptions,
  RequireClientProductAccessOptions,
} from '../decorators/permissions.decorators';
import { PlatformPermissionService } from '../services/platform-permission.service';
import { PermissionContext } from '../types/permission-context.types';
import type { ProductKey } from '../../../common/context/request-context.interface';

/**
 * F2 — the only dangerous keys a module Manager of the Client Area may use.
 * Which rows they may delete (the company's own) is checked by the scope
 * adapter and the services.
 */
const CLIENT_AREA_MANAGER_DELETE_KEYS: ReadonlySet<string> = new Set([
  'social.planner.calendar.delete.owner_or_admin_explicit',
  'social.creative.content.delete.owner_or_admin_explicit',
]);

const CLIENT_PRODUCT_HEADER_KEYS = new Set<ProductKey>(['leadflow', 'social']);

/**
 * Enforces the permission/entitlement/client-access metadata declared via
 * {@link RequirePermission}, {@link RequireProductEntitlement},
 * {@link RequireClientAccess}, {@link RequireClientProductAccess} and
 * {@link DangerousAction}.
 *
 * This guard is additive: routes without any of these decorators are
 * allowed through unchanged, so existing controllers keep working until
 * they opt in.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly permissionService: PlatformPermissionService,
    private readonly operationalContextResolver: OperationalContextResolver,
    @Optional()
    private readonly clientAreaScopes?: PermissionScopeEvaluatorService,
  ) {}

  async canActivate(executionContext: ExecutionContext): Promise<boolean> {
    const request = executionContext
      .switchToHttp()
      .getRequest<AuthenticatedRequest>();
    const user = request.user;

    if (user?.surface === 'client_area')
      return this.authorizeClientArea(executionContext, request);

    const targets = [
      executionContext.getHandler(),
      executionContext.getClass(),
    ];

    const productKey = this.reflector.getAllAndOverride<string | undefined>(
      PRODUCT_ENTITLEMENT_METADATA,
      targets,
    );

    const permissionKey = this.reflector.getAllAndOverride<string | undefined>(
      PERMISSION_KEY_METADATA,
      targets,
    );

    const anyPermissionKeys = this.reflector.getAllAndOverride<
      string[] | undefined
    >(ANY_PERMISSION_KEYS_METADATA, targets);

    const clientAccess = this.reflector.getAllAndOverride<
      RequireClientAccessOptions | undefined
    >(CLIENT_ACCESS_METADATA, targets);

    const clientProductAccess = this.reflector.getAllAndOverride<
      RequireClientProductAccessOptions | undefined
    >(CLIENT_PRODUCT_ACCESS_METADATA, targets);

    const isDangerous = this.reflector.getAllAndOverride<boolean | undefined>(
      DANGEROUS_ACTION_METADATA,
      targets,
    );

    const hasPermissionRequirements =
      Boolean(productKey) ||
      Boolean(permissionKey) ||
      Boolean(anyPermissionKeys?.length) ||
      Boolean(clientAccess) ||
      Boolean(clientProductAccess) ||
      Boolean(isDangerous);

    if (!hasPermissionRequirements) {
      return true;
    }

    if (!user?.sub || !user.tenantId) {
      throw new UnauthorizedException(
        'Authenticated user context is required.',
      );
    }

    const context: PermissionContext = {
      tenantId: user.tenantId,
      workspaceId: user.workspaceId,
      userId: user.sub,
      role: user.role,
    };
    // Product/module levels for the services (RequestContext.moduleAccess);
    // the permission service resolves them for its own checks (cached).
    request.moduleAccess = await this.permissionService.getModuleAccess(context);

    request.managedContext ??= await this.operationalContextResolver.resolve({
      request,
      tenantId: user.tenantId,
      workspaceId: user.workspaceId,
    });

    const managedContext = request.managedContext;
    let clientProductAccessSatisfied = false;
    const requestedProduct =
      productKey ??
      clientProductAccess?.productKey ??
      (managedContext?.operatingMode === 'client'
        ? managedContext.productKey
        : undefined);
    if (requestedProduct && request.moduleAccess?.[requestedProduct] === null) {
      throw new ForbiddenException('You do not have access to this product.');
    }

    // The client id in `managedContext` was requested through a browser header;
    // the managed tenant was resolved from the agency's client directory. The
    // resolver proves that the client belongs to this tenant/workspace and is
    // active, but it does not know whether *this user* may operate this product.
    // Every client-mode LeadFlow/Social request must additionally pass the same
    // entitlement + explicit access check used by canAccessClientProduct.
    if (
      managedContext &&
      managedContext.operatingMode === 'client' &&
      managedContext.clientId &&
      CLIENT_PRODUCT_HEADER_KEYS.has(managedContext.productKey)
    ) {
      // A product header is a request, not authority. It must name the same
      // product as the guarded route; otherwise a LeadFlow entitlement could
      // be used to enter a Social handler (or vice versa) while preserving the
      // selected client's id in the resolved context.
      if (productKey && managedContext.productKey !== productKey) {
        throw new ForbiddenException(
          `The requested context does not belong to the "${productKey}" product.`,
        );
      }

      const allowedManagedContext =
        await this.permissionService.canAccessClientProduct({
          ...context,
          clientId: managedContext.clientId,
          productKey: managedContext.productKey,
        });

      if (!allowedManagedContext) {
        await this.permissionService.auditPermissionDecision({
          tenantId: context.tenantId,
          workspaceId: context.workspaceId ?? null,
          actorUserId: context.userId,
          action: 'access_denied',
          permissionKey: `managed_context:${managedContext.productKey}`,
          resourceType: 'agency_client',
          resourceId: managedContext.clientId,
          riskLevel: 'high',
        });

        throw new ForbiddenException(
          `You do not have access to the "${managedContext.productKey}" product for this client.`,
        );
      }

      clientProductAccessSatisfied = true;
    }

    const scopeRequest = {
      method: request.method,
      routePath: request.route?.path ?? null,
      params: request.params,
      query: request.query,
      body: request.body,
    };

    if (productKey) {
      // Agency and managed-client subscriptions are deliberately independent.
      // In client mode the check above proved the selected managed tenant owns
      // this product; requiring the agency tenant to own it as well would make
      // a client-only Social/LeadFlow subscription unusable. Agency mode still
      // uses the agency tenant entitlement exactly as before.
      const allowed = clientProductAccessSatisfied
        ? true
        : await this.permissionService.canAccessProduct(context, productKey);

      if (!allowed) {
        throw new ForbiddenException(
          `Product "${productKey}" is not enabled for this tenant.`,
        );
      }
    }

    if (permissionKey) {
      await this.permissionService.assertCan(
        context,
        permissionKey,
        scopeRequest,
      );
    }

    if (anyPermissionKeys?.length) {
      await this.permissionService.assertAny(
        context,
        anyPermissionKeys,
        scopeRequest,
      );
    }

    if (clientAccess) {
      const clientId = String(request.params[clientAccess.param ?? 'clientId']);
      const allowed = await this.permissionService.canAccessClient({
        ...context,
        clientId,
        requiredLevel: clientAccess.level,
      });

      if (!allowed) {
        throw new ForbiddenException('You do not have access to this client.');
      }
    }

    if (clientProductAccess) {
      const clientId = String(
        request.params[clientProductAccess.param ?? 'clientId'],
      );
      const allowed = await this.permissionService.canAccessClientProduct({
        ...context,
        clientId,
        productKey: clientProductAccess.productKey,
        requiredRole: clientProductAccess.role,
      });

      if (!allowed) {
        throw new ForbiddenException(
          `You do not have access to the "${clientProductAccess.productKey}" product for this client.`,
        );
      }
    }

    if (isDangerous) {
      await this.permissionService.auditPermissionDecision({
        tenantId: context.tenantId,
        workspaceId: context.workspaceId ?? null,
        actorUserId: context.userId,
        action: 'dangerous_action_executed',
        permissionKey: permissionKey ?? anyPermissionKeys?.join('|') ?? null,
        riskLevel: permissionKey
          ? this.permissionService.isDangerousAction(permissionKey)
            ? 'critical'
            : null
          : anyPermissionKeys?.some((key) =>
                this.permissionService.isDangerousAction(key),
              )
            ? 'critical'
            : null,
        resourceType: request.route?.path,
      });
    }

    return true;
  }
  private async authorizeClientArea(
    execution: ExecutionContext,
    request: AuthenticatedRequest,
  ): Promise<boolean> {
    const { clientAreaContext: context, clientAreaModule } =
      request as AuthenticatedRequest & {
        clientAreaContext?: ClientAreaContext;
        clientAreaModule?: ClientAreaModuleKey;
      };
    // CA-AN1: the Bridge already chose the module among the exposed ones; the
    // guard uses that choice and never re-picks. A single-module route needs
    // no choice.
    const exposed = clientAreaExposedModules(
      this.reflector.get<unknown>(
        CLIENT_AREA_EXPOSED_METADATA,
        execution.getHandler(),
      ),
    );
    const module =
      clientAreaModule && exposed.includes(clientAreaModule)
        ? clientAreaModule
        : exposed.length === 1
          ? exposed[0]
          : undefined;
    const targets = [execution.getHandler(), execution.getClass()];
    const required = this.reflector.getAllAndOverride<string | undefined>(
      PERMISSION_KEY_METADATA,
      targets,
    );
    const any = this.reflector.getAllAndOverride<string[] | undefined>(
      ANY_PERMISSION_KEYS_METADATA,
      targets,
    );
    const dangerous = Boolean(
      this.reflector.getAllAndOverride<boolean>(
        DANGEROUS_ACTION_METADATA,
        targets,
      ),
    );
    // A Danger Zone action reaches the Client Area only for the company's
    // Owner (decision of 2026-10-23, IX3), with the same audit as the Agency
    // path; every other account role is refused before any grant is read.
    // F2: the one exception is a module Manager deleting in the Planner and
    // the Library, by the explicit key list above.
    // Which dangerous routes are exposed at all is pinned by CA7.
    const managerDelete =
      Boolean(module) &&
      context?.memberAccess?.[module!]?.level === 'manager' &&
      Boolean(required && CLIENT_AREA_MANAGER_DELETE_KEYS.has(required)) &&
      !any?.length;
    if (
      !context ||
      !module ||
      !this.clientAreaScopes ||
      !context.memberAccess?.[module]?.available ||
      (dangerous && context.accountRole !== 'client_owner' && !managerDelete) ||
      (!required && !any?.length)
    )
      throw new ForbiddenException('Client Area action is not allowed.');
    const clientAccess =
      this.reflector.getAllAndOverride<RequireClientAccessOptions>(
        CLIENT_ACCESS_METADATA,
        targets,
      );
    const productAccess =
      this.reflector.getAllAndOverride<RequireClientProductAccessOptions>(
        CLIENT_PRODUCT_ACCESS_METADATA,
        targets,
      );
    for (const access of [clientAccess, productAccess])
      if (
        access &&
        request.params[access.param ?? 'clientId'] !== context.agencyClientId
      )
        throw new NotFoundException('Resource is not available.');
    if (
      productAccess &&
      productAccess.productKey !== request.managedContext?.productKey
    )
      throw new ForbiddenException();
    const grants = projectAgencyPermissions(
      module,
      context.memberAccess[module].level,
      context.accountRole,
      context.responsibilities,
    ).filter((grant) => grant.methods.includes(request.method));
    const route = request.route as { path?: string } | undefined;
    const scopeRequest = {
      method: request.method,
      routePath: route?.path ?? null,
      params: request.params,
      query: request.query,
      body: request.body as Record<string, unknown> | null,
    };
    const check = async (keys: string[]) => {
      const matches = grants.filter((grant) => keys.includes(grant.key));
      if (!matches.length)
        throw new ForbiddenException('Insufficient module level.');
      let denied: NotFoundException | undefined;
      for (const grant of matches) {
        if (
          (grant.cost === 'ai' && !context.allowAiCostActions) ||
          (grant.cost === 'media' && !context.allowMediaSpendActions)
        )
          throw new ForbiddenException({
            code: 'client_area_cost_action_disabled',
            message: 'Cost actions are disabled.',
          });
        try {
          await this.clientAreaScopes!.assertClientAreaScope(
            context,
            module,
            grant.key,
            scopeRequest,
            grant.scope === 'created_by_me',
          );
          return;
        } catch (error) {
          if (!(error instanceof NotFoundException)) throw error;
          denied = error;
        }
      }
      throw denied ?? new NotFoundException();
    };
    if (required) await check([required]);
    if (any?.length) await check(any);
    if (dangerous) {
      await this.permissionService.auditPermissionDecision({
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
        actorUserId: context.userId,
        action: 'dangerous_action_executed',
        permissionKey: required ?? any?.join('|') ?? null,
        riskLevel: 'critical',
        resourceType: route?.path,
      });
    }
    return true;
  }
}

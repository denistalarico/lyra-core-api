import { ForbiddenException } from '@nestjs/common';

/**
 * CA-AN1 — who is asking, for the private Client Area dashboards (D-AN-14) and
 * the agency-owned rows, in both LeadFlow and Social. `clientAreaUserId`
 * is the Client Area principal (null for the Agency, including the agency
 * self-context): it sees the shared rows plus its own private ones; the
 * Agency sees shared rows only.
 */
export type AnalyticsDashboardPrincipal = { clientAreaUserId: string | null };
export const AGENCY_DASHBOARD_PRINCIPAL: AnalyticsDashboardPrincipal = {
  clientAreaUserId: null,
};

/** The principal of a request: the Client Area user when the Bridge set one. */
export function analyticsDashboardPrincipal(request: {
  clientAreaContext?: { userId: string };
}): AnalyticsDashboardPrincipal {
  return { clientAreaUserId: request.clientAreaContext?.userId ?? null };
}

/**
 * D-AR-11 — a Client Area principal changes (and deletes) only the rows it
 * created. Every other row is the agency's or someone else's. The Agency is
 * never limited here.
 */
export function assertClientAreaMayChange(
  row: { clientAreaOwnerUserId: string | null },
  principal: AnalyticsDashboardPrincipal,
): void {
  if (!principal.clientAreaUserId) return;
  if (row.clientAreaOwnerUserId === principal.clientAreaUserId) return;
  throw new ForbiddenException({
    code: 'analytics_dashboard_agency_owned',
    message: 'Este dashboard é editado pela agência.',
  });
}

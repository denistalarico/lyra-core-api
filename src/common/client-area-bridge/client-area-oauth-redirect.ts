/** Navigation only. OAuth authority remains the hashed, single-use domain state. */
export function clientAreaOAuthRedirect(
  target: string,
  metadata: Record<string, unknown> | null | undefined,
) {
  const binding = metadata?.clientAreaBinding;
  if (!binding || typeof binding !== 'object') return target;
  const company = (binding as Record<string, unknown>).companyContextId;
  if (typeof company !== 'string' || !/^[a-f0-9-]{36}$/i.test(company))
    return target;
  const url = new URL(target);
  // 2026-12-05: Inbox channels live in LeadFlow › Apps e integrações; the
  // Social connections in the Social tab (`settings/integrations` → it).
  const inbox =
    (binding as Record<string, unknown>).module === 'leadflow_inbox';
  url.pathname = `/client-area/c/${company}/settings/${inbox ? 'apps' : 'integrations'}`;
  return url.toString();
}

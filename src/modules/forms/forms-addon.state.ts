import type { DataSource } from 'typeorm';
import { AgencyWorkspaceAppsSettingsEntity } from '../agency/entities/agency-settings.entities';

export const FORMS_APP_KEY = 'forms';

/**
 * Whether the Forms add-on is on in a workspace's saved apps. Forms is not a
 * default app key, so a workspace without a saved entry has it off.
 */
export function isFormsAddonOn(
  apps: Array<Record<string, unknown>> | null | undefined,
): boolean {
  return (apps ?? []).some(
    (app) => app.appKey === FORMS_APP_KEY && app.enabled === true,
  );
}

/**
 * Read-only check for modules that cannot depend on FormsModule (the Inbox
 * runtime decides whether an agent may offer a form).
 */
export async function readFormsAddonEnabled(
  dataSource: DataSource,
  scope: { tenantId: string; workspaceId: string },
): Promise<boolean> {
  const row = await dataSource
    .getRepository(AgencyWorkspaceAppsSettingsEntity)
    .findOne({
      where: { tenantId: scope.tenantId, workspaceId: scope.workspaceId },
    });
  return isFormsAddonOn(row?.apps);
}

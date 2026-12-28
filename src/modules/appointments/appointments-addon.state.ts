import { IsNull, type EntityManager } from 'typeorm';
import { LeadFlowClientSettingsEntity } from '../leadflow-settings/entities/leadflow-client-settings.entity';
import { LeadFlowSettingsContextType } from '../leadflow-settings/enums/leadflow-settings-context-type.enum';

export type AppointmentsAddonScope = {
  tenantId: string;
  workspaceId: string;
  agencyClientId?: string | null;
  /** Absent with no client: the Agency's own context. */
  companyContextId?: string | null;
};

/**
 * The Agendamentos add-on (F1/D9) of one context: its own LeadFlow settings row.
 * A context that was never configured has no add-on to turn off and keeps what
 * it had; a configured one is on only when it says so (migration 1807400000000
 * wrote `true` into every row that existed before the add-on).
 */
export async function readAppointmentsAddonEnabled(
  manager: EntityManager,
  scope: AppointmentsAddonScope,
): Promise<boolean> {
  const owner = { tenantId: scope.tenantId, workspaceId: scope.workspaceId };
  const settings = await manager
    .getRepository(LeadFlowClientSettingsEntity)
    .findOne({
      where: scope.agencyClientId
        ? {
            ...owner,
            contextType: LeadFlowSettingsContextType.Client,
            agencyClientId: scope.agencyClientId,
            companyContextId: scope.companyContextId ?? IsNull(),
          }
        : {
            ...owner,
            contextType: LeadFlowSettingsContextType.Agency,
            agencyClientId: IsNull(),
          },
    });
  return !settings || settings.enabledApps?.appointments?.enabled === true;
}

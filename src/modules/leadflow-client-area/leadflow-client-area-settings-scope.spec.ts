import type { DataSource } from 'typeorm';
import { ClientAreaBridgeRegistry } from '../../common/client-area-bridge/client-area-bridge.registry';
import type { ClientAreaContext } from '../client-area/client-area.types';
import { projectAgencyPermissions } from '../client-area/client-area-agency-permission-projection';
import { LeadFlowClientAreaScopeService } from './leadflow-client-area-scope.service';

/** 2026-12-05 — "Seu agente" / "Apps e integrações" for the company's Agents Manager. */
describe('LeadFlow settings on the Client Area bridge', () => {
  const service = new LeadFlowClientAreaScopeService(
    { query: jest.fn() } as unknown as DataSource,
    new ClientAreaBridgeRegistry(),
  );
  const context = (level: 'viewer' | 'operator' | 'manager') =>
    ({
      tenantId: 'tenant',
      workspaceId: 'workspace',
      agencyClientId: 'agency-client',
      companyContextId: 'company',
      userId: 'user',
      memberAccess: { leadflow_agents: { available: true, level } },
    }) as unknown as ClientAreaContext;
  const settings = '/api/leadflow/clients/:agencyClientId/settings';

  it('admits the Manager on the company settings row and swaps the company id for its Agency Client', () => {
    const params = { agencyClientId: 'company' };
    expect(
      service.resolveSettings(context('manager'), {
        method: 'PATCH',
        routePath: settings,
        params,
      }),
    ).toMatchObject({
      agencyClientId: 'agency-client',
      companyContextId: 'company',
    });
    expect(params.agencyClientId).toBe('agency-client');
  });

  it('refuses other levels, other companies and the agency settings', () => {
    expect(
      service.resolveSettings(context('operator'), {
        method: 'GET',
        routePath: settings,
        params: { agencyClientId: 'company' },
      }),
    ).toBeNull();
    expect(
      service.resolveSettings(context('manager'), {
        method: 'GET',
        routePath: settings,
        params: { agencyClientId: 'another-company' },
      }),
    ).toBeNull();
    expect(
      service.resolveSettings(context('manager'), {
        method: 'GET',
        routePath: '/api/leadflow/agency/settings',
        params: {},
      }),
    ).toBeNull();
    expect(
      service.resolveSettings(context('manager'), {
        method: 'DELETE',
        routePath: settings,
        params: { agencyClientId: 'company' },
      }),
    ).toBeNull();
  });

  it('projects the settings keys only to the Agents Manager', () => {
    const keys = (level: 'viewer' | 'operator' | 'manager') =>
      projectAgencyPermissions('leadflow_agents', level).map(
        (grant) => grant.key,
      );
    expect(keys('manager')).toEqual(
      expect.arrayContaining([
        'leadflow.settings.general.view.admin',
        'leadflow.settings.general.update.admin',
      ]),
    );
    expect(keys('operator')).not.toContain(
      'leadflow.settings.general.view.admin',
    );
    expect(keys('manager')).not.toContain(
      'leadflow.settings.danger_zone.manage.owner_only',
    );
  });
});

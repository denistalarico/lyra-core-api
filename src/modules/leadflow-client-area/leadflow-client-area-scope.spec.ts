import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { ClientAreaBridgeRegistry } from '../../common/client-area-bridge/client-area-bridge.registry';
import { projectAgencyPermissions } from '../client-area/client-area-agency-permission-projection';
import type { ClientAreaContext } from '../client-area/client-area.types';
import { LeadFlowClientAreaScopeService } from './leadflow-client-area-scope.service';

const tenantId = randomUUID(),
  workspaceId = randomUUID(),
  agencyClientId = randomUUID(),
  companyContextId = randomUUID(),
  userId = randomUUID(),
  id = randomUUID();
const context = {
  tenantId,
  workspaceId,
  agencyClientId,
  companyContextId,
  userId,
  memberAccess: {
    leadflow_inbox: { available: true, level: 'operator' },
    leadflow_crm: { available: true, level: 'operator' },
  },
} as unknown as ClientAreaContext;
describe('CA11 closed scope adapter', () => {
  const row = {
    id,
    client: agencyClientId,
    company: companyContextId,
    creator: userId,
    parent: null,
    channel: null,
  };
  const setup = () => {
    const query = jest
      .fn<Promise<Record<string, unknown>[]>, [string, unknown[]]>()
      .mockResolvedValue([row]);
    const registry = new ClientAreaBridgeRegistry();
    const service = new LeadFlowClientAreaScopeService(
      { query } as unknown as DataSource,
      registry,
    );
    service.onModuleInit();
    return { query, registry, service };
  };
  it.each([
    ['GET', '/leadflow/agents/:id/flow-test'],
    ['POST', '/leadflow/agents/:id/flow-test/message'],
    ['POST', '/leadflow/agents/:id/flow-test/paths'],
    ['GET', '/leadflow/agents/:id/flow-test/paths/:runId'],
  ])(
    'restricts %s %s to the company Owner and the company agent',
    async (method, routePath) => {
      const { service, query } = setup();
      const key = 'leadflow.agents.runtime.preview.admin';
      const owner = {
        ...context,
        accountRole: 'client_owner',
        memberAccess: {
          leadflow_agents: { available: true, level: 'manager' },
        },
      } as ClientAreaContext;
      const request = { method, routePath, params: { id } };
      expect(
        projectAgencyPermissions('leadflow_agents', 'manager', 'client_owner'),
      ).toContainEqual(
        expect.objectContaining({
          key,
          methods: expect.arrayContaining([method]),
        }),
      );
      expect(
        projectAgencyPermissions('leadflow_agents', 'manager', 'client_member'),
      ).not.toContainEqual(expect.objectContaining({ key }));
      await expect(
        service.resolve('leadflow_agents', owner, key, request),
      ).resolves.not.toBeNull();
      expect(query).toHaveBeenCalledWith(expect.any(String), [
        tenantId,
        workspaceId,
        agencyClientId,
        companyContextId,
        id,
      ]);
      query.mockResolvedValue([{ ...row, company: randomUUID() }]);
      await expect(
        service.resolve('leadflow_agents', owner, key, request),
      ).resolves.toBeNull();
    },
  );

  it('refuses to compile or expose the simulation prompt from the Client Area', async () => {
    const { service, query } = setup();
    const request = {
      method: 'POST',
      routePath: '/leadflow/agents/:id/flow-test/message',
      params: { id },
      body: {
        messages: [{ from: 'lead', text: 'Quero uma pizza' }],
        includePrompt: true,
      },
    };
    await expect(
      service.resolve('leadflow_agents', context, '', request),
    ).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
  it('registers all four product resolvers and never resolves unknown/admin/automation routes', async () => {
    const { registry, query } = setup();
    for (const routePath of [
      '/inbox/admin/outbox',
      '/leadflow/automations',
      '/inbox/channels/:id/disconnect',
    ])
      expect(
        await registry.resolveScope('leadflow_inbox', context, '', {
          method: 'POST',
          routePath,
          body: {},
        }),
      ).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
  it('proves the real company tuple even for another company of the same client', async () => {
    const { service, query } = setup();
    query.mockResolvedValue([{ ...row, company: randomUUID() }]);
    expect(
      await service.resolve('leadflow_crm', context, '', {
        method: 'GET',
        routePath: '/crm/opportunities/:id',
        params: { id },
      }),
    ).toBeNull();
  });
  it('binds Inbox own scope to the assignee and only permits assuming an unassigned conversation', async () => {
    const { service, query } = setup();
    query.mockResolvedValue([{ ...row, creator: randomUUID() }]);
    expect(
      await service.resolve('leadflow_inbox', context, '', {
        method: 'POST',
        routePath: '/inbox/conversations/:id/close',
        params: { id },
        body: {},
      }),
    ).toBeNull();
    query.mockResolvedValue([{ ...row, creator: null }]);
    expect(
      await service.resolve('leadflow_inbox', context, '', {
        method: 'POST',
        routePath: '/inbox/conversations/:id/assume',
        params: { id },
        body: {},
      }),
    ).toMatchObject({ createdById: userId });
  });
  it('opens "not spam" to whoever could hand the conversation back to the agent', async () => {
    const { service, query } = setup();
    const notSpam = (level: 'manager' | 'operator' | 'viewer') =>
      service.resolve(
        'leadflow_inbox',
        {
          ...context,
          memberAccess: { leadflow_inbox: { available: true, level } },
        } as unknown as ClientAreaContext,
        '',
        {
          method: 'POST',
          routePath: '/inbox/conversations/:id/not-spam',
          params: { id },
          body: {},
        },
      );
    query.mockResolvedValue([{ ...row, creator: null }]);
    expect(await notSpam('manager')).not.toBeNull();
    expect(await notSpam('operator')).toBeNull();
    query.mockResolvedValue([row]);
    expect(await notSpam('operator')).toMatchObject({ createdById: userId });
    expect(await notSpam('viewer')).toBeNull();
    query.mockResolvedValue([{ ...row, company: randomUUID() }]);
    expect(await notSpam('manager')).toBeNull();
  });
  it('rejects forged authors, internal metadata and foreign relational rows before commands', async () => {
    const { service } = setup();
    for (const body of [
      { senderUserId: userId },
      { metadata: { clientId: agencyClientId } },
      { direction: 'outbound', content: 'send' },
    ])
      expect(
        await service.resolve('leadflow_inbox', context, '', {
          method: 'POST',
          routePath: '/inbox/conversations/:id/messages',
          params: { id },
          body,
        }),
      ).toBeNull();
  });
  it('does not reinterpret a contact employer as company ownership', async () => {
    const { service, query } = setup();
    query.mockResolvedValue([]);
    expect(
      await service.resolve('leadflow_crm', context, '', {
        method: 'POST',
        routePath: '/crm/opportunities',
        body: { title: 'a', contactId: id },
      }),
    ).toBeNull();
    expect(query.mock.calls[0][0]).toContain('leadflow_contact_companies');
  });
  it.each(['/crm/opportunity-fields', '/crm/fulfillment-statuses'])(
    'binds %s to company settings',
    async (routePath) => {
      const { service, query } = setup();
      query.mockResolvedValue([{ mode: 'company-mode' }]);
      const request = {
        method: 'GET',
        routePath,
        query: { businessMode: 'foreign-mode' },
      };
      expect(
        await service.resolve('leadflow_crm', context, '', request),
      ).toBeNull();
      request.query.businessMode = 'company-mode';
      expect(
        await service.resolve('leadflow_crm', context, '', request),
      ).not.toBeNull();
      expect(query.mock.calls[0][1]).toEqual([
        tenantId,
        workspaceId,
        agencyClientId,
        companyContextId,
      ]);
    },
  );
  it.each(['handoffPolicy', 'crmPolicy'] as const)(
    'rejects a stage from another own pipeline in %s',
    async (policyName) => {
      const { service, query } = setup();
      const pipelineId = randomUUID(),
        stageId = randomUUID();
      query.mockImplementation((_sql: string, values: unknown[]) =>
        Promise.resolve([
          {
            ...row,
            id: values[4],
            parent: randomUUID(),
          },
        ]),
      );
      const policy =
        policyName === 'handoffPolicy'
          ? { targetPipelineId: pipelineId, targetStageId: stageId }
          : { pipelineRef: { pipelineId, stageId } };
      const managerContext = {
        ...context,
        memberAccess: {
          leadflow_agents: { available: true, level: 'manager' },
        },
      } as unknown as ClientAreaContext;
      expect(
        await service.resolve('leadflow_agents', managerContext, '', {
          method: 'PATCH',
          routePath: '/leadflow/agents/:id',
          params: { id },
          body: { [policyName]: policy },
        }),
      ).toBeNull();
    },
  );
  it('validates an omitted handoff stage retained by PATCH against a changed pipeline', async () => {
    const { service, query } = setup();
    const oldPipeline = randomUUID(),
      newPipeline = randomUUID(),
      stageId = randomUUID();
    query.mockImplementation((_sql: string, values: unknown[]) =>
      Promise.resolve([
        values[4] === id
          ? {
              ...row,
              handoff: {
                targetPipelineId: oldPipeline,
                targetStageId: stageId,
              },
            }
          : { ...row, id: values[4], parent: oldPipeline },
      ]),
    );
    const managerContext = {
      ...context,
      memberAccess: { leadflow_agents: { available: true, level: 'manager' } },
    } as unknown as ClientAreaContext;
    expect(
      await service.resolve('leadflow_agents', managerContext, '', {
        method: 'PATCH',
        routePath: '/leadflow/agents/:id',
        params: { id },
        body: { handoffPolicy: { targetPipelineId: newPipeline } },
      }),
    ).toBeNull();
    expect(
      await service.resolve('leadflow_agents', managerContext, '', {
        method: 'PATCH',
        routePath: '/leadflow/agents/:id',
        params: { id },
        body: { handoffPolicy: { targetPipelineId: oldPipeline } },
      }),
    ).not.toBeNull();
  });
  it('accepts the Agency DTO shape and proves the references it adds', async () => {
    const { service, query } = setup();
    const patch = (body: Record<string, unknown>) =>
      service.resolve('leadflow_crm', context, '', {
        method: 'PATCH',
        routePath: '/crm/opportunities/:id',
        params: { id },
        body,
      });
    expect(
      await patch({ followMode: 'manual', metadata: { note: 'x' } }),
    ).not.toBeNull();
    const foreign = randomUUID();
    query.mockImplementation((_sql: string, values: unknown[]) =>
      Promise.resolve(values[4] === foreign ? [] : [row]),
    );
    expect(
      await service.resolve('leadflow_crm', context, '', {
        method: 'PATCH',
        routePath: '/crm/opportunities/:id/stage',
        params: { id },
        body: { stageId: id, beforeOpportunityId: foreign },
      }),
    ).toBeNull();
    expect(
      await service.resolve('leadflow_crm', context, '', {
        method: 'PATCH',
        routePath: '/agency/contacts/leadflow/company-contacts/:contactId',
        params: { contactId: id },
        body: { companyContactId: foreign },
      }),
    ).toBeNull();
    const appointments = {
      ...context,
      memberAccess: {
        leadflow_appointments: { available: true, level: 'manager' },
      },
    } as unknown as ClientAreaContext;
    expect(
      await service.resolve('leadflow_appointments', appointments, '', {
        method: 'POST',
        routePath: '/leadflow/agenda/v1/appointments',
        body: { title: 'a', sourceLeadId: randomUUID() },
      }),
    ).toBeNull();
  });

  it('scopes fulfillment writes to the company and the CRM operator’s own opportunities', async () => {
    const { service, query } = setup();
    const patch = (level: 'viewer' | 'operator' | 'manager') =>
      service.resolve(
        'leadflow_crm',
        {
          ...context,
          memberAccess: {
            ...context.memberAccess!,
            leadflow_crm: { available: true, level },
          },
        },
        '',
        {
          method: 'PATCH',
          routePath: '/crm/opportunities/:id/fulfillment',
          params: { id },
          body: { status: 'preparing', expectedVersion: 1 },
        },
      );
    expect(await patch('viewer')).toBeNull();
    expect(await patch('operator')).toMatchObject({ createdById: userId });
    query.mockResolvedValue([{ ...row, creator: randomUUID() }]);
    expect(await patch('operator')).toBeNull();
    expect(await patch('manager')).not.toBeNull();
    query.mockResolvedValue([{ ...row, company: randomUUID() }]);
    expect(await patch('manager')).toBeNull();
  });

  it('keeps pipeline fulfillment configuration on the Agency surface', async () => {
    const { service } = setup();
    const manager: ClientAreaContext = {
      ...context,
      memberAccess: {
        ...context.memberAccess!,
        leadflow_crm: { available: true, level: 'manager' },
      },
    };
    const patch = (settings: Record<string, unknown>) =>
      service.resolve('leadflow_crm', manager, '', {
        method: 'PATCH',
        routePath: '/crm/pipelines/:id',
        params: { id },
        body: { settings },
      });
    expect(await patch({ fulfillmentTracking: { mode: 'off' } })).toBeNull();
    expect(await patch({ lossReasons: ['Preço'] })).not.toBeNull();
  });
  it('keeps agency handoff routes while proving that a new route points to a member', async () => {
    const { service, query } = setup();
    const agencyUser = randomUUID();
    const clientUser = randomUUID();
    const foreignPipeline = randomUUID();
    const route = (routeId: string, targetId: string) => ({
      id: routeId,
      description: 'falar sobre uma reclamação',
      targetType: 'user',
      targetId,
    });
    query.mockImplementation((sql: string, values: unknown[]) => {
      if (sql.includes('client_area_memberships'))
        return Promise.resolve(values[4] === clientUser ? [{ id: 'm' }] : []);
      if (values[4] === foreignPipeline) return Promise.resolve([]);
      return Promise.resolve([
        {
          ...row,
          id: values[4],
          handoff: { routes: [route('a', agencyUser)] },
        },
      ]);
    });
    const managerContext = {
      ...context,
      memberAccess: { leadflow_agents: { available: true, level: 'manager' } },
    } as unknown as ClientAreaContext;
    const patch = (body: Record<string, unknown>) =>
      service.resolve('leadflow_agents', managerContext, '', {
        method: 'PATCH',
        routePath: '/leadflow/agents/:id',
        params: { id },
        body,
      });
    // What the agency set stays as it is.
    expect(
      await patch({ handoffPolicy: { routes: [route('a', agencyUser)] } }),
    ).not.toBeNull();
    // A new route needs a member of this company.
    expect(
      await patch({ handoffPolicy: { routes: [route('b', clientUser)] } }),
    ).not.toBeNull();
    expect(
      await patch({ handoffPolicy: { routes: [route('b', randomUUID())] } }),
    ).toBeNull();
    // A new pipeline route must point to a pipeline of this company.
    const pipelineRoute = (targetId: string) => ({
      ...route('b', targetId),
      targetType: 'pipeline',
    });
    expect(
      await patch({
        handoffPolicy: { routes: [pipelineRoute(randomUUID())] },
      }),
    ).not.toBeNull();
    expect(
      await patch({
        handoffPolicy: { routes: [pipelineRoute(foreignPipeline)] },
      }),
    ).toBeNull();
    // Destinations that are neither a person nor a pipeline are refused.
    expect(
      await patch({
        handoffPolicy: {
          routes: [{ ...route('b', clientUser), targetType: 'sector' }],
        },
      }),
    ).toBeNull();
    expect(await patch({ handoffPolicy: { routes: 'x' } })).toBeNull();
  });
  it('keeps agency handoff targets and policy keys while proving new references', async () => {
    const { service, query } = setup();
    const agencyUser = randomUUID(),
      foreignChannel = randomUUID();
    query.mockImplementation((sql: string, values: unknown[]) => {
      if (sql.includes('client_area_memberships')) return Promise.resolve([]);
      if (values[4] === foreignChannel) return Promise.resolve([]);
      return Promise.resolve([
        { ...row, id: values[4], handoff: { targetUserIds: [agencyUser] } },
      ]);
    });
    const managerContext = {
      ...context,
      memberAccess: { leadflow_agents: { available: true, level: 'manager' } },
    } as unknown as ClientAreaContext;
    const patch = (body: Record<string, unknown>) =>
      service.resolve('leadflow_agents', managerContext, '', {
        method: 'PATCH',
        routePath: '/leadflow/agents/:id',
        params: { id },
        body,
      });
    expect(
      await patch({ handoffPolicy: { targetUserIds: [agencyUser] } }),
    ).not.toBeNull();
    expect(
      await patch({ handoffPolicy: { targetUserIds: [randomUUID()] } }),
    ).toBeNull();
    expect(
      await patch({
        channelPolicy: {
          allowedChannels: ['whatsapp'],
          activationPolicy: { version: 1, trigger: 'always' },
          channelActivationPolicies: { [id]: { trigger: 'always' } },
          futureKey: true,
        },
      }),
    ).not.toBeNull();
    expect(
      await patch({
        channelPolicy: {
          channelActivationPolicies: {
            [foreignChannel]: { trigger: 'always' },
          },
        },
      }),
    ).toBeNull();
  });
});

import { ForbiddenException } from '@nestjs/common';
import { LEADFLOW_AGENT_PRESETS } from '../catalog/agent-presets.catalog';
import { normalizeAgentAttendance } from '../catalog/agent-attendance.catalog';
import { LeadFlowAgentService } from './leadflow-agent.service';
import { LeadFlowAgentStatus } from '../enums/leadflow-agent-status.enum';
import { LeadFlowAgentType } from '../enums/leadflow-agent-type.enum';
import { LeadFlowAgentEntity } from '../entities';
import { LeadFlowClientSettingsEntity } from '../../leadflow-settings/entities';
import type { RequestContext } from '../../../common/context/request-context.interface';

const agency: RequestContext = {
  role: 'admin',
  tenantId: 'tenant',
  workspaceId: 'workspace',
  userId: 'agency-user',
  managedContext: {
    operatingMode: 'client',
    productKey: 'leadflow',
    clientId: 'client',
    companyContextId: 'company',
    managedTenantId: null,
  },
};
const client: RequestContext = {
  ...agency,
  role: 'client_area_actor',
  userId: 'client-user',
};
const flow = {
  version: 1,
  entryNodeId: 'end',
  nodes: [{ id: 'end', type: 'end', title: 'Encerrar' }],
};
const attendance = {
  version: 2,
  mode: 'flow',
  flow,
  instructions: 'Seja breve.',
};

function fixture(customBusinessMode = false) {
  const settings = {
    id: 'settings',
    tenantId: agency.tenantId,
    workspaceId: agency.workspaceId,
    agencyClientId: 'client',
    companyContextId: 'company',
    contextType: 'client',
    businessModeKey: customBusinessMode
      ? 'custom_business_mode'
      : 'restaurants_food',
    clientAttendanceLocked: false,
  };
  const row = {
    id: 'agent',
    status: LeadFlowAgentStatus.Draft,
    type: LeadFlowAgentType.Reception,
    behaviorConfig: { attendance },
    updatedAt: new Date('2026-12-15T00:00:00Z'),
    createdAt: new Date('2026-12-15T00:00:00Z'),
  };
  const manager = {
    findOne: jest.fn((entity: unknown) =>
      Promise.resolve(
        entity === LeadFlowClientSettingsEntity ? { ...settings } : { ...row },
      ),
    ),
    save: jest.fn((_entity, agent) =>
      Promise.resolve(Object.assign(row, agent)),
    ),
  };
  const agents = {
    create: jest.fn((agent) => agent),
    findOne: jest.fn(() => Promise.resolve({ ...row })),
    save: jest.fn((agent) => Promise.resolve(Object.assign(row, agent))),
    manager: {
      transaction: (run: (transaction: typeof manager) => Promise<unknown>) =>
        run(manager),
    },
  };
  const policy = jest.fn((_sql: string, [locked]: [boolean]) => {
    settings.clientAttendanceLocked = locked;
    return Promise.resolve([{ client_attendance_locked: locked }]);
  });
  const service = new LeadFlowAgentService(
    agents as never,
    {} as never,
    { find: jest.fn().mockResolvedValue([]) } as never,
    {
      findOne: jest.fn(() => Promise.resolve({ ...settings })),
      query: policy,
    } as never,
    {} as never,
    {} as never,
    {} as never,
    { isCustomBusinessMode: () => customBusinessMode } as never,
    {} as never,
    { can: jest.fn().mockResolvedValue(true) } as never,
    {} as never,
    {} as never,
  );
  return { service, row, settings, manager, agents, policy };
}

describe('company attendance access', () => {
  it('lets the agency lock attendance for the current company and rejects that command from a client', async () => {
    const { service, settings, policy } = fixture();
    await expect(
      service.setClientAttendanceAccess(client, true),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(policy).not.toHaveBeenCalled();
    await expect(
      service.setClientAttendanceAccess(agency, true),
    ).resolves.toEqual({ companyLocked: true });
    expect(policy).toHaveBeenCalledWith(expect.any(String), [
      true,
      settings.id,
      agency.tenantId,
      agency.workspaceId,
      'company',
    ]);
    await expect(service.getById(client, 'agent')).resolves.toMatchObject({
      attendanceAccess: { companyLocked: true, companyScoped: true },
    });
  });

  it('lets the Owner save the flow and refuses a Manager editing active flow or sending a flow in provision', async () => {
    const { service, manager, row } = fixture();
    const dto = { behaviorConfig: { attendance } };
    await expect(service.patch(client, 'agent', dto)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.provision(client, dto)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await service.patch(client, 'agent', dto, true);
    expect(manager.save.mock.calls[0]?.[0]).toBe(LeadFlowAgentEntity);
    expect(row.behaviorConfig.attendance).toEqual(attendance);
  });

  it('refuses a stale Owner save when the agency locked attendance during the request', async () => {
    const { service, settings, manager } = fixture();
    manager.findOne.mockImplementationOnce(() =>
      Promise.resolve({ ...settings, clientAttendanceLocked: true }),
    );
    await expect(
      service.patch(client, 'agent', { behaviorConfig: { attendance } }, true),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('preserves attendance when a locked Owner saves other profile fields', async () => {
    const { service, row, settings } = fixture();
    settings.clientAttendanceLocked = true;
    await expect(
      service.patch(client, 'agent', { behaviorConfig: { attendance } }, true),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await service.patch(
      client,
      'agent',
      { behaviorConfig: { formality: 'informal' } },
      true,
    );
    expect(row.behaviorConfig).toMatchObject({
      attendance,
      formality: 'informal',
    });
  });

  it('lets a Manager edit legacy text and keeps an inactive flow while changing instructions', async () => {
    const { service, row } = fixture();
    row.behaviorConfig = { attendance: { ...attendance, mode: 'text' } };
    await service.patch(client, 'agent', {
      behaviorConfig: {
        attendance: { version: 1, instructions: 'Nova regra.' },
      },
    });
    expect(row.behaviorConfig.attendance).toEqual({
      ...attendance,
      mode: 'text',
      instructions: 'Nova regra.',
    });
  });

  it('keeps the dormant flow when the Owner switches to Instruções without sending the graph again', async () => {
    const { service, row } = fixture();
    await service.patch(
      client,
      'agent',
      {
        behaviorConfig: {
          attendance: { mode: 'text', instructions: 'Seja breve.' },
        },
      },
      true,
    );
    expect(row.behaviorConfig.attendance).toEqual({
      ...attendance,
      mode: 'text',
    });
  });
});

describe('support settings preservation (AG9)', () => {
  const preserve = (
    service: unknown,
    agent: object,
    previous: unknown,
    input: unknown,
  ) =>
    (
      service as {
        preserveAttendanceFlow: (a: object, p: unknown, i: unknown) => void;
      }
    ).preserveAttendanceFlow(agent, previous, input);

  it('keeps the sensitive subjects when a screen that does not know them saves', () => {
    const { service } = fixture();
    const previous = {
      version: 2,
      support: { sensitiveTopics: ['refund'] },
    };
    const agent = {
      behaviorConfig: { attendance: { version: 1, instructions: 'Nova.' } },
    };
    preserve(service, agent, previous, { instructions: 'Nova.' });
    expect(agent.behaviorConfig.attendance).toMatchObject({
      instructions: 'Nova.',
      support: { sensitiveTopics: ['refund'] },
    });
  });

  it('lets the screen that sends them change or clear the list', () => {
    const { service } = fixture();
    const agent = {
      behaviorConfig: {
        attendance: { version: 2, support: { sensitiveTopics: [] } },
      },
    };
    preserve(
      service,
      agent,
      { version: 2, support: { sensitiveTopics: ['refund'] } },
      { support: { sensitiveTopics: [] } },
    );
    expect(agent.behaviorConfig.attendance).toMatchObject({
      support: { sensitiveTopics: [] },
    });
  });
});

describe('new agent flow materialization', () => {
  it.each([false, true])(
    'provisions Reception with an active checklist (custom Business Mode: %s)',
    async (customBusinessMode) => {
      const { service, agents } = fixture(customBusinessMode);
      await service.provision(agency, {
        name: 'Recepção',
        type: LeadFlowAgentType.Reception,
        behaviorConfig: { attendance: { instructions: 'Seja breve.' } },
      });
      expect(
        agents.save.mock.calls[0]?.[0].behaviorConfig.attendance,
      ).toMatchObject({
        mode: 'flow',
        instructions: 'Seja breve.',
        flow: { origin: 'checklist', entryNodeId: 'greet' },
      });
    },
  );

  const materialize = (service: unknown, agent: object, mode: string) =>
    (
      service as {
        materializeNewAgentFlow: (a: object, m: string) => boolean;
      }
    ).materializeNewAgentFlow(agent, mode);

  it('turns the flow on with the role checklist and keeps the other attendance fields', () => {
    const { service } = fixture();
    const agent = {
      type: LeadFlowAgentType.Qualifier,
      behaviorConfig: {
        attendance: { version: 1, instructions: 'Seja breve.' },
      },
    };
    expect(materialize(service, agent, 'agency_services')).toBe(true);
    expect(agent.behaviorConfig.attendance).toMatchObject({
      version: 2,
      mode: 'flow',
      instructions: 'Seja breve.',
      flow: { origin: 'checklist', entryNodeId: 'greet' },
    });
  });

  it('turns the sensitive support subjects on for a new Support agent only (AG9)', () => {
    const { service } = fixture();
    const support = {
      type: LeadFlowAgentType.Support,
      behaviorConfig: {},
    };
    expect(materialize(service, support, 'agency_services')).toBe(true);
    expect(support.behaviorConfig).toMatchObject({
      attendance: {
        mode: 'flow',
        support: {
          sensitiveTopics: ['billing', 'refund', 'cancellation', 'legal'],
        },
      },
    });
    // What the operator already chose is never overwritten.
    const chosen = {
      type: LeadFlowAgentType.Support,
      behaviorConfig: {
        attendance: { support: { sensitiveTopics: ['legal'] } },
      },
    };
    expect(materialize(service, chosen, 'agency_services')).toBe(true);
    expect(chosen.behaviorConfig.attendance).toMatchObject({
      support: { sensitiveTopics: ['legal'] },
    });
    // Another role gets no support settings.
    const sales = { type: LeadFlowAgentType.Sales, behaviorConfig: {} };
    expect(materialize(service, sales, 'agency_services')).toBe(true);
    expect(sales.behaviorConfig).not.toHaveProperty('attendance.support');
  });

  it('works for an agent with an empty behavior config', () => {
    const { service } = fixture();
    const agent = { type: LeadFlowAgentType.Custom, behaviorConfig: {} };
    expect(materialize(service, agent, 'agency_services')).toBe(true);
    expect(agent.behaviorConfig).toMatchObject({
      attendance: { mode: 'flow' },
    });
  });

  it('never overrides a preset that already chose a mode or a flow', () => {
    const { service } = fixture();
    const text = {
      type: LeadFlowAgentType.Reception,
      behaviorConfig: { attendance: { version: 2, mode: 'text' } },
    };
    expect(materialize(service, text, 'agency_services')).toBe(false);
    expect(text.behaviorConfig.attendance).toEqual({
      version: 2,
      mode: 'text',
    });
    const withFlow = {
      type: LeadFlowAgentType.Reception,
      behaviorConfig: { attendance },
    };
    expect(materialize(service, withFlow, 'restaurants_food')).toBe(false);
    expect(withFlow.behaviorConfig.attendance).toBe(attendance);
  });

  it('produces a valid attendance for every preset of every Business Mode', () => {
    const { service } = fixture();
    for (const preset of LEADFLOW_AGENT_PRESETS) {
      const agent = {
        type: preset.type,
        behaviorConfig: structuredClone(preset.behaviorConfig),
      };
      const changed = materialize(service, agent, preset.businessModeKey);
      if (!changed) continue;
      expect(() =>
        normalizeAgentAttendance(agent.behaviorConfig.attendance, {
          businessMode: preset.businessModeKey,
          requireCompleteFlow: true,
        }),
      ).not.toThrow();
    }
  });
});

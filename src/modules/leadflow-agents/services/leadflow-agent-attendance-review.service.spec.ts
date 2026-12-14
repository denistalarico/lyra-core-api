import { ConflictException } from '@nestjs/common';
import { LeadFlowSettingsContextType } from '../../leadflow-settings/enums/leadflow-settings-context-type.enum';
import { attendanceTextHash } from '../catalog/agent-attendance-review';
import { LeadFlowAgentService } from './leadflow-agent.service';

const ctx = {
  tenantId: 't',
  workspaceId: 'w',
  userId: 'u-1',
  role: 'admin',
  managedContext: {
    productKey: 'leadflow',
    operatingMode: 'client',
    clientId: 'c',
    companyContextId: 'cc',
    managedTenantId: null,
  },
};
const text = 'Seja breve.';

function harness() {
  const now = new Date('2026-12-14T00:00:00.000Z');
  const agent = {
    id: 'a-1',
    type: 'sales',
    status: 'draft',
    behaviorConfig: { attendance: { instructions: text } },
    metadata: { note: 'mantida' } as Record<string, unknown>,
    createdAt: now,
    updatedAt: now,
  };
  const agents = {
    findOne: jest.fn().mockResolvedValue(agent),
    save: jest.fn(),
  };
  const settings = {
    id: 's',
    tenantId: 't',
    workspaceId: 'w',
    contextType: LeadFlowSettingsContextType.Client,
    agencyClientId: 'c',
    companyContextId: 'cc',
    businessModeKey: 'services',
  };
  const service = new LeadFlowAgentService(
    agents as never,
    {} as never,
    { find: jest.fn().mockResolvedValue([]) } as never,
    { findOne: jest.fn().mockResolvedValue(settings) } as never,
    {} as never,
    {} as never,
    {} as never,
    { isCustomBusinessMode: jest.fn().mockReturnValue(false) } as never,
    {} as never,
    { can: jest.fn().mockResolvedValue(true) } as never,
    {} as never,
    {} as never,
  );
  return { service, agents, agent };
}

describe('LeadFlowAgentService.confirmAttendanceReview', () => {
  it('seals the saved text and keeps the rest of the metadata', async () => {
    const { service, agents, agent } = harness();
    const response = await service.confirmAttendanceReview(
      ctx as never,
      'a-1',
      attendanceTextHash(text),
    );

    expect(agents.save).toHaveBeenCalledTimes(1);
    expect(agent.metadata).toMatchObject({
      note: 'mantida',
      attendanceReview: { confirmedByUserId: 'u-1' },
    });
    expect(response.attendanceReview?.textHash).toBe(attendanceTextHash(text));
    expect(response.metadata).not.toHaveProperty('attendanceReview');
  });

  it('refuses the hash of a text that is not the saved one', async () => {
    const { service, agents } = harness();
    await expect(
      service.confirmAttendanceReview(
        ctx as never,
        'a-1',
        attendanceTextHash('outro'),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(agents.save).not.toHaveBeenCalled();
  });
});

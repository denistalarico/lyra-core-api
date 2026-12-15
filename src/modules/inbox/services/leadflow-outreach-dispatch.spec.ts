import {
  assertLeadFlowOutreachDispatchable,
  LEADFLOW_OUTREACH_BLOCKED,
} from './leadflow-outreach-dispatch';

describe('assertLeadFlowOutreachDispatchable', () => {
  const open = {
    status: 'open',
    ownershipState: 'ai_active',
    qualificationReason: null,
    metadata: {},
  };
  const dataSource = (...rows: unknown[]) => {
    const findOne = jest.fn();
    rows.forEach((row) => findOne.mockResolvedValueOnce(row));
    return {
      findOne,
      source: {
        transaction: (work: (manager: unknown) => unknown) =>
          work({ getRepository: () => ({ findOne }) }),
      } as never,
    };
  };
  const target = {
    tenantId: 't',
    workspaceId: 'w',
    conversationIds: ['c-1'],
    automated: true,
  };

  it('reads under a shared row lock and lets an open conversation through', async () => {
    const { source, findOne } = dataSource(open);
    await expect(
      assertLeadFlowOutreachDispatchable(source, target),
    ).resolves.toBeUndefined();
    expect(findOne).toHaveBeenCalledWith({
      where: { id: 'c-1', tenantId: 't', workspaceId: 'w' },
      lock: { mode: 'pessimistic_read' },
    });
  });

  it.each([
    ['a stop', { metadata: { leadflowOutreachStopped: {} } }],
    [
      'an opt-out',
      { metadata: { leadflowOutboundOptOut: { status: 'opted_out' } } },
    ],
    ['a flag as spam', { qualificationStatus: 'non_lead' }],
    ['the old block flag', { metadata: { blocked: true } }],
    ['a handoff', { ownershipState: 'handoff_requested' }],
    ['a close', { status: 'resolved' }],
  ])('blocks on %s', async (_label, change) => {
    const { source } = dataSource({ ...open, ...change });
    await expect(
      assertLeadFlowOutreachDispatchable(source, target),
    ).rejects.toThrow(LEADFLOW_OUTREACH_BLOCKED);
  });

  it('checks the conversation the cadence started in too', async () => {
    const { source } = dataSource(open, {
      ...open,
      metadata: { leadflowOutreachStopped: {} },
    });
    await expect(
      assertLeadFlowOutreachDispatchable(source, {
        ...target,
        conversationIds: ['sms', 'origin'],
      }),
    ).rejects.toThrow(LEADFLOW_OUTREACH_BLOCKED);
  });

  it('lets the person who took over send their pending step', async () => {
    const { source } = dataSource({ ...open, ownershipState: 'human_active' });
    await expect(
      assertLeadFlowOutreachDispatchable(source, {
        ...target,
        automated: false,
      }),
    ).resolves.toBeUndefined();
  });

  it('blocks a contact on the block list', async () => {
    const { source } = dataSource(
      { ...open, source: 'whatsapp', externalThreadId: '5511999999999' },
      { ignoredContacts: { 'whatsapp:5511999999999': {} } },
    );
    await expect(
      assertLeadFlowOutreachDispatchable(source, target),
    ).rejects.toThrow(LEADFLOW_OUTREACH_BLOCKED);
  });
});

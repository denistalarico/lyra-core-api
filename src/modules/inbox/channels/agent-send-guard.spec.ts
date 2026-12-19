import { agentSendBlocked } from './agent-send-guard';

const thread = (state: string, aiEnabled: boolean, version: number) => ({
  ownershipState: state,
  aiEnabled,
  ownershipVersion: version,
});

describe('agentSendBlocked', () => {
  it('lets the agent speak while it owns the thread at the decision version', () => {
    expect(
      agentSendBlocked(thread('ai_active', true, 3), { ownershipVersion: 3 }),
    ).toBe(false);
    expect(
      agentSendBlocked(thread('ai_active', true, 4), { ownershipVersion: 3 }),
    ).toBe(true);
    expect(
      agentSendBlocked(thread('ai_active', false, 3), { ownershipVersion: 3 }),
    ).toBe(true);
    expect(
      agentSendBlocked(thread('human_active', false, 3), {
        ownershipVersion: 3,
      }),
    ).toBe(true);
  });

  it('keeps a closed thread silent except for the goodbye at the closing version', () => {
    const closed = thread('closed', false, 4);
    expect(agentSendBlocked(closed, { ownershipVersion: 4 })).toBe(true);
    expect(
      agentSendBlocked(closed, { ownershipVersion: 4, farewell: true }),
    ).toBe(false);
    expect(
      agentSendBlocked(closed, { ownershipVersion: 3, farewell: true }),
    ).toBe(true);
    // The exception is only for a closed thread, never for a person's.
    expect(
      agentSendBlocked(thread('human_active', false, 4), {
        ownershipVersion: 4,
        farewell: true,
      }),
    ).toBe(true);
  });
});

import { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import type { AutomationEffectRequest } from './automation-executor.types';
import { MarkOpportunityLostExecutor } from './mark-opportunity-lost.executor';

describe('MarkOpportunityLostExecutor', () => {
  const findOne = jest.fn();
  const save = jest.fn();
  const exists = jest.fn();
  const record = jest.fn();
  const manager = {
    getRepository: (entity: unknown) =>
      entity === InboxConversationEntity ? { findOne, save } : { exists },
  };
  const executor = new MarkOpportunityLostExecutor(
    {
      transaction: (work: (value: unknown) => unknown) => work(manager),
    } as never,
    { recordNoResponseLossWithinTransaction: record } as never,
  );

  const request = (dryRun = false): AutomationEffectRequest => ({
    tenantId: 'tenant',
    workspaceId: 'workspace',
    automationId: 'automation',
    runId: 'timer',
    attemptNumber: 1,
    actionKey: 'mark_opportunity_lost',
    correlationId: 'timer',
    idempotencyKey: 'followup:exhausted:timer',
    actorRef: 'automation:automation',
    policyRef: 'followup:version',
    payload: {
      conversationId: 'conversation',
      opportunityId: 'card',
      baselineAt: '2026-07-26T12:00:00.000Z',
      sentAttempts: 1,
      dryRun,
    },
    revalidation: {
      contextSchemaVersion: 1,
      capturedAt: '2026-07-29T12:00:00.000Z',
      subjects: {},
      expectedVersion: 3,
    },
  });
  const conversation = (overrides = {}) => ({
    id: 'conversation',
    status: 'open',
    ownershipState: 'ai_active',
    ownershipVersion: 2,
    aiEnabled: true,
    ...overrides,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    findOne.mockResolvedValue(conversation());
    exists.mockResolvedValue(false);
    record.mockResolvedValue('marked');
  });

  it('closes the conversation with the card', async () => {
    const result = await executor.execute(request());

    expect(result).toMatchObject({
      status: 'confirmed',
      effectConfirmed: true,
    });
    expect(record).toHaveBeenCalledWith(
      manager,
      expect.anything(),
      expect.objectContaining({
        note: 'Sem resposta após 1 tentativa de follow-up.',
        apply: true,
      }),
    );
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'closed',
        ownershipState: 'closed',
        ownershipReason: 'no_response',
        aiEnabled: false,
      }),
    );
  });

  it('writes nothing in a dry run', async () => {
    record.mockResolvedValue('eligible');

    const result = await executor.execute(request(true));

    expect(result).toMatchObject({
      status: 'confirmed',
      effectConfirmed: false,
    });
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    [
      'conversation_not_waiting',
      () =>
        findOne.mockResolvedValue(
          conversation({ ownershipState: 'human_active' }),
        ),
    ],
    ['lead_replied', () => exists.mockResolvedValue(true)],
    ['opportunity_protected', () => record.mockResolvedValue('protected')],
  ])('refuses with %s', async (errorCode, arrange) => {
    arrange();

    const result = await executor.execute(request());

    expect(result).toMatchObject({ status: 'refused', errorCode });
    expect(save).not.toHaveBeenCalled();
  });
});

import { InboxConversationEventEntity } from '../entities/inbox-conversation-event.entity';
import {
  InboxAgentRuntimeService,
  resolveDecisionReviewOutcome,
  sameReviewActionKeys,
} from './inbox-agent-runtime.service';

describe('agent decision review outcomes', () => {
  const plan = [
    { key: 'stage', allowed: true },
    { key: 'summary', allowed: true },
    { key: 'invented-tag', allowed: false },
  ];

  it('distinguishes analysis-only, partial and complete action reviews', () => {
    expect(resolveDecisionReviewOutcome(plan, 'analysis', [])).toBe(
      'analysis_approved',
    );
    expect(resolveDecisionReviewOutcome(plan, 'actions', ['stage'])).toBe(
      'actions_partially_approved',
    );
    expect(
      resolveDecisionReviewOutcome(plan, 'actions', ['stage', 'summary']),
    ).toBe('actions_applied');
  });

  it('compares idempotent subsets independent of ordering and duplicates', () => {
    expect(
      sameReviewActionKeys(['summary', 'stage'], ['stage', 'summary']),
    ).toBe(true);
    expect(sameReviewActionKeys(['stage', 'stage'], ['stage'])).toBe(true);
    expect(sameReviewActionKeys(['stage'], [])).toBe(false);
  });

  it('audits an approved handoff like every other handoff request', async () => {
    const events: Array<Record<string, unknown>> = [];
    const manager = {
      getRepository: (entity: unknown) => ({
        findOne: () => Promise.resolve(null),
        save: (row: Record<string, unknown>) => {
          if (entity === InboxConversationEventEntity) events.push(row);
          return Promise.resolve(row);
        },
      }),
    };
    const conversation = {
      id: 'conversation-1',
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      opportunityId: null,
      ownershipVersion: 3,
    };
    const service = Object.create(
      InboxAgentRuntimeService.prototype,
    ) as unknown as {
      applyApprovedActions: (...args: unknown[]) => Promise<void>;
    };

    await service.applyApprovedActions(
      manager,
      { userId: 'user-1' },
      conversation,
      { id: 'decision-1' },
      [{ type: 'handoff', value: 'lead_asked_for_human' }],
    );

    expect(events).toEqual([
      expect.objectContaining({
        conversationId: 'conversation-1',
        eventType: 'ownership_request_handoff',
        actorUserId: 'user-1',
        payload: expect.objectContaining({
          previousVersion: 3,
          ownershipVersion: 4,
          decisionId: 'decision-1',
        }) as unknown,
      }),
    ]);
  });
});

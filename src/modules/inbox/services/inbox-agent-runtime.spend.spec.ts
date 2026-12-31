import { InboxProviderError } from '../runtime/inbox-runtime.contracts';
import { InboxAgentRuntimeService } from './inbox-agent-runtime.service';

/**
 * AI-ECO-E2 — a spend refusal stops the AI, not the attendance: the batch
 * closes and the conversation goes to a person, with no call to any provider.
 */
describe('inbox runtime when the spend gate refuses', () => {
  it('hands the conversation to a person, without retrying', async () => {
    const saved: Array<Record<string, unknown>> = [];
    const repository = {
      update: jest.fn(() => Promise.resolve()),
      save: jest.fn((row: Record<string, unknown>) => {
        saved.push(row);
        return Promise.resolve(row);
      }),
    };
    const requestHandoffIfAiOwner = jest.fn(() => Promise.resolve());
    const runtime = Object.assign(
      Object.create(InboxAgentRuntimeService.prototype) as object,
      {
        dataSource: {
          getRepository: () => repository,
          transaction: (body: (manager: unknown) => Promise<unknown>) =>
            body({ getRepository: () => repository }),
        },
        ownership: { requestHandoffIfAiOwner },
      },
    ) as unknown as {
      recordBatchFailure: (
        batch: unknown,
        error: unknown,
        version: number,
      ) => Promise<void>;
    };

    await runtime.recordBatchFailure(
      {
        id: 'batch',
        tenantId: 't',
        workspaceId: 'w',
        conversationId: 'c',
        attemptCount: 1,
      },
      // What the provider throws for any refused budget.
      new InboxProviderError('provider_budget_exhausted', false),
      3,
    );

    expect(requestHandoffIfAiOwner).toHaveBeenCalledWith(
      { tenantId: 't', workspaceId: 'w' },
      'c',
      'agent_decision_failed:provider_budget_exhausted',
      3,
    );
    expect(saved.map((row) => row.eventType ?? row.eventName)).toEqual([
      'agent_decision_failed',
      'leadflow.inbox.agent_decision.failed',
    ]);
  });
});

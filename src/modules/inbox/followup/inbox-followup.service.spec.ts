import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import { LeadFlowAgentEntity } from '../../leadflow-agents/entities/leadflow-agent.entity';
import { InboxChannelEntity } from '../entities/inbox-channel.entity';
import { InboxConversationEntity } from '../entities/inbox-conversation.entity';
import { InboxMessageEntity } from '../entities/inbox-message.entity';
import { InboxFollowupService } from './inbox-followup.service';

describe('InboxFollowupService assisted send', () => {
  const sendFollowUpText = jest.fn();
  const pending = {
    stepKey: 'd3',
    result: 'manual_pending',
    channel: 'instagram_direct',
    at: new Date().toISOString(),
    runId: 'timer-d3',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  };
  let attempts: Array<Record<string, unknown>> = [];
  const run = async ({
    conversation = {},
    card = {},
    agent = null as unknown,
    replay = null as unknown,
    send = () => Promise.resolve({ message: { id: 'm', status: 'sent' } }),
    idempotencyKey = 'followup-key-1',
    keep = false,
  } = {}) => {
    if (!keep) attempts = [pending];
    sendFollowUpText.mockReset().mockImplementation(send);
    let message = replay;
    const repositories = new Map<unknown, unknown>([
      [
        InboxConversationEntity,
        {
          findOne: () => ({
            id: 'c-1',
            tenantId: 't',
            workspaceId: 'w',
            channelId: 'ch',
            opportunityId: 'o-1',
            assignedAgentId: 'agent-1',
            scopeKind: 'agency',
            agencyClientId: null,
            companyContextId: null,
            status: 'open',
            ownershipState: 'ai_active',
            metadata: {},
            ...conversation,
          }),
        },
      ],
      [InboxChannelEntity, { findOne: () => ({ type: 'instagram' }) }],
      [
        CrmOpportunityEntity,
        {
          findOne: () => ({
            id: 'o-1',
            tenantId: 't',
            workspaceId: 'w',
            status: 'open',
            followMode: 'automatic',
            followMessage: null,
            metadata: { followUp: { attempts } },
            ...card,
          }),
          update: (
            _scope: unknown,
            patch: { metadata: { followUp: { attempts: typeof attempts } } },
          ) => {
            attempts = patch.metadata.followUp.attempts;
          },
        },
      ],
      [InboxMessageEntity, { findOne: () => message }],
      [LeadFlowAgentEntity, { findOne: () => agent }],
    ]);
    const getRepository = (entity: unknown) =>
      repositories.get(entity) ?? { findOne: () => Promise.resolve(null) };
    const service = new InboxFollowupService(
      {
        getRepository,
        transaction: (work: (manager: unknown) => unknown) =>
          work({ getRepository }),
      } as never,
      { sendFollowUpText } as never,
      {} as never,
      {} as never,
    );
    await service.send({ tenantId: 't', workspaceId: 'w' }, 'c-1', {
      text: 'Oi',
      stepKey: 'd3',
      idempotencyKey,
    });
    message = null;
  };

  it('sends a pending step the cadence still allows', async () => {
    await run();
    expect(sendFollowUpText).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'the lead opted out',
      {
        conversation: {
          metadata: { leadflowOutboundOptOut: { status: 'opted_out' } },
        },
      },
    ],
    [
      'the follow-up is suspended',
      { conversation: { metadata: { leadflowOutreachStopped: {} } } },
    ],
    ['the card is switched off', { card: { followMode: 'disabled' } }],
    ['Support attends now', { agent: { id: 'agent-1', type: 'support' } }],
    ['there is no pending step', { card: { metadata: {} } }],
  ])('refuses when %s', async (_label, state) => {
    await expect(run(state)).rejects.toThrow();
    expect(sendFollowUpText).not.toHaveBeenCalled();
  });

  it('gives the step to one send only, whatever the other key', async () => {
    let finish!: () => void;
    const first = run({
      send: () =>
        new Promise((resolve) => {
          finish = () => resolve({ message: { id: 'm', status: 'sent' } });
        }),
    });
    while (!finish) await new Promise((resolve) => setImmediate(resolve));
    const inFlight = sendFollowUpText.mock.calls.length;
    await expect(
      run({ keep: true, idempotencyKey: 'followup-key-2' }),
    ).rejects.toThrow('followup_not_pending');
    expect(inFlight).toBe(1);
    expect(sendFollowUpText).not.toHaveBeenCalled();
    finish();
    await first;
    expect(attempts).toEqual([
      expect.objectContaining({ stepKey: 'd3', result: 'sent' }),
    ]);
  });

  it('gives the step back when the send fails', async () => {
    await expect(
      run({ send: () => Promise.reject(new Error('provider down')) }),
    ).rejects.toThrow('provider down');
    await run({ keep: true, idempotencyKey: 'followup-key-2' });
    expect(sendFollowUpText).toHaveBeenCalledTimes(1);
  });

  it('lets a retry of a recorded send reach the channel replay', async () => {
    await run({ card: { metadata: {} }, replay: { id: 'm' } });
    expect(sendFollowUpText).toHaveBeenCalledTimes(1);
  });
});

import { ScheduledItemEntity } from '../../appointments/entities/scheduled-item.entity';
import type { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import { CrmOpportunityEntity } from '../entities/crm-opportunity.entity';
import { hasProtectedLeadCommitment } from './crm-lead-commitment';

describe('hasProtectedLeadCommitment', () => {
  const conversation = {
    id: 'c-1',
    tenantId: 't',
    workspaceId: 'w',
    contactId: 'contact-1',
    opportunityId: 'opp-1',
    agencyClientId: null,
    companyContextId: null,
  } as unknown as InboxConversationEntity;
  const run = async (
    handedOff: boolean,
    scheduled: boolean,
    underWay = false,
  ) => {
    const agenda = jest.fn().mockResolvedValue(scheduled);
    const events = jest.fn().mockResolvedValue(handedOff);
    const result = await hasProtectedLeadCommitment(
      {
        getRepository: (entity: unknown) => ({
          exists:
            entity === ScheduledItemEntity
              ? agenda
              : entity === CrmOpportunityEntity
                ? jest.fn().mockResolvedValue(underWay)
                : events,
        }),
      } as never,
      conversation,
    );
    return { result, agenda, events };
  };

  it('protects a conversation handed to a person', async () => {
    const { result, events } = await run(true, false);
    expect(result).toBe(true);
    expect(events).toHaveBeenCalledWith({
      where: {
        tenantId: 't',
        workspaceId: 'w',
        conversationId: 'c-1',
        eventType: 'ownership_request_handoff',
      },
    });
  });

  it('looks for a future commitment of this lead only', async () => {
    const { result, agenda } = await run(false, true);
    expect(result).toBe(true);
    const [{ where }] = agenda.mock.calls[0] as [
      { where: Array<Record<string, unknown>> },
    ];
    expect(where).toHaveLength(6);
    for (const clause of where) {
      expect(clause).toMatchObject({ tenantId: 't', workspaceId: 'w' });
      expect(
        clause.sourceConversationId ??
          clause.sourceOpportunityId ??
          clause.contactId,
      ).toBeDefined();
    }
  });

  it('protects an order or reservation under way', async () => {
    await expect(run(false, false, true)).resolves.toMatchObject({
      result: true,
    });
  });

  it('lets a lead with neither be closed', async () => {
    await expect(run(false, false)).resolves.toMatchObject({ result: false });
  });
});

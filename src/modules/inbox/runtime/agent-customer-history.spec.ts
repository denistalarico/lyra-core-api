import { buildRelationshipProfile } from '../../leadflow-history/relationship-profile';
import {
  customerHistoryPromptContext,
  loadCustomerHistory,
} from './agent-customer-history';

const at = (day: string) => new Date(`${day}T12:00:00Z`);

const profile = (items: string[], status = 'won') =>
  buildRelationshipProfile({
    businessMode: 'restaurants_food',
    linkedClient: false,
    conversations: { count: 1, firstAt: at('2026-01-05'), lastAt: null },
    opportunities: items.map((orderItems) => ({
      status,
      wonAt: status === 'won' ? at('2026-03-10') : null,
      createdAt: at('2026-03-10'),
      businessContext: { orderItems },
    })),
    appointments: { nextAt: null, lastAttendedAt: null },
  });

describe('customerHistoryPromptContext', () => {
  it('dates in the company time zone and survives an invalid one', () => {
    const late = profile(['Calabresa']);
    late.opportunities.lastWonAt = '2026-03-11T01:00:00.000Z';
    expect(
      customerHistoryPromptContext(late, 'America/Sao_Paulo'),
    ).toMatchObject({ lastWonAt: '2026-03-10' });
    expect(customerHistoryPromptContext(late, 'Asia/Tokyo')).toMatchObject({
      lastWonAt: '2026-03-11',
    });
    expect(customerHistoryPromptContext(late, 'nope/zone')).toMatchObject({
      lastWonAt: '2026-03-10',
    });
  });

  it('stays within the limit of §8.3', () => {
    const context = customerHistoryPromptContext(
      profile(['a', 'b', 'c'].map((letter) => letter.repeat(160).concat('!'))),
    );
    const long = profile(['x', 'y', 'z']);
    long.purchases!.forEach((item) => {
      item.facts = Array.from({ length: 4 }, (_, index) => ({
        key: `k${index}`,
        label: `Campo ${index}`,
        value: 'v'.repeat(160),
      }));
    });
    expect(JSON.stringify(context).length).toBeLessThanOrEqual(1_500);
    expect(
      JSON.stringify(customerHistoryPromptContext(long)).length,
    ).toBeLessThanOrEqual(1_500);
  });

  it('says nothing about a contact with no past', () => {
    expect(customerHistoryPromptContext(null)).toBeNull();
    expect(customerHistoryPromptContext(profile([]))).toBeNull();
  });
});

describe('loadCustomerHistory', () => {
  const company = { agencyClientId: 'client', companyContextId: 'company' };
  const conversation = {
    tenantId: 't',
    workspaceId: 'w',
    contactId: 'contact',
    ...company,
  };
  const build = jest
    .fn()
    .mockResolvedValue({ profile: profile(['Calabresa']) });
  const load = (
    input: Partial<Parameters<typeof loadCustomerHistory>[1]> = {},
  ) =>
    loadCustomerHistory(
      { build },
      {
        conversation,
        settings: company,
        currentOpportunityId: 'card',
        onError: jest.fn(),
        ...input,
      },
    );

  beforeEach(() => build.mockClear());

  it("reads with the conversation's own company and contact", async () => {
    await expect(load()).resolves.toMatchObject({ relationship: 'customer' });
    expect(build).toHaveBeenCalledWith(
      { tenantId: 't', workspaceId: 'w', ...company },
      'contact',
      'card',
    );
  });

  it.each([
    ['no contact', { conversation: { ...conversation, contactId: null } }],
    [
      'a legacy client row',
      { conversation: { ...conversation, companyContextId: null } },
    ],
    [
      'an agent of another company',
      { settings: { ...company, companyContextId: 'other' } },
    ],
    [
      'agency settings on a client conversation',
      { settings: { agencyClientId: null, companyContextId: null } },
    ],
    ['no settings', { settings: null }],
  ])('reads nothing with %s', async (_label, input) => {
    await expect(load(input)).resolves.toBeNull();
    expect(build).not.toHaveBeenCalled();
  });

  it('answers without history when the read fails', async () => {
    build.mockRejectedValueOnce(new Error('down'));
    const onError = jest.fn();
    await expect(load({ onError })).resolves.toBeNull();
    expect(onError).toHaveBeenCalled();
  });
});

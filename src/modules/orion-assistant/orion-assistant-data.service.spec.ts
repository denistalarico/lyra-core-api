import { OrionAssistantDataService } from './orion-assistant-data.service';

type Totals = { views: number | null; followersGained: number | null };

const social = (current: Totals, previous: Totals | null) => {
  const service = Object.create(
    OrionAssistantDataService.prototype,
  ) as OrionAssistantDataService;
  Object.assign(service, {
    sources: {
      get: () => ({
        read: () =>
          Promise.resolve({ windows: [{ days: 7, current, previous }] }),
      }),
    },
  });
  return service.aggregates({
    context: {
      tenantId: 't',
      workspaceId: 'w',
      agencyClientId: 'c',
      companyContextId: 'co',
      userId: 'u',
    } as never,
    topic: 'social',
    period: 'last_30_days',
  });
};

describe('F8 social aggregates', () => {
  const zero = { views: 0, followersGained: 0 };
  const some = { views: 25, followersGained: 3 };
  const missing = { views: null, followersGained: null };

  it('analyzes a drop to zero, keeping both windows', async () => {
    await expect(social(zero, some)).resolves.toEqual({
      windows: [{ days: 7, current: zero, previous: some }],
    });
    await expect(social(some, null)).resolves.not.toBeNull();
  });

  it('has nothing to analyze without a reading or any number', async () => {
    await expect(social(missing, some)).resolves.toBeNull();
    await expect(social(zero, zero)).resolves.toBeNull();
    await expect(social(zero, null)).resolves.toBeNull();
  });
});

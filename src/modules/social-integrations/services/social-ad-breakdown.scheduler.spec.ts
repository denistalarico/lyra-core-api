import { Logger } from '@nestjs/common';
import type { SocialAdBreakdownConfigService } from './social-ad-breakdown-config.service';
import { SocialAdBreakdownScheduler } from './social-ad-breakdown.scheduler';
import type { SocialAdBreakdownSyncService } from './social-ad-breakdown-sync.service';
import type {
  SocialAdConnectionService,
  SocialAdSchedulableConnection,
} from './social-ad-connection.service';

const SAO_PAULO: SocialAdSchedulableConnection = {
  connectionId: 'connection-sp',
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  agencyClientId: 'client-a',
  companyContextId: 'company-a',
  provider: 'meta_ads',
  timezone: 'America/Sao_Paulo',
};

function createHarness(
  options: {
    enabled?: boolean;
    connections?: SocialAdSchedulableConnection[];
    failFor?: string;
  } = {},
) {
  const calls: Record<string, unknown>[] = [];

  const config = { enabled: options.enabled ?? true };

  const connectionService = {
    listSchedulable: jest.fn(() =>
      Promise.resolve(options.connections ?? [SAO_PAULO]),
    ),
  };

  const breakdownSync = {
    syncBreakdowns: jest.fn((input: Record<string, unknown>) => {
      if (options.failFor === input.connectionId) {
        return Promise.reject(new Error('boom'));
      }

      calls.push(input);

      return Promise.resolve({});
    }),
  };

  return {
    scheduler: new SocialAdBreakdownScheduler(
      config as unknown as SocialAdBreakdownConfigService,
      connectionService as unknown as SocialAdConnectionService,
      breakdownSync as unknown as SocialAdBreakdownSyncService,
    ),
    connectionService,
    breakdownSync,
    calls,
  };
}

describe('SocialAdBreakdownScheduler', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  it('lists nothing at all when the gate is closed', async () => {
    const harness = createHarness({ enabled: false });

    await harness.scheduler.tick();

    expect(harness.connectionService.listSchedulable).not.toHaveBeenCalled();
  });

  it('reads the 30 closed days ending on the account yesterday', async () => {
    const harness = createHarness();

    // 12:00 UTC is 09:00 in São Paulo, on 2026-12-09.
    await harness.scheduler.syncDue(new Date('2026-12-09T12:00:00.000Z'));

    expect(harness.calls[0]).toMatchObject({
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      agencyClientId: 'client-a',
      companyContextId: 'company-a',
      connectionId: 'connection-sp',
      since: '2026-11-09',
      until: '2026-12-08',
    });
  });

  it('waits for the account local morning', async () => {
    const harness = createHarness();

    // 06:00 UTC is 03:00 in São Paulo.
    const synced = await harness.scheduler.syncDue(
      new Date('2026-12-09T06:00:00.000Z'),
    );

    expect(synced).toBe(0);
    expect(harness.breakdownSync.syncBreakdowns).not.toHaveBeenCalled();
  });

  it('reads an account once per local day, not once per tick', async () => {
    const harness = createHarness();

    await harness.scheduler.syncDue(new Date('2026-12-09T12:00:00.000Z'));
    await harness.scheduler.syncDue(new Date('2026-12-09T15:00:00.000Z'));

    expect(harness.breakdownSync.syncBreakdowns).toHaveBeenCalledTimes(1);

    // The next local day is due again.
    await harness.scheduler.syncDue(new Date('2026-12-10T12:00:00.000Z'));

    expect(harness.breakdownSync.syncBreakdowns).toHaveBeenCalledTimes(2);
  });

  it('retries a failed account on the next tick and keeps the others going', async () => {
    const other = { ...SAO_PAULO, connectionId: 'connection-2' };
    const harness = createHarness({
      connections: [SAO_PAULO, other],
      failFor: 'connection-sp',
    });

    const synced = await harness.scheduler.syncDue(
      new Date('2026-12-09T12:00:00.000Z'),
    );

    expect(synced).toBe(1);
    expect(harness.calls.map((one) => one.connectionId)).toEqual([
      'connection-2',
    ]);

    await harness.scheduler.syncDue(new Date('2026-12-09T13:00:00.000Z'));

    // Only the failed one is attempted again.
    expect(harness.breakdownSync.syncBreakdowns).toHaveBeenCalledTimes(3);
  });

  it('swallows a listing failure rather than taking the process down', async () => {
    const harness = createHarness();

    harness.connectionService.listSchedulable.mockRejectedValueOnce(
      new Error('database is away'),
    );

    await expect(harness.scheduler.tick()).resolves.toBeUndefined();
  });
});

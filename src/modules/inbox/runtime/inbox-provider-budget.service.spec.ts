import { FLOW_TEST_LIMITS } from '../flow-test/flow-test.limits';
import {
  assertBudgetAvailable,
  estimateProviderCost,
  InboxProviderBudgetService,
} from './inbox-provider-budget.service';

const limits = {
  budgetUsd: 2,
  maxDecisionCalls: 20,
  maxTranscriptionCalls: 10,
  maxVisionCalls: 10,
  maxImageInputs: 10,
};

const pricing = {
  decisionInputUsdPerMillion: null,
  decisionCachedInputUsdPerMillion: null,
  decisionOutputUsdPerMillion: null,
  transcriptionUsdPerMinute: null,
};

describe('InboxProviderBudgetService contracts', () => {
  it('blocks a call before the configured aggregate budget is exceeded', () => {
    expect(() =>
      assertBudgetAvailable(
        {
          costUsd: 1.95,
          decisionCalls: 4,
          transcriptionCalls: 1,
          visionCalls: 0,
          imageInputs: 2,
        },
        limits,
        'decision',
        0.1,
        1,
      ),
    ).toThrow('provider_budget_exhausted');
  });

  it('enforces call and image ceilings independently from cost', () => {
    expect(() =>
      assertBudgetAvailable(
        {
          costUsd: 0.1,
          decisionCalls: 20,
          transcriptionCalls: 0,
          visionCalls: 0,
          imageInputs: 0,
        },
        limits,
        'decision',
        0.01,
        0,
      ),
    ).toThrow('provider_call_limit_exhausted');
    expect(() =>
      assertBudgetAvailable(
        {
          costUsd: 0.1,
          decisionCalls: 1,
          transcriptionCalls: 0,
          visionCalls: 0,
          imageInputs: 10,
        },
        limits,
        'decision',
        0.01,
        1,
      ),
    ).toThrow('provider_image_limit_exhausted');
  });

  it('uses the documented Terra and Luna rates with cached-token accounting', () => {
    const usage = {
      inputTokens: 1_000,
      cachedInputTokens: 400,
      outputTokens: 500,
    };
    const terra = estimateProviderCost(
      'decision',
      'gpt-5.6-terra',
      usage,
      0.1,
      pricing,
    );
    const luna = estimateProviderCost(
      'decision',
      'gpt-5.6-luna',
      usage,
      0.1,
      pricing,
    );
    expect(terra).toBe(0.00728);
    expect(luna).toBe(0.000728);
  });

  it('estimates gpt-transcribe at its documented per-minute rate', () => {
    expect(
      estimateProviderCost(
        'transcription',
        'gpt-transcribe',
        { audioSeconds: 60 },
        0.02,
        pricing,
      ),
    ).toBe(0.0045);
  });

  it('estimates gpt-4o-mini-transcribe at its documented per-minute rate', () => {
    expect(
      estimateProviderCost(
        'transcription',
        'gpt-4o-mini-transcribe',
        { audioSeconds: 30 },
        0.02,
        pricing,
      ),
    ).toBe(0.0015);
  });
});

describe('InboxProviderBudgetService flow tests stay out of the live budget', () => {
  const config = {
    activationSessionId: 'session-1',
    budgetUsd: 10,
    maxDecisionCalls: 200,
    maxTranscriptionCalls: 50,
    maxVisionCalls: 50,
    maxImageInputs: 50,
    decisionReserveUsd: 0.05,
    transcriptionReserveUsd: 0.05,
    visionReserveUsd: 0.05,
  };

  /** A ledger whose day already holds `decisionCalls` rows of the asked kind. */
  function ledger(
    rowsFor: (flowTest: boolean) => { calls: number; usd: number },
  ) {
    const snapshots: boolean[] = [];
    const manager = {
      query: jest.fn((sql: string, params: unknown[] = []) => {
        if (
          sql.includes('FROM inbox_provider_usage_ledger') &&
          sql.includes('LIMIT 1')
        )
          return [];
        if (sql.includes('COUNT(*) FILTER')) {
          const flowTest = params[3] as boolean;
          snapshots.push(flowTest);
          const { calls, usd } = rowsFor(flowTest);
          return [
            {
              cost_usd: String(usd),
              decision_calls: calls,
              transcription_calls: 0,
              vision_calls: 0,
              image_inputs: 0,
            },
          ];
        }
        if (sql.includes('INSERT INTO')) return [{ id: 'row-1' }];
        return [];
      }),
    };
    const service = new InboxProviderBudgetService(
      { transaction: (run: (m: unknown) => unknown) => run(manager) } as never,
      config as never,
    );
    return { service, snapshots };
  }

  const reserve = (
    service: InboxProviderBudgetService,
    idempotencyKey: string,
  ) =>
    service.reserve({
      tenantId: 't',
      workspaceId: 'w',
      operation: 'decision',
      idempotencyKey,
      provider: 'p',
      model: 'm',
    });

  it('a flow test reads only flow-test rows, against its own ceiling', async () => {
    // The live day is already full; the flow-test day is empty.
    const { service, snapshots } = ledger((flowTest) =>
      flowTest ? { calls: 3, usd: 0.2 } : { calls: 200, usd: 10 },
    );
    await expect(
      reserve(service, 'flow_test:agent-1:msg:c1:decision'),
    ).resolves.toMatchObject({ id: 'row-1' });
    expect(snapshots).toEqual([true]);
  });

  it('a live call reads only live rows: tests never use up its calls', async () => {
    const { service, snapshots } = ledger((flowTest) =>
      flowTest ? { calls: 399, usd: 4.9 } : { calls: 2, usd: 0.1 },
    );
    await expect(
      reserve(service, 'conversation-1:decision'),
    ).resolves.toMatchObject({ id: 'row-1' });
    // Simulations of the preview keep counting as before (not flow tests).
    await reserve(service, 'simulation:c2:decision');
    expect(snapshots).toEqual([false, false]);
  });

  it('a flow test stops at the platform ceiling, calls and spend', async () => {
    const byCalls = ledger(() => ({
      calls: FLOW_TEST_LIMITS.callsPerTenantPerDay,
      usd: 1,
    }));
    await expect(
      reserve(byCalls.service, 'flow_test:agent-1:path-r1:c1:decision'),
    ).rejects.toThrow('provider_call_limit_exhausted');
    const bySpend = ledger(() => ({
      calls: 10,
      usd: FLOW_TEST_LIMITS.usdPerTenantPerDay,
    }));
    await expect(
      reserve(bySpend.service, 'flow_test:agent-1:path-r1:c2:decision'),
    ).rejects.toThrow('provider_budget_exhausted');
  });
});

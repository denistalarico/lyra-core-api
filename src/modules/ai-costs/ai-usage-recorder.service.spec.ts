import { Logger } from '@nestjs/common';
import { AiSpendDeniedError } from './ai-spend-gate.service';
import { AiUsageRecorder, type AiSend } from './ai-usage-recorder.service';
import {
  TEST_AI_SUBJECT,
  fakeAiSpend,
  fakeAiUsage,
} from './testing/ai-usage.fake';

const URL = 'https://api.openai.com/v1/chat/completions';
const MODEL = 'gpt-5.6-terra';
const CLIENT = '33333333-3333-4333-8333-333333333333';
const COMPANY = '44444444-4444-4444-8444-444444444444';
const context = { ...TEST_AI_SUBJECT, feature: 'social.copy' as const };

const ok = () =>
  new Response(
    JSON.stringify({
      model: MODEL,
      usage: { prompt_tokens: 1000, completion_tokens: 500 },
    }),
    { status: 200, headers: { 'x-request-id': 'req-1' } },
  );
const status = (code: number) => new Response('{}', { status: code });

/** Calls until one answer is ok or `tries` is used up, like the providers. */
const retrying = (tries: number) => async (send: AiSend) => {
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const response = await send(URL, {});
      if (response.ok) return 'answer';
    } catch (error) {
      if (attempt === tries) throw error;
    }
  }
  throw new Error('provider failed');
};

describe('AiUsageRecorder', () => {
  let fetchSpy: jest.SpyInstance;
  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });
  afterEach(() => jest.restoreAllMocks());

  it('records one priced row with the attribution of the operation', async () => {
    fetchSpy.mockResolvedValueOnce(ok());
    const usage = fakeAiUsage();
    await usage.track(
      {
        ...context,
        agencyClientId: CLIENT,
        companyContextId: COMPANY,
        executorUserId: 'user-1',
        logicalId: 'run-1',
      },
      MODEL,
      retrying(1),
    );
    expect(usage.entries).toEqual([
      expect.objectContaining({
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
        agencyClientId: CLIENT,
        companyContextId: COMPANY,
        sourceDomain: 'social.planner',
        sourceType: 'provider_attempt',
        logicalId: 'run-1',
        operationKind: 'copy',
        provider: 'openai',
        model: MODEL,
        outcome: 'succeeded',
        pricingVersion: 'openai.standard.2026-12-30',
        cost: {
          status: 'known',
          amount: '0.008000',
          currency: 'USD',
          source: 'lyra_calculated',
        },
        usage: {
          unit: 'tokens',
          quantity: '1500',
          metrics: { input_tokens: 1000, output_tokens: 500 },
        },
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        metadata: expect.objectContaining({
          product: 'social',
          feature: 'social.copy',
          economicClass: 'customer',
          executor: 'user',
          providerRequestId: 'req-1',
        }),
      }),
    ]);
  });

  it('keeps every billable retry, grouped by the operation', async () => {
    fetchSpy.mockResolvedValueOnce(status(500)).mockResolvedValueOnce(ok());
    const usage = fakeAiUsage();
    await usage.track(context, MODEL, retrying(2));
    expect(usage.entries).toMatchObject([
      {
        outcome: 'failed',
        cost: { status: 'unknown', reason: 'outcome_unknown' },
        metadata: { attempt: 1, httpStatus: 500 },
      },
      {
        outcome: 'succeeded',
        cost: { status: 'known' },
        metadata: { attempt: 2, httpStatus: 200 },
      },
    ]);
    expect(new Set(usage.entries.map((e) => e.sourceId)).size).toBe(2);
    expect(new Set(usage.entries.map((e) => e.logicalId)).size).toBe(1);
  });

  it('does not invent rows for what the provider does not bill', async () => {
    const usage = fakeAiUsage();
    fetchSpy.mockResolvedValueOnce(status(429)).mockResolvedValueOnce(ok());
    await usage.track(context, MODEL, retrying(2));
    expect(usage.entries).toHaveLength(1);

    usage.entries.length = 0;
    fetchSpy.mockResolvedValueOnce(status(400));
    await expect(usage.track(context, MODEL, retrying(1))).rejects.toThrow();
    fetchSpy.mockRejectedValueOnce(
      Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'ECONNREFUSED' },
      }),
    );
    await expect(usage.track(context, MODEL, retrying(1))).rejects.toThrow();
    expect(usage.entries).toEqual([]);
  });

  it('records a timeout as unknown, never as zero', async () => {
    fetchSpy.mockRejectedValueOnce(
      new DOMException('timed out', 'TimeoutError'),
    );
    const usage = fakeAiUsage();
    await expect(usage.track(context, MODEL, retrying(1))).rejects.toThrow();
    expect(usage.entries).toMatchObject([
      {
        outcome: 'failed',
        cost: { status: 'unknown', reason: 'outcome_unknown' },
        usage: { quantity: null },
      },
    ]);
    expect(usage.entries[0].cost).not.toHaveProperty('amount');
  });

  it('keeps the known cost when a later step refuses the answer', async () => {
    fetchSpy.mockResolvedValueOnce(ok());
    const usage = fakeAiUsage();
    await expect(
      usage.track(context, MODEL, async (send) => {
        await send(URL, {});
        throw new Error('invalid answer');
      }),
    ).rejects.toThrow('invalid answer');
    expect(usage.entries).toMatchObject([
      { outcome: 'failed', cost: { status: 'known', amount: '0.008000' } },
    ]);
  });

  it('never fails nor repeats a paid call because the ledger is down', async () => {
    fetchSpy.mockResolvedValue(ok());
    const logged = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const record = jest.fn().mockRejectedValue(new Error('down'));
    const usage = new AiUsageRecorder(
      { record } as never,
      fakeAiSpend() as never,
    );
    await expect(usage.track(context, MODEL, retrying(3))).resolves.toBe(
      'answer',
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    // The whole row is logged, so it can be replayed.
    expect(logged.mock.calls[0][0]).toContain('"amount":"0.008000"');
  });

  it('separates the agency, its client, the platform and the unattributable', async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(ok()));
    const usage = fakeAiUsage();
    await usage.track(context, MODEL, retrying(1));
    await usage.track(
      { ...context, clientUnresolved: true, companyContextId: COMPANY },
      MODEL,
      retrying(1),
    );
    await usage.track(
      { ...context, feature: 'leadflow.flow_test', agencyClientId: CLIENT },
      MODEL,
      retrying(1),
    );
    expect(usage.entries.map((e) => e.metadata.economicClass)).toEqual([
      'agency',
      'undetermined',
      'platform',
    ]);
    // A company never travels without a client, and no client is invented.
    expect(usage.entries[1]).toMatchObject({
      agencyClientId: null,
      companyContextId: null,
      metadata: { operationalCompanyContextId: COMPANY },
    });
  });

  it('leaves other hosts unpriced and measured audio estimated', async () => {
    fetchSpy
      .mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(new Response('{"text":"oi"}'));
    const usage = fakeAiUsage();
    await usage.track(context, MODEL, async (send) => {
      await send('https://llm.example.test/v1/chat/completions', {});
    });
    await usage.track(
      { ...context, feature: 'leadflow.transcription' },
      'gpt-transcribe',
      async (send, measure) => {
        await send('https://api.openai.com/v1/audio/transcriptions', {});
        measure({ audioSeconds: 60 });
      },
    );
    expect(usage.entries).toMatchObject([
      {
        provider: 'openai-compatible',
        cost: { status: 'unknown', reason: 'unpriced' },
      },
      {
        cost: { status: 'known', amount: '0.004500', source: 'estimated' },
        metadata: { audioMeasuredLocally: true },
      },
    ]);
  });

  it('answers an HTTP caller with 429 and a reusable reason (AI-ECO-E2)', async () => {
    const usage = fakeAiUsage();
    usage.gate.reserve.mockRejectedValue(
      new AiSpendDeniedError('tenant_budget_exhausted'),
    );
    const error = await usage
      .track({ ...context, logicalId: 'run-1' }, MODEL, retrying(2))
      .catch((caught: unknown) => caught as AiSpendDeniedError);
    expect(error).toBeInstanceOf(AiSpendDeniedError);
    expect((error as AiSpendDeniedError).getStatus()).toBe(429);
    expect((error as AiSpendDeniedError).getResponse()).toMatchObject({
      code: 'ai_spend_tenant_budget_exhausted',
      message: expect.any(String) as string,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('counts the provider deadline from the send, not from the admission', async () => {
    const sent: RequestInit[] = [];
    fetchSpy.mockImplementation((_url: string, init: RequestInit) => {
      sent.push(init);
      return Promise.resolve(ok());
    });
    const usage = fakeAiUsage();
    // An admission slower than the provider's whole deadline.
    usage.gate.reserve.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve('slow'), 80)),
    );
    await usage.track(context, MODEL, async (send) => {
      await send(URL, { timeoutMs: 50 });
      return 'answer';
    });
    expect(sent[0].signal?.aborted).toBe(false);
    expect(sent[0]).not.toHaveProperty('timeoutMs');
  });
});

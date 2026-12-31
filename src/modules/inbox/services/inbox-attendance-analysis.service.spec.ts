import { BadRequestException, HttpException } from '@nestjs/common';
import { attendanceTextHash } from '../../leadflow-agents/catalog/agent-attendance-review';
import { parseAttendanceAnalysis } from '../runtime/attendance-analysis';
import { InboxProviderService } from '../runtime/inbox-provider.service';
import { InboxProviderError } from '../runtime/inbox-runtime.contracts';
import {
  ATTENDANCE_ANALYSIS_DAILY_LIMIT,
  InboxAttendanceAnalysisService,
} from './inbox-attendance-analysis.service';
import {
  TEST_AI_SUBJECT,
  fakeAiUsage,
} from '../../ai-costs/testing/ai-usage.fake';

const ctx = { tenantId: 't', workspaceId: 'w', userId: 'u', role: 'admin' };
const saved = 'Ofereça a borda recheada em pizza grande.';
const output = {
  understanding: ['O agente deve oferecer borda recheada.'],
  ambiguities: [
    { quote: 'pizza grande', question: 'Só na grande?', suggestion: 'Diga.' },
    { quote: 'frase inventada', question: 'Quando?', suggestion: '' },
  ],
  conflicts: [{ quote: '', against: 'outra_coisa', note: 'x' }],
  risks: [],
  missing: ['Fora do horário.'],
  confidence: 'high',
};

function harness(used = 0, result: unknown = output) {
  const dataSource = {
    query: jest.fn().mockResolvedValue([{ total: used }]),
  };
  const agents = {
    getSimulationSubject: jest.fn().mockResolvedValue({
      agent: {
        id: 'a-1',
        type: 'sales',
        businessModeKey: 'restaurants_food',
        behaviorConfig: { attendance: { instructions: saved } },
      },
      settings: { companyContextPublished: { offers: ['Pizza'] } },
    }),
  };
  const provider = {
    analyzeAttendance: jest
      .fn()
      .mockResolvedValue({ output: result, model: 'gpt-6.2-astra' }),
  };
  const service = new InboxAttendanceAnalysisService(
    dataSource as never,
    agents as never,
    provider as never,
  );
  return { service, dataSource, provider };
}

describe('InboxAttendanceAnalysisService', () => {
  it('reviews the saved instructions and returns their hash', async () => {
    const { service, provider, dataSource } = harness(3);
    const response = await service.analyze(ctx as never, 'a-1', {
      intent: 'review',
    });

    expect(response.textHash).toBe(attendanceTextHash(saved));
    expect(response.remainingToday).toBe(ATTENDANCE_ANALYSIS_DAILY_LIMIT - 4);
    expect(response.analysis.understanding).toHaveLength(1);
    const [[sent]] = provider.analyzeAttendance.mock.calls as Array<
      [
        {
          correlationId: string;
          systemPolicy: string;
          untrustedData: string;
        },
      ]
    >;
    expect(sent.correlationId).toBe('attendance-analysis:a-1');
    expect(sent.systemPolicy).toContain('Closer');
    expect(sent.untrustedData).toContain(saved);
    expect(sent.systemPolicy).not.toContain(saved);
    // The only query is the read of today's usage.
    expect(dataSource.query).toHaveBeenCalledTimes(1);
  });

  it('reviews the text on screen over the saved one', async () => {
    const { service } = harness();
    const response = await service.analyze(ctx as never, 'a-1', {
      intent: 'review',
      text: '  Texto ainda não salvo.  ',
    });
    expect(response.textHash).toBe(
      attendanceTextHash('Texto ainda não salvo.'),
    );
  });

  it('refuses an empty text without calling the model', async () => {
    const { service, provider } = harness();
    await expect(
      service.analyze(ctx as never, 'a-1', { intent: 'review', text: ' ' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(provider.analyzeAttendance).not.toHaveBeenCalled();
  });

  it('stops at the daily limit of the agent', async () => {
    const { service, provider } = harness(ATTENDANCE_ANALYSIS_DAILY_LIMIT);
    await expect(
      service.analyze(ctx as never, 'a-1', { intent: 'review' }),
    ).rejects.toMatchObject({ status: 429 });
    expect(provider.analyzeAttendance).not.toHaveBeenCalled();
  });

  it('turns a provider failure or unusable output into 503', async () => {
    const failing = harness();
    failing.provider.analyzeAttendance.mockRejectedValue(
      new InboxProviderError('provider_budget_exhausted', false),
    );
    await expect(
      failing.service.analyze(ctx as never, 'a-1', { intent: 'review' }),
    ).rejects.toMatchObject({ status: 503 });
    const unusable = harness(0, { confidence: 'high' });
    await expect(
      unusable.service.analyze(ctx as never, 'a-1', { intent: 'review' }),
    ).rejects.toBeInstanceOf(HttpException);
  });
});

describe('parseAttendanceAnalysis', () => {
  it('blanks quotes that are not in the text and drops unknown sources', () => {
    const analysis = parseAttendanceAnalysis(output, saved);
    expect(analysis?.ambiguities.map((item) => item.quote)).toEqual([
      'pizza grande',
      '',
    ]);
    expect(analysis?.conflicts).toEqual([]);
    expect(analysis?.missing).toEqual(['Fora do horário.']);
  });

  it.each([null, [], { ...output, confidence: 'sure' }])(
    'rejects %j',
    (value) => {
      expect(parseAttendanceAnalysis(value, saved)).toBeNull();
    },
  );
});

describe('InboxProviderService.analyzeAttendance', () => {
  afterEach(() => jest.restoreAllMocks());

  it('uses the analysis model, one attempt, under the shared budget', async () => {
    const budget = {
      reserve: jest.fn().mockResolvedValue({
        id: 'r',
        operation: 'decision',
        reservedCostUsd: 0.1,
      }),
      succeed: jest.fn().mockResolvedValue(0.1),
      fail: jest.fn(),
    };
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 500 }));
    const provider = new InboxProviderService(
      {
        decisionMode: 'live',
        decisionModel: 'gpt-6.1-terra',
        attendanceAnalysisModel: 'gpt-6.2-astra',
        endpoint: 'https://provider.test/v1',
        apiKey: 'k',
        maxAttempts: 2,
        timeoutMs: 20_000,
      } as never,
      budget as never,
      fakeAiUsage(),
    );

    await expect(
      provider.analyzeAttendance({
        usage: { ...TEST_AI_SUBJECT, feature: 'leadflow.agent_decision' },
        tenantId: 't',
        workspaceId: 'w',
        idempotencyKey: 'i',
        systemPolicy: 's',
        untrustedData: 'd',
      }),
    ).rejects.toMatchObject({ code: 'provider_unavailable' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string) as {
      model: string;
      reasoning_effort: string;
      response_format: { json_schema: { strict: boolean } };
    };
    expect(body.model).toBe('gpt-6.2-astra');
    expect(body.reasoning_effort).toBe('low');
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(budget.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'decision',
        model: 'gpt-6.2-astra',
      }),
    );
    expect(budget.fail).toHaveBeenCalled();
  });
});

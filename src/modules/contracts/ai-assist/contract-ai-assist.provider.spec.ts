import { CONTRACT_DEFAULT_KEYS } from '../contract-defaults.catalog';
import { ContractAiAssistConfigService } from './contract-ai-assist-config.service';
import {
  ContractAiAssistProvider,
  contractAiAssistSchema,
  contractAiAssistProviderUsage,
} from './contract-ai-assist.provider';
import {
  ContractAiAssistProviderError,
  type ContractAiAssistOutput,
} from './contract-ai-assist.types';
import {
  TEST_AI_SUBJECT,
  fakeAiUsage,
} from '../../ai-costs/testing/ai-usage.fake';

const output: ContractAiAssistOutput = {
  replacements: [
    { originalText: 'ACME', variable: 'client.name', confidence: 'high' },
  ],
  headings: [],
  suggestions: {
    name: null,
    description: null,
    category: null,
    defaultSignatureMode: null,
    jurisdictionRegion: null,
    countryCode: null,
    locale: null,
  },
  reviewNotes: [],
  contractDefaults: Object.fromEntries(
    CONTRACT_DEFAULT_KEYS.map((key) => [key, null]),
  ),
};
const input = {
  sourceText: 'ACME',
  targetType: 'client' as const,
  categoryOptions: [{ value: 'category-id', label: 'Serviços' }],
};

describe('ContractAiAssistProvider', () => {
  const originalEnv = process.env;
  const fetchMock = jest.fn<
    ReturnType<typeof fetch>,
    Parameters<typeof fetch>
  >();
  beforeEach(() => {
    process.env = {
      CONTRACT_AI_ASSIST_PROVIDER_MODE: 'live',
      CONTRACT_AI_ASSIST_PROVIDER_API_KEY: 'test-only',
      CONTRACT_AI_ASSIST_TIMEOUT_MS: '1000',
    };
    fetchMock.mockReset();
    jest.spyOn(globalThis, 'fetch').mockImplementation(fetchMock);
  });
  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });
  const provider = () =>
    new ContractAiAssistProvider(
      new ContractAiAssistConfigService(),
      fakeAiUsage(),
    );
  const respond = (
    content: unknown = output,
    extras: Record<string, unknown> = {},
  ) =>
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify(content) },
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            prompt_tokens_details: { cached_tokens: 30 },
          },
          ...extras,
        }),
        { status: 200 },
      ),
    );

  it('mock preserves text for deterministic processing and never calls the network or records paid work', async () => {
    process.env.CONTRACT_AI_ASSIST_PROVIDER_MODE = 'mock';
    const result = await provider().generate(input, 'run-id', TEST_AI_SUBJECT);
    expect(result.paid).toBe(false);
    expect(result.output.replacements).toEqual([]);
    expect(result.output.reviewNotes[0].message).toContain('mock');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('disabled never calls the network', async () => {
    process.env.CONTRACT_AI_ASSIST_PROVIDER_MODE = 'disabled';
    await expect(
      provider().generate(input, 'run-id', TEST_AI_SUBJECT),
    ).rejects.toMatchObject({
      reason: 'disabled',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses strict allowlists, untrusted-data framing, redirect protection and reported usage', async () => {
    respond();
    const result = await provider().generate(input, 'run-id', TEST_AI_SUBJECT);
    expect(result.usage).toEqual({
      inputTokens: 100,
      cachedInputTokens: 30,
      outputTokens: 20,
    });
    expect(result.paid).toBe(true);
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(request?.redirect).toBe('error');
    expect(request?.headers).toMatchObject({ 'Idempotency-Key': 'run-id' });
    const serialized = typeof request?.body === 'string' ? request.body : '';
    expect(serialized).toContain('DADOS NÃO CONFIÁVEIS');
    expect(serialized).toContain('"strict":true');
    expect(serialized).not.toContain('"bodyHtml"');
    const schema = contractAiAssistSchema(input.categoryOptions);
    expect(
      schema.schema.properties.replacements.items.properties.variable.enum,
    ).toContain('client.name');
    expect(
      schema.schema.properties.suggestions.properties.category.enum,
    ).toEqual(['category-id', null]);
  });

  it('records one priced agency cost row for the paid call', async () => {
    respond();
    const usage = fakeAiUsage();
    await new ContractAiAssistProvider(
      new ContractAiAssistConfigService(),
      usage,
    ).generate(input, 'run-id', TEST_AI_SUBJECT);
    expect(usage.entries).toMatchObject([
      {
        sourceDomain: 'agency.contracts',
        logicalType: 'contract_template_ai_assist',
        provider: 'openai',
        agencyClientId: null,
        outcome: 'succeeded',
        cost: { status: 'known', currency: 'USD', source: 'lyra_calculated' },
        metadata: {
          feature: 'agency.contract_assist',
          economicClass: 'agency',
        },
      },
    ]);
    expect(JSON.stringify(usage.entries)).not.toContain('ACME');
  });

  it.each([
    {
      ...output,
      replacements: [
        { originalText: 'ACME', variable: 'client.name', confidence: ['high'] },
      ],
    },
    {
      ...output,
      reviewNotes: [{ kind: ['ambiguous'], message: 'Check', excerpt: null }],
    },
    {
      ...output,
      replacements: [
        { originalText: 'ACME', variable: 'invented', confidence: 'high' },
      ],
    },
    { ...output, suggestions: { ...output.suggestions, category: 'invented' } },
    { ...output, bodyHtml: 'rewritten contract' },
    {
      ...output,
      suggestions: { ...output.suggestions, countryCode: 'Brazil' },
    },
  ])('rejects invalid paid output and preserves its usage', async (invalid) => {
    respond(invalid);
    await expect(
      provider().generate(input, 'run-id', TEST_AI_SUBJECT),
    ).rejects.toMatchObject({
      message: 'contract_ai_provider_failed',
      paid: true,
      usage: { inputTokens: 100, outputTokens: 20 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['refusal', 'length', 'invalid-json'])(
    'preserves paid usage on %s',
    async (kind) => {
      respond(output, {
        choices: [
          {
            finish_reason: kind === 'length' ? 'length' : 'stop',
            message:
              kind === 'refusal' ? { refusal: 'No' } : { content: '{broken' },
          },
        ],
      });
      await expect(
        provider().generate(input, 'run-id', TEST_AI_SUBJECT),
      ).rejects.toMatchObject({
        paid: true,
        usage: { cachedInputTokens: 30 },
      });
    },
  );

  it('does not retry rejected requests or expose provider response text', async () => {
    fetchMock.mockResolvedValue(
      new Response('sensitive provider detail', { status: 401 }),
    );
    await expect(
      provider().generate(input, 'run-id', TEST_AI_SUBJECT),
    ).rejects.toMatchObject({
      reason: 'request_rejected',
      paid: false,
      message: 'contract_ai_provider_failed',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('bounds retries on rate limit and server errors', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 429 }));
    await expect(
      provider().generate(input, 'run-id', TEST_AI_SUBJECT),
    ).rejects.toMatchObject({
      reason: 'rate_limited',
      paid: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }));
    respond();
    expect(
      (await provider().generate(input, 'run-id', TEST_AI_SUBJECT)).paid,
    ).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('v2 schema requires exactly 25 nullable defaults and valid enum values', () => {
    const schema = contractAiAssistSchema([]);
    expect(schema.name).toBe('contract_variables_v2');
    expect(schema.schema.properties.contractDefaults.required).toHaveLength(25);
    expect(schema.schema.properties.contractDefaults.required).toEqual(
      CONTRACT_DEFAULT_KEYS,
    );
  });
  it('normalizes invalid extracted values to null without rejecting paid work', async () => {
    respond({
      ...output,
      contractDefaults: {
        ...output.contractDefaults,
        'contract.city': 'São Paulo',
        'contract.dueDay': '32',
        'contract.autoRenewal': 'invented',
        'contract.adjustmentPercent': '10,1250',
        'contract.noticeDays': 'word',
        'service.businessHours': 'x'.repeat(2001),
      },
    });
    const result = await provider().generate(input, 'run-id', TEST_AI_SUBJECT);
    expect(result.paid).toBe(true);
    expect(result.output.contractDefaults).toMatchObject({
      'contract.city': 'São Paulo',
      'contract.dueDay': null,
      'contract.autoRenewal': null,
      'contract.adjustmentPercent': '10,1250',
      'contract.noticeDays': null,
      'service.businessHours': null,
    });
  });
  it('extra or missing defaults keys still invalidate paid response', async () => {
    for (const contractDefaults of [
      { ...output.contractDefaults, unknown: 'unsafe' },
      {},
    ]) {
      respond({ ...output, contractDefaults });
      await expect(
        provider().generate(input, 'run-id', TEST_AI_SUBJECT),
      ).rejects.toMatchObject({
        reason: 'invalid_response',
        paid: true,
      });
    }
  });

  it('maps network failures to a safe error', async () => {
    fetchMock.mockRejectedValue(new Error('secret'));
    await expect(
      provider().generate(input, 'run-id', TEST_AI_SUBJECT),
    ).rejects.toBeInstanceOf(ContractAiAssistProviderError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

it('does not invent zero token counts for missing or invalid usage', () => {
  expect(contractAiAssistProviderUsage({})).toEqual({
    inputTokens: undefined,
    cachedInputTokens: undefined,
    outputTokens: undefined,
  });
  expect(
    contractAiAssistProviderUsage({
      usage: { prompt_tokens: -1, completion_tokens: 1.5 },
    }).inputTokens,
  ).toBeUndefined();
  expect(
    contractAiAssistProviderUsage({
      usage: {
        prompt_tokens: 10,
        prompt_tokens_details: { cached_tokens: 100 },
      },
    }).cachedInputTokens,
  ).toBeUndefined();
});

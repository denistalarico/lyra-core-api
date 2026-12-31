import {
  AI_PRICE_CATALOG,
  findAiPrice,
  priceAiUsage,
  type AiPriceEntry,
} from './ai-price-catalog';

const price = (model: string) => findAiPrice('openai', model);
const amount = (result: ReturnType<typeof priceAiUsage>) =>
  result.status === 'known' ? result.amount : result.reason;

describe('AI price catalog', () => {
  it('prices each kind of token once, with exact decimals', () => {
    // 700×2 + 200×0.2 + 100×2.5 + 500×12 = 7690 per 1M
    expect(
      amount(
        priceAiUsage(price('gpt-5.6-terra'), {
          input_tokens: 1000,
          cached_input_tokens: 200,
          cache_write_tokens: 100,
          output_tokens: 500,
        }),
      ),
    ).toBe('0.007690');
    // 3 × 0.1 per 1M rounds down, 5 × 0.1 rounds half up.
    const luna = price('gpt-6-luna');
    expect(
      amount(priceAiUsage(luna, { input_tokens: 3, output_tokens: 0 })),
    ).toBe('0.000000');
    expect(
      amount(priceAiUsage(luna, { input_tokens: 5, output_tokens: 0 })),
    ).toBe('0.000001');
    expect(
      amount(
        priceAiUsage(price('gpt-6.2-astra'), {
          input_tokens: 123_456_789,
          output_tokens: 98_765_432,
        }),
      ),
    ).toBe('4938.271592');
  });

  it('prices audio by duration and marks a locally measured one as estimated', () => {
    const whisper = price('gpt-transcribe');
    expect(priceAiUsage(whisper, { audio_seconds: 90 })).toMatchObject({
      amount: '0.006750',
      source: 'lyra_calculated',
      unit: 'audio_second',
    });
    expect(
      priceAiUsage(
        whisper,
        { audio_seconds: 90 },
        { audioMeasuredLocally: true },
      ),
    ).toMatchObject({ amount: '0.006750', source: 'estimated' });
    // Reported tokens beat a duration Lyra measured: 100×3 + 20×1.25 + 50×5.
    expect(
      priceAiUsage(
        price('gpt-4o-mini-transcribe'),
        {
          audio_seconds: 90,
          input_tokens: 120,
          audio_input_tokens: 100,
          output_tokens: 50,
        },
        { audioMeasuredLocally: true },
      ),
    ).toMatchObject({ amount: '0.000575', source: 'lyra_calculated' });
  });

  it('never guesses: missing price, rate or usage stays unknown', () => {
    const tokens = { input_tokens: 10, output_tokens: 10 };
    expect(amount(priceAiUsage(price('some-model'), tokens))).toBe('unpriced');
    expect(amount(priceAiUsage(price('some-model'), {}))).toBe('usage_missing');
    expect(amount(priceAiUsage(price('gpt-5.6-terra'), {}))).toBe(
      'usage_missing',
    );
    expect(amount(priceAiUsage(price('gpt-transcribe'), {}))).toBe(
      'usage_missing',
    );
    // gpt-5.6-luna has no published cache write rate.
    expect(
      amount(
        priceAiUsage(price('gpt-5.6-luna'), {
          ...tokens,
          cache_write_tokens: 4,
        }),
      ),
    ).toBe('unpriced');
    expect(findAiPrice('openai-compatible', 'gpt-5.6-terra')).toBeNull();
  });

  it('keeps the price in force when the call was made', () => {
    const old = AI_PRICE_CATALOG.find((p) => p.model === 'gpt-5.6-terra')!;
    const next: AiPriceEntry = {
      ...old,
      version: 'next',
      effectiveFrom: '2027-06-01T00:00:00.000Z',
    };
    const at = (date: string, model = 'gpt-5.6-terra') =>
      findAiPrice('openai', model, new Date(date), [old, next])?.version;
    expect(at('2027-05-31T23:59:59Z')).toBe(old.version);
    expect(at('2027-06-01T00:00:00Z')).toBe('next');
    expect(at('2027-07-01T00:00:00Z', 'gpt-5.6-terra-2027-05-01')).toBe('next');
    expect(at('2026-01-01T00:00:00Z')).toBeUndefined();
  });
});

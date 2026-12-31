import pdfParse from 'pdf-parse';
import { boundAiRequest } from './ai-spend-estimate';

jest.mock('pdf-parse', () => jest.fn());

const chat = (content: unknown, extra: Record<string, unknown> = {}) => ({
  method: 'POST',
  body: JSON.stringify({
    model: 'gpt-5.6-terra',
    messages: [{ role: 'user', content }],
    ...extra,
  }),
});

const bound = (
  init: RequestInit,
  model = 'gpt-5.6-terra',
  audioSeconds?: number,
) =>
  boundAiRequest({
    feature: 'social.copy',
    provider: 'openai',
    model,
    init,
    audioSeconds,
  });

describe('spend ceiling of one request (AI-ECO-E2)', () => {
  it('adds an output ceiling only when the request names none', async () => {
    const added = await bound(chat('oi'));
    expect(JSON.parse(added.init.body as string)).toMatchObject({
      max_completion_tokens: 16_000,
    });
    const own = chat('oi', { max_completion_tokens: 100 });
    const kept = await bound(own);
    expect(kept.init).toBe(own);
    expect(Number(kept.usd)).toBeLessThan(Number(added.usd));
    const responses = await bound({
      body: JSON.stringify({ input: 'oi' }),
    });
    expect(JSON.parse(responses.init.body as string)).toMatchObject({
      max_output_tokens: 16_000,
    });
  });

  it('counts images apart from the size of their base64', async () => {
    const image = (size: number) =>
      chat([
        {
          type: 'image_url',
          image_url: { url: `data:image/png;base64,${'A'.repeat(size)}` },
        },
      ]);
    expect((await bound(image(10))).usd).toBe(
      (await bound(image(2_000_000))).usd,
    );
  });

  it('bounds a PDF by its pages, or not at all', async () => {
    const pdf = chat([
      {
        type: 'file',
        file: { file_data: 'data:application/pdf;base64,JVBERg==' },
      },
    ]);
    const parse = pdfParse as unknown as jest.Mock;
    parse.mockResolvedValueOnce({ numpages: 1 });
    const one = Number((await bound(pdf)).usd);
    parse.mockResolvedValueOnce({ numpages: 5 });
    expect(Number((await bound(pdf)).usd)).toBeGreaterThan(one);
    parse.mockRejectedValueOnce(new Error('bad pdf'));
    expect((await bound(pdf)).usd).toBeNull();
    parse.mockResolvedValueOnce({ numpages: 500 });
    expect((await bound(pdf)).usd).toBeNull();
  });

  it('bounds audio by its duration, or by the longest its bytes can hold', async () => {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(75_000)]), 'a.ogg');
    const init = { body: form };
    // 100 s at most by size, twice over, at US$ 0.0045 a minute.
    expect((await bound(init, 'gpt-transcribe')).usd).toBe('0.015000');
    expect((await bound(init, 'gpt-transcribe', 30)).usd).toBe('0.004500');
  });

  it('has no ceiling for what it cannot price or read', async () => {
    expect((await bound(chat('oi'), 'unknown-model')).usd).toBeNull();
    expect((await bound({ body: 'not json' })).usd).toBeNull();
    expect((await bound({})).usd).toBeNull();
    expect((await bound(chat('x'.repeat(300_000)))).usd).toBeNull();
    expect((await bound(chat([{ type: 'input_audio' }]))).usd).toBeNull();
  });
});

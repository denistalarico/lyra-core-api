import type { DataSource } from 'typeorm';
import { fakeAiUsage } from '../../ai-costs/testing/ai-usage.fake';
import { FormEmailAiExtractor } from './form-email-ai.extractor';

const scope = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  agencyClientId: null,
  companyContextId: null,
};

describe('Forms e-mail AI extraction attempt limit', () => {
  const env = { ...process.env };
  const realFetch = global.fetch;
  afterEach(() => {
    process.env = { ...env };
    global.fetch = realFetch;
  });

  function setup(attemptsToday: number) {
    process.env.OPENAI_API_KEY = 'test-key';
    process.env.FORMS_EMAIL_AI_MODE = 'live';
    process.env.FORMS_EMAIL_AI_DAILY_LIMIT = '2';
    const query = jest.fn<Promise<unknown[]>, [string]>((sql) =>
      Promise.resolve(
        sql.includes('count(*)') ? [{ count: attemptsToday }] : [],
      ),
    );
    const dataSource = {
      transaction: (work: (manager: unknown) => unknown) => work({ query }),
    } as unknown as DataSource;
    const call = jest.fn(() => Promise.reject(new Error('timeout')));
    global.fetch = call as unknown as typeof fetch;
    const usage = fakeAiUsage();
    return {
      extractor: new FormEmailAiExtractor(dataSource, usage),
      usage,
      query,
      call,
    };
  }

  const marked = (query: ReturnType<typeof setup>['query']) =>
    query.mock.calls.filter(([sql]) =>
      String(sql).includes('aiAttempted": true'),
    );

  it('counts a failed attempt before calling the provider', async () => {
    const { extractor, query, call, usage } = setup(1);
    const onAttempt = jest.fn();
    await expect(
      extractor.extract('Nome: Ana', scope, 'sub-1', onAttempt),
    ).resolves.toBeNull();
    expect(marked(query)).toHaveLength(1);
    expect(onAttempt).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(1);
    expect(usage.entries).toMatchObject([
      {
        sourceDomain: 'agency.forms',
        logicalId: 'sub-1',
        outcome: 'failed',
        cost: { status: 'unknown', reason: 'outcome_unknown' },
        metadata: { economicClass: 'platform' },
      },
    ]);
  });

  it('neither marks nor calls once the day is used up', async () => {
    const { extractor, query, call } = setup(2);
    const onAttempt = jest.fn();
    await expect(
      extractor.extract('Nome: Ana', scope, 'sub-1', onAttempt),
    ).resolves.toBeNull();
    expect(marked(query)).toHaveLength(0);
    expect(onAttempt).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });
});

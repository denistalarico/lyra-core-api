import { assertDisposableDevDatabase } from './dev-database-guard';

const safe = {
  NODE_ENV: 'development',
  AGENCY_DB_NAME: 'lyra_agency_test',
  DB_NAME: 'lyra_core_test',
  AGENCY_DB_HOST: '127.0.0.1',
  AGENCY_DB_PORT: '49152',
};

describe('assertDisposableDevDatabase', () => {
  it('accepts a disposable local database', () => {
    expect(() => assertDisposableDevDatabase(safe)).not.toThrow();
    expect(() =>
      assertDisposableDevDatabase({
        ...safe,
        AGENCY_DB_NAME: 'lyra_agency_dev',
      }),
    ).not.toThrow();
  });

  it.each([
    ['production database name', { AGENCY_DB_NAME: 'lyra_agency' }],
    ['missing database name', { AGENCY_DB_NAME: undefined }],
    ['production core name', { DB_NAME: 'lyra_core' }],
    ['production port', { AGENCY_DB_PORT: '5433' }],
    ['missing port', { AGENCY_DB_PORT: undefined }],
    ['remote host', { AGENCY_DB_HOST: 'db.example.com' }],
    ['production NODE_ENV', { NODE_ENV: 'production' }],
  ])('refuses %s', (_label, override) => {
    expect(() => assertDisposableDevDatabase({ ...safe, ...override })).toThrow(
      'unsafe_dev_database',
    );
  });
});

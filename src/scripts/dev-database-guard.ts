/**
 * Refuses to let a development script touch anything but a disposable local
 * database. Nothing is defaulted: the data source defaults of the other
 * scripts point at production names and the 5433 production port.
 */
export function assertDisposableDevDatabase(env: NodeJS.ProcessEnv): void {
  const problems: string[] = [];
  const disposable = /_(test|dev)$/;

  if (env.NODE_ENV === 'production') {
    problems.push('NODE_ENV=production');
  }
  for (const key of ['AGENCY_DB_NAME', 'DB_NAME'] as const) {
    const name = env[key]?.trim();
    if (!name || !disposable.test(name)) {
      problems.push(`${key} must end with _test or _dev`);
    }
  }
  const host = env.AGENCY_DB_HOST?.trim();
  if (host !== '127.0.0.1' && host !== 'localhost') {
    problems.push('AGENCY_DB_HOST must be 127.0.0.1 or localhost');
  }
  const port = env.AGENCY_DB_PORT?.trim();
  if (!port || !/^\d+$/.test(port) || port === '5433') {
    problems.push('AGENCY_DB_PORT must be explicit and not 5433');
  }

  if (problems.length > 0) {
    throw new Error(`unsafe_dev_database: ${problems.join('; ')}`);
  }
}

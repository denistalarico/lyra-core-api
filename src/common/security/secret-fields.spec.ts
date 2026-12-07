import { findSecretPaths } from './secret-fields';

describe('findSecretPaths (F0.5-A, SEC-F8)', () => {
  it('flags secret-looking keys at any depth, without returning values', () => {
    const paths = findSecretPaths(
      {
        environment: 'producao_restrita',
        auth: { clientSecret: 'x', api_key: 'y', nested: [{ password: 'z' }] },
        certificatePfx: 'AAAA',
        senhaPortal: 'w',
        pin: '1234',
      },
      'providerConfig',
    );
    expect(paths).toEqual([
      'providerConfig.auth.clientSecret',
      'providerConfig.auth.api_key',
      'providerConfig.auth.nested[0].password',
      'providerConfig.certificatePfx',
      'providerConfig.senhaPortal',
      'providerConfig.pin',
    ]);
    expect(paths.join(' ')).not.toMatch(/AAAA|1234/);
  });

  it('flags PEM blocks and Authorization values under innocent keys', () => {
    expect(
      findSecretPaths({
        note: '-----BEGIN PRIVATE KEY-----\nMIIE...',
        header: 'Bearer abcdefghijkl',
      }),
    ).toEqual(['note', 'header']);
  });

  it('accepts ordinary provider settings', () => {
    expect(
      findSecretPaths({
        environment: 'producao_restrita',
        series: '900',
        mapping: { shipping: true, keyboard: 'pt-BR' },
        municipalityIbge: '3550308',
      }),
    ).toEqual([]);
    expect(findSecretPaths(undefined)).toEqual([]);
  });
});

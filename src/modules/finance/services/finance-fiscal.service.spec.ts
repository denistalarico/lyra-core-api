import { BadRequestException } from '@nestjs/common';
import { FinanceFiscalService } from './finance-fiscal.service';

/** F0.5-A (SEC-F8): no secret in the fiscal profile's free configuration. */
describe('FinanceFiscalService.updateProfile — free configuration (F0.5-A)', () => {
  const ctx = { tenantId: 't1', workspaceId: 'w1' } as never;

  function build() {
    const repo = {
      upsert: jest.fn(() => Promise.resolve()),
      findOneByOrFail: jest.fn(() => Promise.resolve({ id: 'p1' })),
    };
    return { service: new FinanceFiscalService(repo as never), repo };
  }

  it.each([
    [{ providerConfig: { clientSecret: 'x' } }, 'providerConfig.clientSecret'],
    [
      { providerConfig: { auth: { password: 'x' } } },
      'providerConfig.auth.password',
    ],
    [{ metadata: { pfx: 'MIIK...' } }, 'metadata.pfx'],
  ])('refuses %j without echoing the value', async (dto, path) => {
    const { service, repo } = build();
    const error = await service
      .updateProfile(ctx, dto as never)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toContain(path);
    expect((error as Error).message).not.toMatch(/MIIK|: x/);
    expect(repo.upsert).not.toHaveBeenCalled();
  });

  it('saves ordinary provider settings and secondary CNAEs', async () => {
    const { service, repo } = build();
    await service.updateProfile(ctx, {
      providerConfig: { environment: 'producao_restrita', series: '900' },
      secondaryCnaes: ['7319002', '6201501'],
    });
    expect(repo.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        providerConfig: { environment: 'producao_restrita', series: '900' },
        secondaryCnaes: ['7319002', '6201501'],
      }),
      ['tenantId', 'workspaceId'],
    );
  });
});

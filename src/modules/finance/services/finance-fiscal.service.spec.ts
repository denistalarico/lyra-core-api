import { BadRequestException } from '@nestjs/common';
import { FinanceFiscalService } from './finance-fiscal.service';

/** F0.5-A (SEC-F8): no secret in the fiscal profile's free configuration. */
describe('FinanceFiscalService.updateProfile — free configuration (F0.5-A)', () => {
  const ctx = { tenantId: 't1', workspaceId: 'w1' } as never;

  function build(
    current: { cnae: string | null; secondaryCnaes: string[] } = {
      cnae: null,
      secondaryCnaes: [],
    },
  ) {
    const repo = {
      manager: {
        transaction: jest.fn(
          (callback: (manager: { getRepository: () => unknown }) => unknown) =>
            callback({ getRepository: () => repo }),
        ),
      },
      findOne: jest.fn(async () => current),
      upsert: jest.fn((_value: unknown, _keys: string[]) => Promise.resolve()),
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

  it('preserves historical codes when saving unrelated fields or adding an official secondary code', async () => {
    const current = { cnae: '1234-5/67', secondaryCnaes: ['0000000'] };
    const { service, repo } = build(current);

    await service.updateProfile(ctx, {
      ...current,
      cnae: '1234567',
      municipalRegistration: '42',
    });
    expect(repo.findOne).toHaveBeenCalledWith({
      where: { tenantId: 't1', workspaceId: 'w1' },
      lock: { mode: 'pessimistic_write' },
    });
    expect(repo.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cnae: undefined,
        secondaryCnaes: undefined,
        municipalRegistration: '42',
      }),
      ['tenantId', 'workspaceId'],
    );

    await service.updateProfile(ctx, {
      secondaryCnaes: ['0000000', '0111-3/01'],
    });
    expect(repo.upsert.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({
        secondaryCnaes: ['0000000', '0111301'],
      }),
    );
  });

  it('rejects unknown new codes, including a historical secondary moved to principal', async () => {
    const { service, repo } = build({
      cnae: '0111301',
      secondaryCnaes: ['0000000'],
    });
    await expect(
      service.updateProfile(ctx, { cnae: '0000000' }),
    ).rejects.toThrow('catálogo oficial');
    await expect(
      service.updateProfile(ctx, { secondaryCnaes: ['0000001'] }),
    ).rejects.toThrow('catálogo oficial');
    await expect(
      service.updateProfile(ctx, { secondaryCnaes: ['0111301'] }),
    ).rejects.toThrow('distintos');
    await expect(
      service.updateProfile(ctx, { secondaryCnaes: ['0111302', '0111-3/02'] }),
    ).rejects.toThrow('distintos');
    expect(repo.upsert).not.toHaveBeenCalled();
  });

  it('allows clearing or replacing the main CNAE and removing historical secondary codes', async () => {
    const { service, repo } = build({
      cnae: '0000000',
      secondaryCnaes: ['0000001'],
    });
    await service.updateProfile(ctx, { cnae: null, secondaryCnaes: [] });
    expect(repo.upsert.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({ cnae: null, secondaryCnaes: [] }),
    );
    await service.updateProfile(ctx, { cnae: '0111-3/01' });
    expect(repo.upsert.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({ cnae: '0111301' }),
    );
  });
});

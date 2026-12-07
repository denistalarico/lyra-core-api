import { ForbiddenException } from '@nestjs/common';
import { FinanceBrazilTaxRegime } from '../finance/enums';
import { AgencySettingsService } from './agency-settings.service';

jest.mock('otplib', () => ({
  generateSecret: jest.fn(),
  generateURI: jest.fn(),
  verify: jest.fn(),
}));

/**
 * F0.5-A (FIS-PERM): PATCH /agency/settings/finance is open to the Admin
 * (billing), but the tax regime lives in the fiscal profile, Owner only.
 */
describe('AgencySettingsService.patchFinance — fiscal regime (F0.5-A)', () => {
  const STOP = new Error('transaction reached');

  function build(current: FinanceBrazilTaxRegime | null, allowed: boolean) {
    const service = Object.create(
      AgencySettingsService.prototype,
    ) as AgencySettingsService;
    const transaction = jest.fn(() => Promise.reject(STOP));
    const can = jest.fn(() => Promise.resolve(allowed));
    Object.assign(service, {
      financeRepo: {
        manager: {
          findOneBy: jest.fn(() =>
            Promise.resolve(current ? { brazilTaxRegime: current } : null),
          ),
          transaction,
        },
      },
      platformPermissionService: { can },
    });
    return { service, transaction, can };
  }

  const dto = (fiscalRegime: FinanceBrazilTaxRegime) =>
    ({
      currency: 'BRL',
      country: 'BR',
      defaultPaymentTerms: '30 dias',
      fiscalRegime,
    }) as never;

  it('refuses a regime change by someone without the fiscal permission', async () => {
    const { service, transaction, can } = build(
      FinanceBrazilTaxRegime.SimplesNacional,
      false,
    );
    await expect(
      service.patchFinance('t1', 'w1', dto(FinanceBrazilTaxRegime.Mei), {
        userId: 'admin-1',
        role: 'admin',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(can).toHaveBeenCalledWith(
      { tenantId: 't1', workspaceId: 'w1', userId: 'admin-1', role: 'admin' },
      'agency.finance.fiscal.manage.owner_only',
    );
    expect(transaction).not.toHaveBeenCalled();
  });

  it('lets the Admin save billing settings when the regime does not change', async () => {
    const { service, transaction, can } = build(
      FinanceBrazilTaxRegime.SimplesNacional,
      false,
    );
    await expect(
      service.patchFinance(
        't1',
        'w1',
        dto(FinanceBrazilTaxRegime.SimplesNacional),
        { userId: 'admin-1', role: 'admin' },
      ),
    ).rejects.toBe(STOP);
    expect(can).not.toHaveBeenCalled();
    expect(transaction).toHaveBeenCalled();
  });

  it('lets the Owner change the regime, MEI included', async () => {
    const { service, transaction } = build(null, true);
    await expect(
      service.patchFinance('t1', 'w1', dto(FinanceBrazilTaxRegime.Mei), {
        userId: 'owner-1',
        role: 'owner',
      }),
    ).rejects.toBe(STOP);
    expect(transaction).toHaveBeenCalled();
  });
});

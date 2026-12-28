import { ForbiddenException } from '@nestjs/common';
import { firstValueFrom, of } from 'rxjs';
import { ContractValuesInterceptor } from './contract-values.interceptor';
import { ContractsController } from './contracts.controller';

describe('D4 — contract values require the Finance module', () => {
  const interceptor = new ContractValuesInterceptor();
  const record = {
    id: 'c1',
    title: 'Contrato',
    status: 'signed',
    variablesData: { monthlyValue: '5000' },
    generatedHtml: '<p>R$ 5.000</p>',
    metadata: { paymentMode: 'monthly' },
    documents: [{ id: 'd1' }],
  };
  const run = (
    handler: keyof ContractsController,
    finance: string | null,
    body: unknown = record,
  ) =>
    interceptor.intercept(
      {
        switchToHttp: () => ({
          getRequest: () => ({ moduleAccess: { finance } }),
        }),
        getHandler: () => ContractsController.prototype[handler],
      } as never,
      { handle: () => of(body) },
    );

  it('shows title, status and dates only, in the list and in the detail', async () => {
    for (const [handler, body] of [
      ['findContract', record],
      ['listContracts', [record]],
    ] as const) {
      const result = JSON.stringify(
        await firstValueFrom(run(handler, null, body)),
      );
      expect(result).toContain('"title":"Contrato"');
      expect(result).not.toMatch(/5000|5\.000|monthly|d1/);
    }
  });

  it('refuses documents and every write on a record', () => {
    for (const handler of [
      'createContract',
      'createContractFromTemplate',
      'updateContract',
      'renew',
      'generateContractHtml',
      'listDocuments',
      'getContractDocumentFile',
      'listEvents',
      'addParty',
    ] as const)
      expect(() => run(handler, null)).toThrow(ForbiddenException);
  });

  it('leaves templates and people with Finance untouched', async () => {
    await expect(firstValueFrom(run('listTemplates', null))).resolves.toBe(
      record,
    );
    await expect(firstValueFrom(run('findContract', 'member'))).resolves.toBe(
      record,
    );
    await expect(
      firstValueFrom(run('updateContract', 'manager')),
    ).resolves.toBe(record);
  });
});

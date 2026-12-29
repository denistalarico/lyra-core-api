import { ContactEntity } from '../contacts/entities/contact.entity';
import { randomUUID } from 'node:crypto';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { ClientAreaContext } from '../client-area/client-area.types';
import { FinanceInvoice, FinanceInvoiceLine } from '../finance/entities';
import {
  ClientAgencyBillingService,
  billingScope,
  invoiceView,
} from './client-agency-billing.service';
const context = {
  role: 'client_owner',
  tenantId: randomUUID(),
  workspaceId: randomUUID(),
  agencyClientId: randomUUID(),
  companyContextId: randomUUID(),
  userId: randomUUID(),
} as ClientAreaContext;
const id = randomUUID(),
  contact = randomUUID();
const row = Object.assign(new FinanceInvoice(), {
  id,
  tenantId: context.tenantId,
  workspaceId: context.workspaceId,
  customerId: contact,
  status: 'issued',
  invoiceNumber: 'INV-1',
  totalAmount: '10.00',
  metadata: { internalSecret: true },
  notes: 'Internal',
});
function setup(invoice: object | null = row) {
  const db = {
    getRepository: (entity: unknown) =>
      entity === FinanceInvoice
        ? { findOne: () => Promise.resolve(invoice) }
        : { find: () => Promise.resolve([]) },
    query: () => Promise.resolve([]),
  };
  return new ClientAgencyBillingService(
    db as never,
    {
      companyCustomerIds: () =>
        Promise.resolve([context.agencyClientId, contact]),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
}
describe('CA9 Owner billing facade', () => {
  it('projects written-off value separately from cash without exposing loss evidence', () => {
    const invoice = invoiceView({
      ...row,
      totalAmount: '1000',
      paidAmount: '300',
      writtenOffAmount: '700',
      balanceDue: '0',
    } as FinanceInvoice);
    expect(invoice).toMatchObject({
      paidAmount: '300',
      writtenOffAmount: '700',
      balanceDue: '0',
    });
    expect(invoice).not.toHaveProperty('reason');
    expect(invoice).not.toHaveProperty('evidence');
  });
  it('rejects members even when they claim a module level', () => {
    const member = {
      ...context,
      role: 'client_member' as const,
      accountRole: 'client_member' as const,
      permissions: new Set<never>(),
    };
    expect(() => billingScope(member)).toThrow(ForbiddenException);
    // F2 — the Financeiro responsibility opens it, through the permission.
    expect(
      billingScope({
        ...member,
        permissions: new Set(['client_area.agency_billing.view']),
      }),
    ).toMatchObject({ agencyClientId: context.agencyClientId });
  });
  it('returns only the Pix key and type of the primary account', async () => {
    const account = (pixKey: string | null, extra: object = {}) => ({
      isPrimary: false,
      active: true,
      bankDetails: { pixKey, pixKeyType: 'email', accountNumber: '123' },
      ...extra,
    });
    const pix = (accounts: object[]) =>
      new ClientAgencyBillingService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { listBankAccounts: () => Promise.resolve(accounts) } as never,
      ).paymentPix(context);
    expect(
      await pix([
        account('other@x.com'),
        account('inactive@x.com', { isPrimary: true, active: false }),
        account(' main@x.com ', { isPrimary: true }),
      ]),
    ).toEqual({ key: 'main@x.com', keyType: 'email' });
    expect(await pix([account(null, { isPrimary: true })])).toBeNull();
    expect(await pix([])).toBeNull();
  });
  it('uses ID-only ownership, denies foreign and missing invoice IDs, omits internal fields', async () => {
    expect((await setup().invoice(context, id)).invoice).toMatchObject({
      id,
      totalAmount: '10.00',
    });
    expect(invoiceView(row as FinanceInvoice)).not.toHaveProperty('notes');
    expect(invoiceView(row as FinanceInvoice)).not.toHaveProperty('metadata');
    await expect(
      setup({ ...row, customerId: randomUUID() }).invoice(context, id),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(setup(null).invoice(context, id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(setup().invoice(context, 'invalid')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
  it('projects invoice lines and payments individually', async () => {
    const db = {
      getRepository: (entity: unknown) =>
        entity === FinanceInvoice
          ? { findOne: () => Promise.resolve(row) }
          : entity === FinanceInvoiceLine
            ? {
                find: () =>
                  Promise.resolve([
                    {
                      id: 'line',
                      description: 'Service',
                      quantity: '1',
                      unitPrice: '10',
                      costCenterId: 'private',
                      metadata: { secret: true },
                    },
                  ]),
              }
            : {},
      query: () =>
        Promise.resolve([
          {
            amount: '10',
            currency: 'BRL',
            paymentDate: '2026-10-18',
            method: 'pix',
            status: 'completed',
            externalReference: 'secret',
          },
        ]),
    };
    const service = new ClientAgencyBillingService(
      db as never,
      {
        companyCustomerIds: () =>
          Promise.resolve([context.agencyClientId, contact]),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const result = await service.invoice(context, id);
    expect(result.lines[0]).not.toHaveProperty('metadata');
    expect(result.lines[0]).not.toHaveProperty('costCenterId');
    expect(result.payments[0]).not.toHaveProperty('externalReference');
  });
  it('uses the existing renderer with safe invoice fields and the invoice customer identity, not the selected company', async () => {
    const renderInvoicePdf = jest.fn<
      Promise<Buffer>,
      [{ invoice: FinanceInvoice; lines: FinanceInvoiceLine[] }]
    >(() => Promise.resolve(Buffer.from('%PDF-safe')));
    const db = {
      getRepository: (entity: unknown) =>
        entity === FinanceInvoice
          ? { findOne: () => Promise.resolve(row) }
          : entity === ContactEntity
            ? {
                findOne: () =>
                  Promise.resolve({ displayName: 'Invoice Company B' }),
              }
            : {
                find: () =>
                  Promise.resolve([
                    {
                      id: 'line',
                      description: 'Service',
                      costCenterId: 'secret',
                      metadata: { internal: true },
                    },
                  ]),
              },
      query: () => Promise.resolve([]),
    };
    const service = new ClientAgencyBillingService(
      db as never,
      {
        companyCustomerIds: () =>
          Promise.resolve([context.agencyClientId, contact]),
      } as never,
      {
        getDefaultLayout: () => Promise.resolve({ layoutType: 'standard' }),
        getSystemTemplateForType: () => Promise.resolve({}),
      } as never,
      { renderInvoicePdf } as never,
      {} as never,
      { listBankAccounts: () => Promise.resolve([]) } as never,
    );
    expect(
      (
        await service.invoicePdf(
          { ...context, companyDisplayName: 'Selected Company A' },
          id,
        )
      ).buffer.toString(),
    ).toBe('%PDF-safe');
    const [payload] = renderInvoicePdf.mock.calls[0];
    expect(payload.invoice.metadata).toEqual({
      customerName: 'Invoice Company B',
    });
    expect(payload.invoice.notes).toBeNull();
    expect(payload.lines[0].metadata).toBeUndefined();
    expect(payload.lines[0].costCenterId).toBeUndefined();
  });
});

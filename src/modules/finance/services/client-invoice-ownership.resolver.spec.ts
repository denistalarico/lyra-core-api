import {
  ClientInvoiceOwnershipResolver,
  resolveClientInvoiceOwnership,
} from './client-invoice-ownership.resolver';
describe('CA9 canonical invoice ownership', () => {
  it('maps only unambiguous IDs, including legacy and company contacts, never display names', async () => {
    const clients = [
      {
        id: 'a',
        contactId: 'contact-a',
        metadata: { contactId: 'legacy-a' },
        displayName: 'Same',
      },
      { id: 'b', contactId: 'shared', metadata: {}, displayName: 'Same' },
    ];
    const companies = [
      { agencyClientId: 'a', companyContactId: 'company-a' },
      { agencyClientId: 'a', companyContactId: 'shared' },
      { agencyClientId: 'a', companyContactId: 'b' },
    ];
    const owners = await resolveClientInvoiceOwnership(
      { find: () => Promise.resolve(clients) } as never,
      { find: () => Promise.resolve(companies) } as never,
      { tenantId: 't', workspaceId: 'w' },
    );
    expect([...owners]).toEqual([
      ['contact-a', 'a'],
      ['legacy-a', 'a'],
      ['company-a', 'a'],
    ]);
    expect(owners.has('shared')).toBe(false);
    expect(owners.has('Same')).toBe(false);
  });
});

describe('ClientInvoiceOwnershipResolver.companyCustomerIds', () => {
  it('never hands one company the contacts of a sibling company', async () => {
    const resolver = new ClientInvoiceOwnershipResolver(
      {
        find: () =>
          Promise.resolve([
            { id: 'client', contactId: 'contact-b', metadata: {} },
            { id: 'other', contactId: 'contact-other', metadata: {} },
          ]),
      } as never,
      {
        find: () =>
          Promise.resolve([
            {
              id: 'a',
              agencyClientId: 'client',
              companyContactId: 'contact-a',
            },
            {
              id: 'b',
              agencyClientId: 'client',
              companyContactId: 'contact-b',
            },
          ]),
      } as never,
    );
    const ids = (companyContextId: string, sharedBilling = false) =>
      resolver.companyCustomerIds({
        sharedBilling,
        tenantId: 't',
        workspaceId: 'w',
        agencyClientId: 'client',
        companyContextId,
      });
    expect((await ids('a')).sort()).toEqual(['client', 'contact-a']);
    expect((await ids('b')).sort()).toEqual(['client', 'contact-b']);
    // CA9: the client's Owner still reads billing across its companies.
    expect((await ids('a', true)).sort()).toEqual([
      'client',
      'contact-a',
      'contact-b',
    ]);
  });
});

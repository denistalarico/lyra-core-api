import { BadRequestException } from '@nestjs/common';
import type { RequestContext } from '../../common/context/request-context.interface';
import { LeadFlowAgendaSpecialDatesService } from './leadflow-agenda-special-dates.service';

const agency: RequestContext = { tenantId: 't1', workspaceId: 'w1' };
const company: RequestContext = {
  tenantId: 't1',
  workspaceId: 'w1',
  managedContext: {
    productKey: 'leadflow',
    operatingMode: 'client',
    clientId: 'c1',
    companyContextId: 'cc1',
    managedTenantId: null,
  },
};

function build(row: Record<string, unknown> | null) {
  const findOne = jest.fn((options: { where: Record<string, unknown> }) =>
    Promise.resolve(options && row),
  );
  const service = new LeadFlowAgendaSpecialDatesService({
    findOne,
  } as never);
  return { service, findOne };
}

const row = (country: string | null, mode: string | null) => ({
  businessModeKey: mode,
  companyContextPublished: country ? { contact: { address: { country } } } : {},
  companyContextDraft: {},
});

describe('LeadFlowAgendaSpecialDatesService', () => {
  it('resolves holidays and mode dates for the company country and mode', async () => {
    const { service } = build(row('BR', 'clinics_esthetics'));
    const items = await service.list(company, '2026-04-01', '2026-10-31');

    expect(items.find((i) => i.key === 'br_tiradentes')).toMatchObject({
      date: '2026-04-21',
      kind: 'holiday',
      country: 'BR',
    });
    expect(items.find((i) => i.key === 'br_corpus_christi')?.kind).toBe(
      'optional_holiday',
    );
    expect(items.find((i) => i.key === 'br_dentist_day')?.kind).toBe(
      'business_mode',
    );
    // Not a closing day and not the mode's own: never listed.
    expect(items.find((i) => i.key === 'br_mothers_day')).toBeUndefined();
  });

  it('labels an observed US weekday', async () => {
    const { service } = build(row('US', null));
    const items = await service.list(agency, '2026-07-01', '2026-07-10');
    expect(items.map((i) => `${i.date} ${i.label}`)).toEqual([
      '2026-07-03 Independence Day (observado)',
      '2026-07-04 Independence Day',
    ]);
  });

  it('scopes the settings read to the company and defaults to Brazil', async () => {
    const { service, findOne } = build(null);
    const items = await service.list(company, '2026-09-01', '2026-09-30');
    expect(items.map((i) => i.key)).toEqual(['br_independence']);
    expect(findOne.mock.calls[0][0].where).toMatchObject({
      tenantId: 't1',
      workspaceId: 'w1',
      agencyClientId: 'c1',
      companyContextId: 'cc1',
    });
  });

  it('reads the agency scope with explicit IS NULL filters', async () => {
    const { service, findOne } = build(null);
    await service.list(agency, '2026-09-01', '2026-09-30');
    const where = findOne.mock.calls[0][0].where;
    expect(where.agencyClientId).toBeDefined();
    expect(where.agencyClientId).not.toBeNull();
    expect(where.companyContextId).not.toBeNull();
  });

  it.each([
    [undefined, '2026-01-31'],
    ['2026-01-01', undefined],
    ['01/01/2026', '2026-01-31'],
    ['2026-02-30', '2026-03-05'],
    ['2026-03-01', '2026-02-01'],
    ['2026-01-01', '2028-01-01'],
  ])('rejects the period %s .. %s', async (from, to) => {
    const { service } = build(null);
    await expect(
      service.list(agency, from as string, to as string),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

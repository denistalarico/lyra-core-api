import { IsNull, type Repository } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import type { FormEntity } from '../../forms/entities/form.entity';
import type {
  LeadFlowBusinessModeTemplateEntity,
  LeadFlowClientSettingsEntity,
} from '../../leadflow-settings/entities';
import { CrmOpportunityFieldCatalogService } from './crm-opportunity-field-catalog.service';

const ctx = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
} as RequestContext;

function build(
  template: Partial<LeadFlowBusinessModeTemplateEntity> | null,
  settings: Partial<LeadFlowClientSettingsEntity> | null = null,
) {
  const findOne = jest.fn().mockResolvedValue(template);
  const repository = {
    findOne,
  } as unknown as Repository<LeadFlowBusinessModeTemplateEntity>;
  const settingsFindOne = jest.fn().mockResolvedValue(settings);
  const settingsRepository = {
    findOne: settingsFindOne,
  } as unknown as Repository<LeadFlowClientSettingsEntity>;
  const formsFind = jest.fn().mockResolvedValue([]);
  return {
    service: new CrmOpportunityFieldCatalogService(
      repository,
      settingsRepository,
      { find: formsFind } as unknown as Repository<FormEntity>,
    ),
    findOne,
    settingsFindOne,
    formsFind,
  };
}

describe('CrmOpportunityFieldCatalogService', () => {
  it('offers only the selected company’s LeadFlow forms in the automation catalog', async () => {
    const { service, formsFind } = build(null);
    formsFind.mockResolvedValue([
      { id: 'form-1', name: 'Orçamentos', destination: { target: 'leadflow_crm' } },
      { id: 'form-2', name: 'Vendas', destination: { target: 'agency_sales' } },
    ]);

    const catalog = await service.listFields(
      { ...ctx, managedContext: {
        productKey: 'leadflow',
        operatingMode: 'client',
        clientId: 'client-1',
        companyContextId: 'company-1',
        managedTenantId: null,
      } },
      null,
      { forAutomationRules: true },
    );

    expect(formsFind).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenantId: 'tenant-1', workspaceId: 'workspace-1', agencyClientId: 'client-1', companyContextId: 'company-1' },
    }));
    expect(catalog.fields.find((spec) => spec.key === 'metadata.formId')?.options)
      .toEqual([{ value: 'form-1', label: 'Orçamentos' }]);

    await service.listFields(ctx, null, { forAutomationRules: true });
    expect(formsFind).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { tenantId: 'tenant-1', workspaceId: 'workspace-1', agencyClientId: IsNull(), companyContextId: IsNull() },
    }));
  });

  it('returns core fields when no business mode is given', async () => {
    const { service, findOne, formsFind } = build(null);

    const catalog = await service.listFields(ctx, null);

    expect(catalog.businessModeResolved).toBe(false);
    // No mode means no business-mode qualification fields, but core and the
    // always-available Lead Score projection fields are still offered.
    expect(
      catalog.fields.every((spec) => spec.origin !== 'business_mode'),
    ).toBe(true);
    expect(catalog.fields.some((spec) => spec.key === 'leadScore.band')).toBe(
      true,
    );
    expect(findOne).not.toHaveBeenCalled();
    expect(formsFind).not.toHaveBeenCalled();
  });

  it('still returns core fields when the mode cannot be found', async () => {
    // Refusing outright would leave the settings page unusable for a client
    // whose Business Mode was never configured.
    const { service } = build(null);

    const catalog = await service.listFields(ctx, 'real_estate');

    expect(catalog.businessModeKey).toBe('real_estate');
    expect(catalog.businessModeResolved).toBe(false);
    expect(catalog.fields.length).toBeGreaterThan(0);
  });

  it('adds the qualification fields declared by the mode', async () => {
    const { service } = build({
      qualificationFields: [
        { key: 'tipo_de_imovel', label: 'Tipo de imóvel', required: true },
      ],
    } as Partial<LeadFlowBusinessModeTemplateEntity>);

    const catalog = await service.listFields(ctx, 'real_estate');

    expect(catalog.businessModeResolved).toBe(true);
    expect(catalog.fields).toContainEqual(
      expect.objectContaining({
        key: 'businessContext.tipo_de_imovel',
        label: 'Tipo de imóvel',
        essential: true,
      }),
    );
  });

  it('prefers a tenant template over the official one', async () => {
    const { service, findOne } = build({
      qualificationFields: [],
    } as unknown as Partial<LeadFlowBusinessModeTemplateEntity>);

    await service.listFields(ctx, 'real_estate');

    const first = findOne.mock.calls[0] as [{ where: { tenantId: unknown } }];
    expect(first[0].where.tenantId).toBe('tenant-1');
    expect(findOne).toHaveBeenCalledTimes(1);
  });

  describe('essentialFields', () => {
    it('reports non-resolution instead of an empty list that looks complete', async () => {
      // "No essential fields" and "we could not find the mode" must not read
      // the same way — the Lead Score treats them very differently.
      const { service } = build(null);

      const result = await service.essentialFields(ctx, 'real_estate');

      expect(result.resolved).toBe(false);
      expect(result.fields).toEqual([]);
    });

    it('returns only the fields the mode marked as required', async () => {
      const { service } = build({
        qualificationFields: [
          { key: 'a', label: 'Campo A', required: true },
          { key: 'b', label: 'Campo B', required: false },
        ],
      } as Partial<LeadFlowBusinessModeTemplateEntity>);

      const result = await service.essentialFields(ctx, 'real_estate');

      expect(result.resolved).toBe(true);
      expect(result.fields.map((spec) => spec.key)).toEqual([
        'businessContext.a',
      ]);
    });
  });

  describe('policy catalog', () => {
    it('keeps contact and product fields out of the default catalog', async () => {
      const { service, settingsFindOne } = build(null);

      const catalog = await service.listFields(ctx, null);

      expect(
        catalog.fields.some((spec) => spec.key.startsWith('contact.')),
      ).toBe(false);
      expect(catalog.productOffers).toBeUndefined();
      expect(settingsFindOne).not.toHaveBeenCalled();
    });

    it('offers the contact fields and the registered products to policies', async () => {
      const { service } = build(null, {
        companyContextPublished: {
          offers: [
            { name: 'Gestão de tráfego', price: 'R$ 1.000' },
            'Site institucional',
            { name: 'Gestão de tráfego' },
          ],
        },
      } as unknown as Partial<LeadFlowClientSettingsEntity>);

      const catalog = await service.listFields(ctx, null, {
        forPolicies: true,
      });

      const keys = catalog.fields.map((spec) => spec.key);
      expect(keys).toEqual(
        expect.arrayContaining([
          'contact.type',
          'contact.documentNumber',
          'contact.address.city',
          'businessContext.service',
        ]),
      );
      expect(catalog.productOffers).toEqual([
        'Gestão de tráfego',
        'Site institucional',
      ]);
    });
  });
});

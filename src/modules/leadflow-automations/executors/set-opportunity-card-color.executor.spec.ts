import { ConflictException } from '@nestjs/common';
import type { CrmService } from '../../crm/crm.service';
import type { CrmOpportunityCommandService } from '../../crm/services/crm-opportunity-command.service';
import type { CrmOpportunityFieldCatalogService } from '../../crm/services/crm-opportunity-field-catalog.service';
import { SetOpportunityCardColorExecutor } from './set-opportunity-card-color.executor';

function build(
  opportunity: Record<string, unknown> = {
    id: 'opportunity-1',
    source: 'whatsapp',
    priority: 'high',
    cardColor: null,
    rowVersion: 3,
  },
  updateOpportunity: jest.Mock = jest.fn().mockResolvedValue({}),
) {
  const crm = {
    getOpportunity: jest.fn().mockResolvedValue(opportunity),
  } as unknown as CrmService;
  const command = {
    updateOpportunity,
  } as unknown as CrmOpportunityCommandService;
  const fields = {
    isAddressable: jest.fn().mockReturnValue(true),
  } as unknown as CrmOpportunityFieldCatalogService;
  return {
    executor: new SetOpportunityCardColorExecutor(crm, command, fields),
    updateOpportunity,
  };
}

const request = (rules: unknown[], scope: Record<string, unknown> = {}) =>
  ({
    tenantId: 'tenant-1',
    workspaceId: 'workspace-1',
    automationId: 'automation-1',
    correlationId: 'correlation-1',
    idempotencyKey: 'key-1',
    payload: { opportunityId: 'opportunity-1', rules, ...scope },
  }) as never;

const whatsapp = {
  field: 'source',
  operator: 'equals',
  value: 'whatsapp',
  color: '#22C55E',
};
const urgent = {
  field: 'priority',
  operator: 'equals',
  value: 'high',
  color: '#EF4444',
};

describe('SetOpportunityCardColorExecutor', () => {
  it('matches a specific form ahead of a general origin in the same company', async () => {
    const { executor, updateOpportunity } = build({
      id: 'opportunity-1', source: 'form', metadata: { formId: 'form-2' },
    });

    const result = await executor.execute(request([
      { ...whatsapp, field: 'metadata.formId', value: 'form-2' },
      { ...urgent, field: 'source', value: 'form' },
    ], { contextType: 'client', agencyClientId: 'client-1', companyContextId: 'company-1' }));

    expect(result).toMatchObject({ status: 'confirmed', details: { matchedField: 'metadata.formId' } });
    expect(updateOpportunity).toHaveBeenCalledWith(
      expect.objectContaining({ managedContext: expect.objectContaining({
        operatingMode: 'client', clientId: 'client-1', companyContextId: 'company-1',
      }) }),
      expect.objectContaining({ cardColor: whatsapp.color }),
      expect.anything(),
    );
  });

  it('does not treat a manual opportunity as coming from a different form', async () => {
    const { executor, updateOpportunity } = build({
      id: 'opportunity-1', source: 'manual', metadata: {},
    });

    const result = await executor.execute(request([
      { ...whatsapp, field: 'metadata.formId', operator: 'not_equals', value: 'form-2' },
    ]));

    expect(result).toMatchObject({ status: 'refused', errorCode: 'color_rule_not_matched' });
    expect(updateOpportunity).not.toHaveBeenCalled();
  });

  it('paints the card with the first rule that matches, as the automation actor', async () => {
    const { executor, updateOpportunity } = build();

    const result = await executor.execute(request([whatsapp, urgent]));

    expect(result).toMatchObject({
      status: 'confirmed',
      effectConfirmed: true,
      details: { appliedColor: '#22C55E', matchedField: 'source' },
    });
    expect(updateOpportunity).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-1' }),
      expect.objectContaining({ id: 'opportunity-1', cardColor: '#22C55E' }),
      expect.objectContaining({
        actor: { type: 'automation' },
        expectedVersion: 3,
        idempotencyKey: 'key-1',
      }),
    );
  });

  it('skips rules that no longer match and falls through to the next', async () => {
    const { executor, updateOpportunity } = build();

    const result = await executor.execute(
      request([{ ...whatsapp, value: 'instagram' }, urgent]),
    );

    expect(result).toMatchObject({ details: { appliedColor: '#EF4444' } });
    expect(updateOpportunity).toHaveBeenCalledTimes(1);
  });

  it('does not write when the card already has the colour', async () => {
    const { executor, updateOpportunity } = build({
      id: 'opportunity-1',
      source: 'whatsapp',
      cardColor: '#22c55e',
      rowVersion: 1,
    });

    const result = await executor.execute(request([whatsapp]));

    expect(result).toMatchObject({
      status: 'confirmed',
      details: { alreadyApplied: true },
    });
    expect(updateOpportunity).not.toHaveBeenCalled();
  });

  it('refuses without writing when nothing matches, leaving the colour a person chose', async () => {
    const { executor, updateOpportunity } = build({
      id: 'opportunity-1',
      source: 'manual',
      cardColor: '#2563EB',
      rowVersion: 1,
    });

    const result = await executor.execute(request([whatsapp]));

    expect(result).toMatchObject({
      status: 'refused',
      errorCode: 'color_rule_not_matched',
    });
    expect(updateOpportunity).not.toHaveBeenCalled();
  });

  it('drops unfinished rules and refuses an automation with none left', async () => {
    const { executor, updateOpportunity } = build();

    const result = await executor.execute(
      request([
        { ...whatsapp, color: 'verde' },
        { field: 'source', operator: 'equals', value: null, color: '#22C55E' },
      ]),
    );

    expect(result).toMatchObject({
      status: 'refused',
      errorCode: 'color_rule_unconfigured',
    });
    expect(updateOpportunity).not.toHaveBeenCalled();
  });

  it('reports a version conflict as a transient failure so the run retries', async () => {
    const { executor } = build(
      undefined,
      jest.fn().mockRejectedValue(new ConflictException('stale')),
    );

    const result = await executor.execute(request([whatsapp]));

    expect(result).toMatchObject({
      status: 'failed',
      errorCode: 'color_assignment_conflict',
    });
  });
});

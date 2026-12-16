import { getRecipeByKey } from '../catalog/automation-recipes.catalog';
import { LeadFlowAutomationStatus } from '../enums/leadflow-automation-status.enum';
import { LeadFlowAutomationConfigSchemaService } from './leadflow-automation-config-schema.service';
import { LeadFlowAutomationExecutionService } from './leadflow-automation-execution.service';
import { LeadFlowAutomationShadowEvaluatorService } from './leadflow-automation-shadow-evaluator.service';
import { LeadFlowAutomationService } from './leadflow-automation.service';

const KEYS = ['order_status_updates', 'reservation_updates'];
const delivery = (payload: Record<string, unknown> = {}) =>
  ({
    tenantId: 'tenant',
    workspaceId: 'workspace',
    eventName: 'leadflow.crm.opportunity.fulfillment.changed',
    aggregateType: 'crm_opportunity',
    aggregateId: 'card',
    sourceEventId: 'event',
    payload: {
      kind: 'order',
      to: 'preparing',
      statusUpdatedAt: 'at',
      notify: true,
      ...payload,
    },
    occurredAt: new Date(),
  }) as never;

describe('order and reservation notices in Automations (F4B)', () => {
  it.each(KEYS)('%s is complete as provisioned', (key) => {
    const recipe = getRecipeByKey(key)!;

    expect(
      new LeadFlowAutomationConfigSchemaService().findMissingRequiredFields(
        recipe,
        {
          trigger: recipe.defaultTriggerConfig,
          conditions: recipe.defaultConditionConfig,
          actions: recipe.defaultActionConfig,
          message: recipe.defaultMessageConfig,
          schedulePolicy: recipe.defaultSchedulePolicy,
        },
      ),
    ).toEqual([]);
  });

  function execution(allowed: boolean) {
    const fulfillment = {
      execute: jest.fn().mockResolvedValue({ status: 'confirmed' }),
      recordNotSent: jest.fn(),
    };
    const gate = {
      evaluate: jest
        .fn()
        .mockResolvedValue(
          allowed
            ? { allowed: true }
            : { allowed: false, reason: 'execution_disabled' },
        ),
    };
    const runs = {
      recordLiveRun: jest.fn().mockResolvedValue({ run: { id: 'run' } }),
    };
    const unused = { actionKey: 'unused' } as never;
    const service = new LeadFlowAutomationExecutionService(
      gate as never,
      runs as never,
      unused,
      unused,
      unused,
      unused,
      unused,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      fulfillment as never,
    );
    const run = () =>
      service.execute({
        automation: {
          id: 'automation',
          tenantId: 'tenant',
          workspaceId: 'workspace',
          recipeKey: 'order_status_updates',
        },
        version: { id: 'version' },
        evaluation: { plannedActions: ['send_message'] },
        delivery: delivery(),
        contextSnapshot: { schemaVersion: 1, capturedAt: '', subjects: {} },
      } as never);
    return { run, fulfillment };
  }

  it('aims the notice at the card, not at an event conversation', async () => {
    const { run, fulfillment } = execution(true);

    await expect(run()).resolves.toEqual({ executed: true, runId: 'run' });
    expect(fulfillment.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: {
          opportunityId: 'card',
          status: 'preparing',
          statusUpdatedAt: 'at',
        },
      }),
    );
  });

  it('notes on the card a notice the gate kept back', async () => {
    const { run, fulfillment } = execution(false);

    await expect(run()).resolves.toMatchObject({ executed: false });
    expect(fulfillment.execute).not.toHaveBeenCalled();
    expect(fulfillment.recordNotSent).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: {
          opportunityId: 'card',
          status: 'preparing',
          statusUpdatedAt: 'at',
        },
      }),
      'execution_disabled',
    );
  });

  it.each([
    [{ notify: false }],
    [{ kind: 'reservation' }],
    [{ kind: undefined }],
  ])('runs nothing for the order recipe on %o', async (payload) => {
    const context = { resolveForDelivery: jest.fn() };
    const service = new LeadFlowAutomationShadowEvaluatorService(
      {
        findMatchingDelivery: () =>
          Promise.resolve([{ source: { recipeKey: 'order_status_updates' } }]),
      } as never,
      context as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(service.evaluateDelivery(delivery(payload))).resolves.toEqual(
      [],
    );
    expect(context.resolveForDelivery).not.toHaveBeenCalled();
  });

  it('turns on the tracked kind and pauses the other', async () => {
    const reservation = {
      id: 'reservation',
      status: LeadFlowAutomationStatus.Active,
      publishedVersionId: 'v1',
    };
    const order = {
      id: 'order',
      status: LeadFlowAutomationStatus.Draft,
      publishedVersionId: null,
    };
    const calls: string[] = [];
    const service = Object.assign(
      Object.create(LeadFlowAutomationService.prototype) as object,
      {
        resolveActiveContext: () => Promise.resolve({}),
        scopeWhere: () => ({}),
        crmService: {
          listPipelines: () =>
            Promise.resolve([
              {
                settings: {
                  fulfillmentTracking: { mode: 'field', kind: 'order' },
                },
              },
              {
                settings: {
                  fulfillmentTracking: { mode: 'off', kind: 'reservation' },
                },
              },
            ]),
        },
        automationsRepository: {
          find: ({ where }: { where: { recipeKey: string } }) =>
            Promise.resolve(
              where.recipeKey === 'reservation_updates'
                ? [reservation, { ...reservation, id: 'older' }]
                : [],
            ),
          findOneOrFail: () => Promise.resolve({ ...order }),
        },
        provision: () => {
          calls.push('provision');
          return Promise.resolve({ id: 'order' });
        },
        publish: () => Promise.resolve(void calls.push('publish')),
        activate: () => Promise.resolve(void calls.push('activate')),
        transition: () => Promise.resolve(void calls.push('pause')),
      },
    ) as unknown as LeadFlowAutomationService;

    const result = await service.syncFulfillmentTracking({} as never);

    expect(calls).toEqual([
      'provision',
      'publish',
      'activate',
      'pause',
      'pause',
    ]);
    expect(result.items.map((item) => [item.kind, item.enabled])).toEqual([
      ['order', true],
      ['reservation', false],
    ]);
  });
});

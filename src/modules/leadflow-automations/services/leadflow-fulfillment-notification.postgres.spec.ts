import { randomUUID } from 'crypto';
import { AgencyDataSource } from '../../../database/agency-typeorm.datasource';
import { describePostgresIntegration } from '../../../testing/postgres-integration';
import { deleteFixtureTenant } from '../../../testing/fixture-tenant';
import { CrmOpportunityEntity } from '../../crm/entities/crm-opportunity.entity';
import { CrmPipelineEntity } from '../../crm/entities/crm-pipeline.entity';
import { CrmStageEntity } from '../../crm/entities/crm-stage.entity';
import { CrmOpportunityCommandService } from '../../crm/services/crm-opportunity-command.service';
import { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import { LeadFlowFulfillmentNotificationService } from './leadflow-fulfillment-notification.service';

const run = describePostgresIntegration();

run('order notices PostgreSQL (F4B)', () => {
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const scope = { tenantId, workspaceId };
  const send = jest.fn();
  const publish = jest.fn();
  let service: LeadFlowFulfillmentNotificationService;
  const reset = () =>
    deleteFixtureTenant(AgencyDataSource, tenantId, [
      'crm_opportunity_events',
      'crm_opportunities',
      'crm_stages',
      'crm_pipelines',
      'inbox_conversations',
    ]);

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
    service = new LeadFlowFulfillmentNotificationService(
      AgencyDataSource,
      new CrmOpportunityCommandService(
        AgencyDataSource,
        {} as never,
        {} as never,
      ),
      { execute: send } as never,
      { publish } as never,
    );
  });

  afterAll(async () => {
    if (AgencyDataSource.isInitialized) {
      await reset();
      await AgencyDataSource.destroy();
    }
  });

  beforeEach(async () => {
    await reset();
    send.mockReset().mockResolvedValue({
      status: 'confirmed',
      effectConfirmed: true,
      reference: randomUUID(),
    });
    publish.mockReset();
  });

  async function card(conversationMetadata: Record<string, unknown> = {}) {
    const pipeline = await AgencyDataSource.getRepository(
      CrmPipelineEntity,
    ).save({
      ...scope,
      scopeKind: 'agency',
      name: 'Pedidos',
      settings: {
        fulfillmentTracking: {
          mode: 'field',
          kind: 'order',
          statuses: [{ key: 'preparing', templateRef: 'order_preparing' }],
        },
      },
    });
    const stage = await AgencyDataSource.getRepository(CrmStageEntity).save({
      ...scope,
      pipelineId: pipeline.id,
      name: 'Novo',
    });
    const conversation = await AgencyDataSource.getRepository(
      InboxConversationEntity,
    ).save({
      ...scope,
      scopeKind: 'agency',
      source: 'whatsapp',
      externalThreadId: '5511999990000',
      // A person attending must not hold an order notice.
      ownershipState: 'human_active',
      metadata: conversationMetadata,
    });
    return AgencyDataSource.getRepository(CrmOpportunityEntity).save({
      ...scope,
      pipelineId: pipeline.id,
      stageId: stage.id,
      title: 'Pedido',
      scopeKind: 'agency',
      contactName: 'Marina Souza',
      inboxConversationId: conversation.id,
      businessContext: {
        fulfillment: { kind: 'order', status: 'preparing', etaMinutes: null },
      },
    });
  }
  const stored = async (id: string) =>
    (
      await AgencyDataSource.getRepository(
        CrmOpportunityEntity,
      ).findOneByOrFail({ id })
    ).businessContext.fulfillment as {
      notifications: Array<Record<string, unknown>>;
    };

  it('sends one message for two concurrent confirmations', async () => {
    const opportunity = await card();
    const confirm = () =>
      service.sendManual(opportunity, {
        status: 'preparing',
        actorUserId: null,
      });

    const results = await Promise.all([confirm(), confirm()]);

    expect(results.map((item) => item.result).sort()).toEqual([
      'sent',
      'skipped',
    ]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].payload).toMatchObject({
      channel: 'whatsapp',
      text: 'Olá Marina, seu pedido está em preparo.',
      templateRef: 'order_preparing',
      templateParameters: ['Marina'],
      transactional: true,
    });
    expect((await stored(opportunity.id)).notifications).toMatchObject([
      { status: 'preparing', result: 'sent', origin: 'manual' },
    ]);
  });

  it('drops the template when the person edited the text', async () => {
    const opportunity = await card();

    await service.sendManual(opportunity, {
      status: 'preparing',
      text: 'Já está no forno!',
      actorUserId: null,
    });

    expect(send.mock.calls[0][0].payload).toMatchObject({
      text: 'Já está no forno!',
      templateRef: null,
      templateParameters: [],
    });
  });

  it('records an automatic refusal and tells the team', async () => {
    const opportunity = await card({
      leadflowOutboundOptOut: { status: 'opted_out' },
    });

    const result = await service.execute({
      ...scope,
      automationId: randomUUID(),
      runId: randomUUID(),
      correlationId: randomUUID(),
      payload: { opportunityId: opportunity.id, status: 'preparing' },
    } as never);

    expect(result).toMatchObject({
      status: 'refused',
      errorCode: 'contact_opt_out',
    });
    expect(send).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ alert: 'fulfillment_notice_failed' }),
    );
    expect((await stored(opportunity.id)).notifications).toMatchObject([
      { result: 'skipped', reason: 'contact_opt_out' },
    ]);
  });
});

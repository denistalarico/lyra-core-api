import { randomUUID } from 'crypto';
import { AgencyDataSource } from '../../../database/agency-typeorm.datasource';
import { describePostgresIntegration } from '../../../testing/postgres-integration';
import { deleteFixtureTenant } from '../../../testing/fixture-tenant';
import type { InboxConversationEntity } from '../../inbox/entities/inbox-conversation.entity';
import { CrmOpportunityEntity } from '../entities/crm-opportunity.entity';
import { CrmPipelineEntity } from '../entities/crm-pipeline.entity';
import { CrmStageEntity } from '../entities/crm-stage.entity';
import { hasFutureLeadCommitment } from './crm-lead-commitment';

const run = describePostgresIntegration();

run('order or reservation under way PostgreSQL', () => {
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const reset = () =>
    deleteFixtureTenant(AgencyDataSource, tenantId, [
      'crm_opportunities',
      'crm_stages',
      'crm_pipelines',
    ]);

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
  });

  afterAll(async () => {
    if (AgencyDataSource.isInitialized) {
      await reset();
      await AgencyDataSource.destroy();
    }
  });

  beforeEach(reset);

  it.each([
    ['preparing', 'open', true],
    ['confirmed', 'won', true],
    ['delivered', 'open', false],
    ['preparing', 'lost', false],
    [null, 'open', false],
  ])('%s on a %s card protects: %s', async (status, cardStatus, expected) => {
    const scope = { tenantId, workspaceId };
    const pipeline = await AgencyDataSource.getRepository(
      CrmPipelineEntity,
    ).save({ ...scope, scopeKind: 'agency', name: 'Pedidos' });
    const stage = await AgencyDataSource.getRepository(CrmStageEntity).save({
      ...scope,
      pipelineId: pipeline.id,
      name: 'Novo',
    });
    const conversationId = randomUUID();
    const card = await AgencyDataSource.getRepository(
      CrmOpportunityEntity,
    ).save({
      ...scope,
      pipelineId: pipeline.id,
      stageId: stage.id,
      title: 'Pedido',
      scopeKind: 'agency',
      status: cardStatus,
      businessContext: status ? { fulfillment: { kind: 'order', status } } : {},
    });
    const linkedByCard = {
      ...scope,
      id: conversationId,
      opportunityId: card.id,
      contactId: null,
    } as unknown as InboxConversationEntity;

    await expect(
      hasFutureLeadCommitment(AgencyDataSource.manager, linkedByCard),
    ).resolves.toBe(expected);
  });
});

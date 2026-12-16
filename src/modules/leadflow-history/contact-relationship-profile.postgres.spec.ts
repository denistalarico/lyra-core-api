import { randomUUID } from 'node:crypto';
import { Table, type DataSource, type QueryRunner } from 'typeorm';
import { AgencyDataSource } from '../../database/agency-typeorm.datasource';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import type { RequestContext } from '../../common/context/request-context.interface';
import { ScheduledItemEntity } from '../appointments/entities/scheduled-item.entity';
import { AgencyClient } from '../clients/entities/agency-client.entity';
import { ContactEntity } from '../contacts/entities/contact.entity';
import { CrmOpportunityEntity } from '../crm/entities/crm-opportunity.entity';
import { InboxConversationEntity } from '../inbox/entities/inbox-conversation.entity';
import { InboxSettingsEntity } from '../inbox/entities/inbox-settings.entity';
import { ContactRelationshipResolver } from '../inbox/services/contact-relationship.resolver';
import { LeadFlowClientSettingsEntity } from '../leadflow-settings/entities/leadflow-client-settings.entity';
import { ContactRelationshipProfileService } from './contact-relationship-profile.service';

const run = describePostgresIntegration();

run('customer history PostgreSQL (F5A)', () => {
  const tenantId = randomUUID(),
    workspaceId = randomUUID(),
    agencyClientId = randomUUID(),
    companyA = randomUUID(),
    companyB = randomUUID(),
    contactId = randomUUID(),
    userId = randomUUID();
  const scope = (companyContextId: string) => ({
    tenantId,
    workspaceId,
    agencyClientId,
    companyContextId,
  });
  let runner: QueryRunner;
  let schema: string;
  let service: ContactRelationshipProfileService;

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
  });
  afterAll(async () => {
    await AgencyDataSource.destroy();
  });

  beforeEach(async () => {
    runner = AgencyDataSource.createQueryRunner();
    await runner.connect();
    schema = `f5a_${randomUUID().replaceAll('-', '')}`;
    await runner.query(`CREATE SCHEMA "${schema}"`);
    await runner.query(`SET search_path TO "${schema}",public`);
    for (const entity of [
      AgencyClient,
      ContactEntity,
      LeadFlowClientSettingsEntity,
      InboxConversationEntity,
      InboxSettingsEntity,
      CrmOpportunityEntity,
      ScheduledItemEntity,
    ])
      await runner.createTable(
        Table.create(
          AgencyDataSource.getMetadata(entity),
          AgencyDataSource.driver,
        ),
        false,
        false,
        false,
      );
    service = new ContactRelationshipProfileService(
      {
        manager: runner.manager,
        query: (sql: string, values?: unknown[]) => runner.query(sql, values),
      } as unknown as DataSource,
      new ContactRelationshipResolver(),
    );

    await runner.manager.getRepository(ContactEntity).save({
      id: contactId,
      tenantId,
      workspaceId,
      type: 'person',
      displayName: 'Marina',
    });
    await settings(companyA, 'restaurants_food');
    await settings(companyB, 'restaurants_food');
  });

  afterEach(async () => {
    await runner.query('SET search_path TO public');
    await runner.query(`DROP SCHEMA "${schema}" CASCADE`);
    await runner.release();
  });

  const settings = (companyContextId: string, businessModeKey: string) =>
    runner.manager.getRepository(LeadFlowClientSettingsEntity).save({
      ...scope(companyContextId),
      contextType: 'client' as never,
      businessModeKey: businessModeKey as never,
      metadata: { kept: true },
    });

  const conversation = (
    companyContextId: string,
    patch: Partial<InboxConversationEntity> = {},
  ) =>
    runner.manager.getRepository(InboxConversationEntity).save({
      ...scope(companyContextId),
      scopeKind: 'company',
      source: 'whatsapp',
      externalThreadId: randomUUID(),
      contactId,
      ownershipChangedAt: new Date(),
      ...patch,
    });

  const card = (companyContextId: string, items: string) =>
    runner.manager.getRepository(CrmOpportunityEntity).save({
      ...scope(companyContextId),
      scopeKind: 'company',
      pipelineId: randomUUID(),
      stageId: randomUUID(),
      contactId,
      title: 'Pedido',
      status: 'won',
      wonAt: new Date('2026-12-01T12:00:00Z'),
      businessContext: { orderItems: items },
    });

  it('reads only the company of the scope and leaves spam out', async () => {
    await conversation(companyA);
    await conversation(companyA, {
      qualificationStatus: 'non_lead',
      metadata: { inboundFilter: { flaggedAt: new Date().toISOString() } },
    });
    await conversation(companyB);
    await conversation(companyB);
    await card(companyA, 'Pizza A');
    await card(companyB, 'Pizza B');
    await runner.manager.getRepository(ScheduledItemEntity).save({
      ...scope(companyA),
      scopeKind: 'company',
      type: 'event',
      title: 'Consulta sigilosa',
      contactId,
      startAt: new Date(Date.now() + 86_400_000),
      metadata: { appointmentStatus: 'confirmed' },
    });

    const result = await service.build(scope(companyA), contactId);

    expect(result.profile).toMatchObject({
      relationship: 'customer',
      conversations: 1,
      opportunities: { total: 1, won: 1, lost: 0 },
      purchases: [{ facts: [{ key: 'orderItems', value: 'Pizza A' }] }],
    });
    expect(result.profile?.nextAppointmentAt).not.toBeNull();
    expect(JSON.stringify(result)).not.toMatch(/Pizza B|sigilosa/);
  });

  it('leaves the card being handled out until it holds an order', async () => {
    await conversation(companyA);
    const open = await card(companyA, 'Portuguesa');
    const repository = runner.manager.getRepository(CrmOpportunityEntity);
    await repository.update(open.id, { status: 'open', wonAt: null });

    const building = await service.build(scope(companyA), contactId, open.id);
    expect(building.profile?.opportunities.total).toBe(0);

    await repository.update(open.id, {
      businessContext: {
        orderItems: 'Portuguesa',
        fulfillment: { kind: 'order', status: 'delivered' },
      },
    });
    const registered = await service.build(scope(companyA), contactId, open.id);
    expect(registered.profile?.opportunities.total).toBe(1);
  });

  it('turns the history off for one company without touching the other', async () => {
    const context = {
      tenantId,
      workspaceId,
      userId,
      role: 'owner',
      managedContext: {
        productKey: 'leadflow',
        operatingMode: 'client',
        clientId: agencyClientId,
        companyContextId: companyA,
      },
    } as unknown as RequestContext;

    await service.setEnabled(context, { enabled: false });

    await expect(service.build(scope(companyA), contactId)).resolves.toEqual(
      expect.objectContaining({
        enabled: false,
        profile: null,
        unavailableReason: 'disabled',
      }),
    );
    await expect(service.build(scope(companyB), contactId)).resolves.toEqual(
      expect.objectContaining({ enabled: true }),
    );
    const [row] = await runner.manager.query<{ metadata: object }[]>(
      `SELECT metadata FROM leadflow_client_settings WHERE company_context_id = $1`,
      [companyA],
    );
    expect(row.metadata).toMatchObject({
      kept: true,
      customerHistory: { enabled: false, updatedById: userId },
    });
  });

  it('requires the purpose to be acknowledged in a sensitive mode', async () => {
    const companyC = randomUUID();
    await settings(companyC, 'clinics_esthetics');
    const context = {
      tenantId,
      workspaceId,
      userId,
      managedContext: {
        operatingMode: 'client',
        clientId: agencyClientId,
        companyContextId: companyC,
      },
    } as unknown as RequestContext;

    await expect(
      service.setEnabled(context, { enabled: true }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(service.build(scope(companyC), contactId)).resolves.toEqual(
      expect.objectContaining({ enabled: false, sensitive: true }),
    );
  });
});

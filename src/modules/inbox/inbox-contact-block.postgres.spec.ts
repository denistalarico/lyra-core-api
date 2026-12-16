import { randomUUID } from 'crypto';
import type { RequestContext } from '../../common/context/request-context.interface';
import { AgencyDataSource } from '../../database/agency-typeorm.datasource';
import { AddInboxIgnoredContacts1806100000001 } from '../../database/migrations/1806100000001-add-inbox-ignored-contacts';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import { purgeBlockedContactOpportunity } from '../crm/services/crm-opportunity-purge';
import { InboxConversationEntity } from './entities/inbox-conversation.entity';
import { InboxMessageEntity } from './entities/inbox-message.entity';
import { InboxSettingsEntity } from './entities/inbox-settings.entity';
import { InboxSettingsService } from './inbox-settings.service';
import { InboxService } from './inbox.service';
import { InboxContactBlockService } from './services/inbox-contact-block.service';

const run = describePostgresIntegration();

/**
 * §8B.4 on real queries: the list filter, block and unblock, and the permanent
 * delete of the card — whose ledgers only PostgreSQL can refuse to delete.
 */
run('Hide, block and purge (F8B) on PostgreSQL', () => {
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const ctx = { tenantId, workspaceId, userId } as RequestContext;
  const phone = '5511999990000';

  let service: InboxContactBlockService;
  let inbox: InboxService;
  const blockList = new AddInboxIgnoredContacts1806100000001();
  // The migration is not idempotent: what this spec adds, it takes back.
  let addedBlockList = false;

  const migrate = async (direction: 'up' | 'down') => {
    const runner = AgencyDataSource.createQueryRunner();
    try {
      await blockList[direction](runner);
    } finally {
      await runner.release();
    }
  };

  const TABLES = [
    'crm_opportunity_events',
    'crm_lead_score_snapshots',
    'crm_lead_score_states',
    'crm_opportunity_tags',
    'leadflow_csat_responses',
    'inbox_processing_batches',
    'inbox_conversation_events',
    'inbox_messages',
    'inbox_conversations',
    'inbox_settings',
    'crm_opportunities',
    'crm_tags',
    'crm_stages',
    'crm_pipelines',
    'inbox_domain_outbox',
    'leadflow_event_deliveries',
    'inbox_channels',
    'contacts',
  ];

  const reset = () =>
    AgencyDataSource.transaction(async (manager) => {
      await manager.query('SET LOCAL session_replication_role = replica');
      for (const table of TABLES) {
        await manager.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [
          tenantId,
        ]);
      }
    });

  const insert = async (table: string, row: Record<string, unknown>) => {
    const values = { tenant_id: tenantId, workspace_id: workspaceId, ...row };
    const columns = Object.keys(values);
    const [saved] = await AgencyDataSource.query<{ id: string }[]>(
      `INSERT INTO ${table} (${columns.join(', ')})
       VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})
       RETURNING id`,
      Object.values(values),
    );
    return saved.id;
  };

  const count = async (
    table: string,
    column = 'tenant_id',
    id: string = tenantId,
  ) => {
    const [row] = await AgencyDataSource.query<{ total: number }[]>(
      `SELECT count(*)::int AS total FROM ${table} WHERE ${column} = $1`,
      [id],
    );
    return row.total;
  };

  const conversation = (externalThreadId: string, source = 'whatsapp') =>
    AgencyDataSource.getRepository(InboxConversationEntity).save({
      tenantId,
      workspaceId,
      scopeKind: 'agency' as const,
      source,
      externalThreadId,
      status: 'open',
      ownershipState: 'ai_active' as const,
      ownershipVersion: 1,
      aiEnabled: true,
      metadata: {},
    });

  const reload = (id: string) =>
    AgencyDataSource.getRepository(InboxConversationEntity).findOneByOrFail({
      id,
      tenantId,
    });

  const listed = async (view?: string) =>
    (await inbox.listConversations(ctx, { view })).items.map((item) => item.id);

  const card = async (
    conversationId: string,
    extra: Record<string, unknown> = {},
  ) => {
    const pipeline = await insert('crm_pipelines', {
      name: `Funil ${randomUUID()}`,
      scope_kind: 'agency',
    });
    const stage = await insert('crm_stages', {
      pipeline_id: pipeline,
      name: 'Novo',
    });
    const id = await insert('crm_opportunities', {
      pipeline_id: pipeline,
      stage_id: stage,
      title: 'Lead',
      scope_kind: 'agency',
      inbox_conversation_id: conversationId,
      ...extra,
    });
    await AgencyDataSource.getRepository(InboxConversationEntity).update(
      { id: conversationId, tenantId },
      { opportunityId: id },
    );
    return id;
  };

  const history = async (opportunityId: string) => {
    await insert('crm_opportunity_events', {
      opportunity_id: opportunityId,
      event_type: 'opportunity_created',
      title: 'Criada',
      correlation_id: randomUUID(),
    });
    await insert('crm_lead_score_snapshots', {
      opportunity_id: opportunityId,
      score: 10,
      band: 'cold',
      policy_version: 'v1',
      feature_schema_version: 1,
      max_achievable: 100,
      calculation_reason: 'test',
      idempotency_key: randomUUID(),
      calculated_at: new Date(),
    });
  };

  const purge = (id: string) =>
    AgencyDataSource.transaction((manager) =>
      purgeBlockedContactOpportunity(
        manager,
        { id, tenantId, workspaceId },
        userId,
      ),
    );

  beforeAll(async () => {
    if (AgencyDataSource.options.database !== 'lyra_agency_test') {
      throw new Error('Contact block spec requires lyra_agency_test.');
    }
    await AgencyDataSource.initialize();
    const columns = await AgencyDataSource.query<unknown[]>(
      `SELECT 1 FROM information_schema.columns
       WHERE table_name = 'inbox_settings' AND column_name = 'ignored_contacts'`,
    );
    if (!columns.length) {
      await migrate('up');
      addedBlockList = true;
    }
    const conversations = AgencyDataSource.getRepository(
      InboxConversationEntity,
    );
    inbox = Object.assign(
      Object.create(InboxService.prototype) as InboxService,
      {
        conversationsRepository: conversations,
        messagesRepository: AgencyDataSource.getRepository(InboxMessageEntity),
        facebookMessengerContactEnrichmentService: {
          enrichMissingProfiles: async () => undefined,
        },
        instagramContactEnrichmentService: {
          refreshProfiles: async () => undefined,
        },
      },
    );
    service = new InboxContactBlockService(
      AgencyDataSource,
      inbox,
      new InboxSettingsService(
        AgencyDataSource.getRepository(InboxSettingsEntity),
      ),
    );
  });

  beforeEach(reset);

  afterAll(async () => {
    if (AgencyDataSource.isInitialized) {
      await reset();
      if (addedBlockList) await migrate('down');
      await AgencyDataSource.destroy();
    }
  });

  it('hides a conversation from the list only', async () => {
    const hidden = await conversation(phone);
    const other = await conversation('5511888880000');

    await service.hide(ctx, hidden.id);

    expect(await listed()).toEqual([other.id]);
    expect(await listed('blocked')).toEqual([]);
    await service.unhide(ctx, hidden.id);
    expect((await listed()).sort()).toEqual([hidden.id, other.id].sort());
  });

  it('lists saved numbers and legacy blocked profiles with scoped CRM links', async () => {
    await service.blockContact(ctx, 'sms', phone);
    const profile = await conversation('instagram:page:sender', 'instagram');
    const contactId = await insert('contacts', { type: 'person', display_name: 'Ana' });
    await AgencyDataSource.getRepository(InboxConversationEntity).update(profile.id, {
      contactId,
      metadata: { blocked: true, profileUsername: 'ana_perfil' },
    });
    await card(profile.id);
    await insert('inbox_conversations', {
      workspace_id: randomUUID(),
      scope_kind: 'agency',
      source: 'instagram',
      external_thread_id: 'instagram:page:other',
      metadata: { blocked: true, username: 'outra_empresa' },
    });

    expect(await service.listBlockedContacts(ctx)).toEqual([
      {
        key: 'instagram:page:sender',
        channel: 'instagram',
        label: '@ana_perfil',
        name: 'Ana',
        contactId,
        hasOpportunity: true,
      },
      {
        key: `sms:${phone}`,
        channel: 'sms',
        label: `+${phone}`,
        name: null,
        contactId: null,
        hasOpportunity: false,
      },
    ]);
    await service.unblockContact(ctx, 'instagram:page:sender');
    expect((await service.listBlockedContacts(ctx)).map(({ key }) => key)).toEqual([`sms:${phone}`]);
  });

  it('blocks the contact, silences its conversations and undoes it', async () => {
    const target = await conversation(phone);
    const other = await conversation('5511888880000');
    const channel = await insert('inbox_channels', {
      name: 'WhatsApp',
      scope_kind: 'agency',
    });
    await insert('inbox_processing_batches', {
      conversation_id: target.id,
      channel_id: channel,
      due_at: new Date(),
    });

    const blocked = await service.block(ctx, target.id);

    expect(blocked.blocked).toBe(true);
    expect(await listed()).toEqual([other.id]);
    expect(await listed('blocked')).toEqual([target.id]);
    await AgencyDataSource.getRepository(InboxConversationEntity).update(
      { id: target.id, tenantId },
      { status: 'archived' },
    );
    expect(await listed('blocked')).toEqual([target.id]);
    await AgencyDataSource.getRepository(InboxConversationEntity).update(
      { id: target.id, tenantId },
      { status: 'open' },
    );
    expect(await reload(target.id)).toMatchObject({
      ownershipState: 'paused',
      ownershipReason: 'contact_blocked',
      ownershipVersion: 2,
      aiEnabled: false,
    });
    const [batch] = await AgencyDataSource.query<{ status: string }[]>(
      'SELECT status FROM inbox_processing_batches WHERE tenant_id = $1',
      [tenantId],
    );
    expect(batch.status).toBe('cancelled');

    const restored = await service.unblock(ctx, target.id);

    expect(restored.blocked).toBe(false);
    expect((await listed()).sort()).toEqual([target.id, other.id].sort());
    expect(await reload(target.id)).toMatchObject({
      ownershipState: 'ai_active',
      aiEnabled: true,
    });
  });

  it('keeps what the old flag had marked as blocked, until unblocked', async () => {
    const flagged = await conversation(phone);
    await AgencyDataSource.query(
      `UPDATE inbox_conversations SET metadata = '{"blocked":true}'
       WHERE id = $1`,
      [flagged.id],
    );
    const webchat = await conversation(randomUUID(), 'webchat');
    await AgencyDataSource.query(
      `UPDATE inbox_conversations SET metadata = '{"blocked":true}'
       WHERE id = $1`,
      [webchat.id],
    );

    expect(await listed('blocked')).toEqual([flagged.id]);
    expect(await listed()).toEqual([webchat.id]);

    await service.unblock(ctx, flagged.id);
    expect((await listed()).sort()).toEqual([flagged.id, webchat.id].sort());
  });

  it('does not block a channel with no contact identity', async () => {
    const webchat = await conversation(randomUUID(), 'webchat');
    await expect(service.block(ctx, webchat.id)).rejects.toThrow('Use Ocultar');
  });

  it('deletes the card and its history, and keeps the messages', async () => {
    const target = await conversation(phone);
    const id = await card(target.id);
    await history(id);
    await insert('inbox_messages', {
      conversation_id: target.id,
      direction: 'inbound',
      sender_type: 'contact',
      content: 'oi',
      occurred_at: new Date(),
    });
    await insert('leadflow_csat_responses', {
      automation_id: randomUUID(),
      opportunity_id: id,
      idempotency_key: randomUUID(),
      requested_at: new Date(),
    });
    await service.block(ctx, target.id);
    const [marked] = await AgencyDataSource.query<{ at: string }[]>(
      `SELECT metadata ->> 'contactBlockedAt' AS at
       FROM crm_opportunities WHERE id = $1`,
      [id],
    );
    expect(marked.at).toBeTruthy();

    await purge(id);

    expect(await count('crm_opportunities', 'id', id)).toBe(0);
    expect(await count('crm_opportunity_events', 'opportunity_id', id)).toBe(0);
    expect(await count('crm_lead_score_snapshots', 'opportunity_id', id)).toBe(
      0,
    );
    expect(await count('leadflow_csat_responses')).toBe(0);
    expect(await count('inbox_messages')).toBe(1);
    expect((await reload(target.id)).opportunityId).toBeNull();
    // The replica mode did not outlive the transaction.
    const [session] = await AgencyDataSource.query<{ role: string }[]>(
      `SELECT current_setting('session_replication_role') AS role`,
    );
    expect(session.role).toBe('origin');
  });

  it.each([
    [
      'the contact is not blocked',
      {},
      false,
      'crm_opportunity_purge_requires_blocked_contact',
    ],
    ['it was won', { status: 'won' }, true, 'crm_opportunity_purge_won'],
  ])('deletes nothing when %s', async (_label, extra, block, error) => {
    const target = await conversation(phone);
    const id = await card(target.id, extra);
    await history(id);
    if (block) await service.block(ctx, target.id);

    await expect(purge(id)).rejects.toThrow(error);

    expect(await count('crm_opportunities', 'id', id)).toBe(1);
    expect(await count('crm_opportunity_events', 'opportunity_id', id)).toBe(1);
  });

  it('deletes nothing shared with a conversation that is not blocked', async () => {
    const target = await conversation(phone);
    const id = await card(target.id);
    const elsewhere = await conversation('5511777770000');
    await AgencyDataSource.getRepository(InboxConversationEntity).update(
      { id: elsewhere.id, tenantId },
      { opportunityId: id },
    );
    await service.block(ctx, target.id);

    await expect(purge(id)).rejects.toThrow(
      'crm_opportunity_purge_requires_blocked_contact',
    );
    expect(await count('crm_opportunities', 'id', id)).toBe(1);
  });

  it('deletes nothing that another card was copied from', async () => {
    const target = await conversation(phone);
    const id = await card(target.id);
    const copy = await conversation('5511666660000');
    await card(copy.id, { source_opportunity_id: id });
    await service.block(ctx, target.id);

    await expect(purge(id)).rejects.toThrow('crm_opportunity_purge_has_copies');
    expect(await count('crm_opportunities', 'id', id)).toBe(1);
  });
});

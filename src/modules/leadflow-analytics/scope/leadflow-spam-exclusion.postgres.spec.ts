import { randomUUID } from 'node:crypto';
import type { QueryRunner } from 'typeorm';
import { AgencyDataSource } from '../../../database/agency-typeorm.datasource';
import { describePostgresIntegration } from '../../../testing/postgres-integration';
import {
  LEADFLOW_SCOPE_SQL,
  LEADFLOW_SCOPE_SQL_COMPANY,
} from './leadflow-analytics-scope.sql';
import {
  NOT_SPAM_CONVERSATION_SQL,
  NOT_SPAM_OPPORTUNITY_SQL,
} from './leadflow-spam-exclusion.sql';

const run = describePostgresIntegration();

/**
 * §8B.4 / D24 on real SQL: what is marked as spam is not counted, a mark made
 * later takes it out retroactively, and lifting the mark brings it back. A tiny
 * schema inside one rolled-back transaction, the way the other analytics specs
 * work — the point is what the predicates say, not the migrated tables.
 */
run('Spam out of the LeadFlow numbers (F8D)', () => {
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const clientId = randomUUID();
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  let runner: QueryRunner;

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
    runner = AgencyDataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const schema = `f8d_spam_${process.pid}_${Date.now()}`;
    await runner.query(`CREATE SCHEMA "${schema}"`);
    await runner.query(`SET LOCAL search_path TO "${schema}", public`);
    await runner.query(`
      CREATE TABLE inbox_channels (
        id uuid PRIMARY KEY, tenant_id uuid, workspace_id uuid,
        agency_client_id uuid, company_context_id uuid,
        metadata jsonb NOT NULL DEFAULT '{}', deleted_at timestamptz
      );
      CREATE TABLE inbox_conversations (
        id uuid PRIMARY KEY, tenant_id uuid, workspace_id uuid, channel_id uuid,
        scope_kind text DEFAULT 'company', agency_client_id uuid, company_context_id uuid,
        source text, external_thread_id text, qualification_status text,
        metadata jsonb NOT NULL DEFAULT '{}'
      );
      CREATE TABLE inbox_settings (
        tenant_id uuid, workspace_id uuid, scope_kind text,
        agency_client_id uuid, company_context_id uuid,
        ignored_contacts jsonb NOT NULL DEFAULT '{}'
      );
      CREATE TABLE crm_opportunities (
        id uuid PRIMARY KEY, tenant_id uuid, workspace_id uuid,
        agency_client_id uuid, company_context_id uuid,
        inbox_conversation_id uuid, lost_reason text
      );
    `);
  });

  afterAll(async () => {
    if (runner) {
      await runner.rollbackTransaction();
      await runner.release();
    }
    if (AgencyDataSource.isInitialized) await AgencyDataSource.destroy();
  });

  const channelId = randomUUID();

  async function conversation(
    phone: string,
    fields: {
      qualification?: string;
      metadata?: Record<string, unknown>;
      source?: string;
      company?: string;
    } = {},
  ): Promise<string> {
    const id = randomUUID();
    await runner.query(
      `INSERT INTO inbox_conversations (id, tenant_id, workspace_id, channel_id, agency_client_id,
         company_context_id, source, external_thread_id, qualification_status, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
      [
        id,
        tenantId,
        workspaceId,
        channelId,
        clientId,
        fields.company ?? companyId,
        fields.source ?? 'whatsapp',
        phone,
        fields.qualification ?? 'qualified',
        JSON.stringify(fields.metadata ?? {}),
      ],
    );
    return id;
  }

  async function opportunity(
    fields: { conversationId?: string; lostReason?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    await runner.query(
      `INSERT INTO crm_opportunities (id, tenant_id, workspace_id, agency_client_id,
         company_context_id, inbox_conversation_id, lost_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        id,
        tenantId,
        workspaceId,
        clientId,
        companyId,
        fields.conversationId ?? null,
        fields.lostReason ?? null,
      ],
    );
    return id;
  }

  async function block(key: string, company = companyId): Promise<void> {
    await runner.query(
      `INSERT INTO inbox_settings (tenant_id, workspace_id, scope_kind, agency_client_id,
         company_context_id, ignored_contacts)
       VALUES ($1,$2,'company',$3,$4,$5::jsonb)`,
      [tenantId, workspaceId, clientId, company, JSON.stringify({ [key]: {} })],
    );
  }

  const ids = async (sql: string, params: unknown[]): Promise<string[]> =>
    ((await runner.query(sql, params)) as Array<{ id: string }>).map(
      (row) => row.id,
    );

  const counted = (conversations: string[]): Promise<string[]> =>
    ids(
      `SELECT conversation.id FROM inbox_conversations conversation
       WHERE conversation.id = ANY($1::uuid[]) AND ${NOT_SPAM_CONVERSATION_SQL}`,
      [conversations],
    );

  const countedOpportunities = (opportunities: string[]): Promise<string[]> =>
    ids(
      `SELECT opportunity.id FROM crm_opportunities opportunity
       WHERE opportunity.id = ANY($1::uuid[]) AND ${NOT_SPAM_OPPORTUNITY_SQL}`,
      [opportunities],
    );

  const flagged = {
    qualification: 'non_lead',
    metadata: { inboundFilter: { flaggedAt: '2026-12-15T10:00:00.000Z' } },
  };

  it('counts a normal conversation and drops one the filter flagged', async () => {
    const normal = await conversation('5511900000001');
    const spam = await conversation('5511900000002', flagged);

    expect(await counted([normal, spam])).toEqual([normal]);
  });

  it('keeps a conversation set to non_lead by hand, which is not a spam mark', async () => {
    const manual = await conversation('5511900000003', {
      qualification: 'non_lead',
    });
    const unqualifiedWithNull = randomUUID();
    await runner.query(
      `INSERT INTO inbox_conversations (id, tenant_id, workspace_id, qualification_status)
       VALUES ($1,$2,$3,NULL)`,
      [unqualifiedWithNull, tenantId, workspaceId],
    );

    expect((await counted([manual, unqualifiedWithNull])).sort()).toEqual(
      [manual, unqualifiedWithNull].sort(),
    );
  });

  it('brings it back with "Não é spam" and takes it out again when it is flagged later', async () => {
    const id = await conversation('5511900000004', flagged);
    expect(await counted([id])).toEqual([]);

    await runner.query(
      `UPDATE inbox_conversations
       SET qualification_status = 'qualified',
           metadata = '{"inboundFilter":{"trustedAt":"2026-12-15T11:00:00.000Z"}}'
       WHERE id = $1`,
      [id],
    );
    expect(await counted([id])).toEqual([id]);

    await runner.query(
      `UPDATE inbox_conversations
       SET qualification_status = 'non_lead',
           metadata = '{"inboundFilter":{"flaggedAt":"2026-12-16T11:00:00.000Z"}}'
       WHERE id = $1`,
      [id],
    );
    expect(await counted([id])).toEqual([]);
  });

  it('drops the conversations of a blocked contact, retroactively, and only in that company', async () => {
    const before = await conversation('5511900000005');
    const sameContactOtherCompany = await conversation('5511900000005', {
      company: otherCompanyId,
    });
    const otherContact = await conversation('5511900000006');
    expect(await counted([before])).toEqual([before]);

    await block('whatsapp:5511900000005');

    expect(
      (await counted([before, sameContactOtherCompany, otherContact])).sort(),
    ).toEqual([sameContactOtherCompany, otherContact].sort());
  });

  it('still reads the old conversation flag, but only where the channel has an identity to block', async () => {
    const legacy = await conversation('5511900000007', {
      metadata: { blocked: true },
    });
    const webchat = await conversation('visitor-1', {
      source: 'webchat',
      metadata: { blocked: true },
    });

    expect(await counted([legacy, webchat])).toEqual([webchat]);
  });

  it('drops an opportunity lost as spam, however the reason was typed', async () => {
    const normal = await opportunity();
    const price = await opportunity({ lostReason: 'price_too_high' });
    const spam = await opportunity({ lostReason: 'spam' });
    const typed = await opportunity({ lostReason: ' Spam ' });

    expect(
      (await countedOpportunities([normal, price, spam, typed])).sort(),
    ).toEqual([normal, price].sort());
  });

  it('drops the opportunity of a flagged conversation, but keeps one the user kept after blocking', async () => {
    const flaggedConversation = await conversation('5511900000008', flagged);
    const blockedConversation = await conversation('5511900000009');
    await block('whatsapp:5511900000009');
    const ofFlagged = await opportunity({
      conversationId: flaggedConversation,
    });
    const keptAfterBlock = await opportunity({
      conversationId: blockedConversation,
    });
    const keptThenSpam = await opportunity({
      conversationId: blockedConversation,
      lostReason: 'spam',
    });

    expect(
      await countedOpportunities([ofFlagged, keptAfterBlock, keptThenSpam]),
    ).toEqual([keptAfterBlock]);
  });

  describe('is part of the scope every analytics read already carries', () => {
    const scoped = (sql: string, company: string): Promise<string[]> =>
      ids(sql, [tenantId, workspaceId, 'client', clientId, company]);

    it('through the company conversation scope', async () => {
      await runner.query(
        `INSERT INTO inbox_channels (id, tenant_id, workspace_id, agency_client_id, company_context_id)
         VALUES ($1,$2,$3,$4,$5)`,
        [channelId, tenantId, workspaceId, clientId, companyId],
      );
      const normal = await conversation('5511900000010');
      const spam = await conversation('5511900000011', flagged);
      const query = `
        SELECT conversation.id FROM inbox_conversations conversation
        LEFT JOIN inbox_channels channel ON channel.id = conversation.channel_id
        WHERE conversation.tenant_id = $1 AND conversation.workspace_id = $2
          AND conversation.id = ANY('{${normal},${spam}}'::uuid[])
          AND ${LEADFLOW_SCOPE_SQL_COMPANY.CHANNEL}`;

      expect(await scoped(query, companyId)).toEqual([normal]);
    });

    it('through the company opportunity scope', async () => {
      const normal = await opportunity();
      const spam = await opportunity({ lostReason: 'spam' });
      const query = `
        SELECT opportunity.id FROM crm_opportunities opportunity
        WHERE opportunity.tenant_id = $1 AND opportunity.workspace_id = $2
          AND opportunity.id = ANY('{${normal},${spam}}'::uuid[])
          AND ${LEADFLOW_SCOPE_SQL_COMPANY.OPPORTUNITY}`;

      expect(await scoped(query, companyId)).toEqual([normal]);
    });

    it('through the legacy scopes the intelligence adapters read', () => {
      expect(LEADFLOW_SCOPE_SQL.CHANNEL).toContain(NOT_SPAM_CONVERSATION_SQL);
      expect(LEADFLOW_SCOPE_SQL.OPPORTUNITY).toContain(
        NOT_SPAM_OPPORTUNITY_SQL,
      );
      expect(LEADFLOW_SCOPE_SQL_COMPANY.CHANNEL_ONLY).not.toContain(
        'inbox_conversations',
      );
    });
  });
});

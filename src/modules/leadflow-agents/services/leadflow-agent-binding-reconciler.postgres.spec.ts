import { randomUUID } from 'crypto';
import { AgencyDataSource } from '../../../database/agency-typeorm.datasource';
import { LeadFlowAgentBindingReconcilerService } from './leadflow-agent-binding-reconciler.service';
import { AgentActivationPolicyService } from '../../inbox/services/agent-activation-policy.service';
import { InboxAgentRuntimeService } from '../../inbox/services/inbox-agent-runtime.service';
import { describePostgresIntegration } from '../../../testing/postgres-integration';
import { deleteFixtureTenant } from '../../../testing/fixture-tenant';

const run = describePostgresIntegration();

run('LeadFlow default binding reconciliation PostgreSQL', () => {
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const ctx = { tenantId, workspaceId, userId: randomUUID() };
  let service: LeadFlowAgentBindingReconcilerService;

  const resetFixtures = () =>
    deleteFixtureTenant(AgencyDataSource, tenantId, [
      'inbox_domain_outbox',
      'leadflow_event_deliveries',
      'platform_permission_audit_events',
      'leadflow_agent_channel_bindings',
      'leadflow_agent_versions',
      'leadflow_agents',
      'inbox_channels',
      'agency_client_company_contexts',
      'agency_clients',
      'contacts',
    ]);

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
    service = new LeadFlowAgentBindingReconcilerService(AgencyDataSource);
  });
  afterAll(async () => {
    if (AgencyDataSource.isInitialized) {
      await resetFixtures();
      await AgencyDataSource.destroy();
    }
  });
  beforeEach(resetFixtures);

  async function insertAgent(targetWorkspace = workspaceId) {
    const agentId = randomUUID();
    const versionId = randomUUID();
    await AgencyDataSource.query(
      `INSERT INTO leadflow_agents
        (id,tenant_id,workspace_id,business_mode_key,type,name,status,is_system,
         is_custom,is_protected,behavior_config,prompt_config,handoff_policy,
         crm_policy,channel_policy,avatar_config,readiness,metadata)
       VALUES ($1,$2,$3,'general','custom','Agent','active',false,true,false,
               '{}','{}','{}','{}',$4::jsonb,'{}','{}','{}')`,
      [
        agentId,
        tenantId,
        targetWorkspace,
        JSON.stringify({
          allowedChannels: ['whatsapp'],
          defaultChannel: 'whatsapp',
        }),
      ],
    );
    await AgencyDataSource.query(
      `INSERT INTO leadflow_agent_versions
        (id,tenant_id,agent_id,version,status,snapshot)
       VALUES ($1,$2,$3,1,'published','{}')`,
      [versionId, tenantId, agentId],
    );
    await AgencyDataSource.query(
      'UPDATE leadflow_agents SET published_version_id=$1 WHERE id=$2',
      [versionId, agentId],
    );
    return agentId;
  }

  async function insertChannel(
    targetWorkspace = workspaceId,
    status: 'active' | 'inactive' = 'active',
  ) {
    const channelId = randomUUID();
    await AgencyDataSource.query(
      `INSERT INTO inbox_channels
        (id,tenant_id,workspace_id,name,type,status,connection_status,provider,
         ai_enabled,settings,metadata,scope_kind)
       VALUES ($1,$2,$3,'WhatsApp','whatsapp',$4,$5,'meta',false,'{}','{}','agency')`,
      [
        channelId,
        tenantId,
        targetWorkspace,
        status,
        status === 'active' ? 'connected' : 'suspended',
      ],
    );
    return channelId;
  }

  it('reconciles whether the agent or channel was created first, enabling AI on the channel', async () => {
    const agentId = await insertAgent();
    const channelId = await insertChannel();
    const [result] = await service.reconcile(ctx, {
      channelId,
      trigger: 'channel_connected',
    });
    expect(result).toMatchObject({
      status: 'active',
      defaultAgentId: agentId,
      aiEnabled: true,
      changed: true,
    });
    const [channel] = await AgencyDataSource.query<
      Array<{ default_agent_id: string; ai_enabled: boolean }>
    >('SELECT default_agent_id,ai_enabled FROM inbox_channels WHERE id=$1', [
      channelId,
    ]);
    expect(channel).toEqual({ default_agent_id: agentId, ai_enabled: true });
  });

  it('keeps a binding pending while the channel is paused', async () => {
    const agentId = await insertAgent();
    const channelId = await insertChannel(workspaceId, 'inactive');
    const [result] = await service.reconcile(ctx, {
      channelId,
      trigger: 'agent_published',
    });
    expect(result).toMatchObject({
      status: 'pending',
      defaultAgentId: agentId,
    });
    const [binding] = await AgencyDataSource.query<Array<{ status: string }>>(
      'SELECT status FROM leadflow_agent_channel_bindings WHERE external_ref=$1',
      [channelId],
    );
    expect(binding.status).toBe('pending');
  });

  it('fails closed with two eligible agents until an explicit default is chosen', async () => {
    const first = await insertAgent();
    await insertAgent();
    const channelId = await insertChannel();
    const [ambiguous] = await service.reconcile(ctx, {
      channelId,
      trigger: 'admin_check',
    });
    expect(ambiguous).toMatchObject({
      status: 'choice_required',
      defaultAgentId: null,
    });
    const [selected] = await service.reconcile(ctx, {
      channelId,
      preferredAgentId: first,
      trigger: 'default_changed',
      requireChoice: true,
    });
    expect(selected).toMatchObject({ status: 'active', defaultAgentId: first });
  });

  it('is idempotent under concurrent reconciliation and remains workspace scoped', async () => {
    const agentId = await insertAgent();
    const channelId = await insertChannel();
    await insertAgent(randomUUID());
    await Promise.all([
      service.reconcile(ctx, { channelId, trigger: 'channel_connected' }),
      service.reconcile(ctx, { channelId, trigger: 'channel_reconnected' }),
    ]);
    const [row] = await AgencyDataSource.query<Array<{ count: string }>>(
      `SELECT count(*)::text count FROM leadflow_agent_channel_bindings
        WHERE tenant_id=$1 AND workspace_id=$2 AND external_ref=$3
          AND status='active' AND config->>'isDefault'='true'`,
      [tenantId, workspaceId, channelId],
    );
    expect(row.count).toBe('1');
    const [channel] = await AgencyDataSource.query<
      Array<{ default_agent_id: string }>
    >('SELECT default_agent_id FROM inbox_channels WHERE id=$1', [channelId]);
    expect(channel.default_agent_id).toBe(agentId);
  });

  it('never binds or serves across two companies of the same workspace', async () => {
    const company = async () => {
      const contactId = randomUUID();
      const agencyClientId = randomUUID();
      const companyContextId = randomUUID();
      await AgencyDataSource.query(
        `INSERT INTO contacts (id,tenant_id,workspace_id,type,display_name)
         VALUES ($1,$2,$3,'organization','Empresa')`,
        [contactId, tenantId, workspaceId],
      );
      await AgencyDataSource.query(
        `INSERT INTO agency_clients (id,tenant_id,workspace_id,display_name)
         VALUES ($1,$2,$3,'Cliente')`,
        [agencyClientId, tenantId, workspaceId],
      );
      await AgencyDataSource.query(
        `INSERT INTO agency_client_company_contexts
           (id,tenant_id,workspace_id,agency_client_id,company_contact_id)
         VALUES ($1,$2,$3,$4,$5)`,
        [companyContextId, tenantId, workspaceId, agencyClientId, contactId],
      );
      return { agencyClientId, companyContextId };
    };
    type Company = Awaited<ReturnType<typeof company>>;
    const a = await company();
    const b = await company();
    const scopeAgent = async (id: string, scope: Company) => {
      await AgencyDataSource.query(
        `UPDATE leadflow_agents SET context_type='client',
           agency_client_id=$1, company_context_id=$2 WHERE id=$3`,
        [scope.agencyClientId, scope.companyContextId, id],
      );
    };
    const scopeChannel = async (id: string, scope: Company) => {
      await AgencyDataSource.query(
        `UPDATE inbox_channels SET scope_kind='company',
           agency_client_id=$1, company_context_id=$2 WHERE id=$3`,
        [scope.agencyClientId, scope.companyContextId, id],
      );
    };
    const defaultOf = async (channelId: string) => {
      const [row] = await AgencyDataSource.query<
        Array<{ default_agent_id: string | null }>
      >('SELECT default_agent_id FROM inbox_channels WHERE id=$1', [channelId]);
      return row.default_agent_id;
    };
    // The runtime reads only the data source.
    const runtime = InboxAgentRuntimeService.prototype as unknown as {
      resolveAgent(
        this: { dataSource: typeof AgencyDataSource },
        batch: unknown,
        conversation: unknown,
      ): Promise<{ id: string } | null>;
    };
    const resolveAgent = (
      channelId: string,
      scope: Partial<Company>,
    ): Promise<{ id: string } | null> =>
      runtime.resolveAgent.call(
        { dataSource: AgencyDataSource },
        { tenantId, workspaceId, channelId },
        { ...scope, assignedAgentId: null },
      ) as Promise<{ id: string } | null>;
    const activation = new AgentActivationPolicyService(AgencyDataSource);
    const exclusions = async (channelId: string) =>
      (await activation.evaluate({ tenantId, workspaceId, channelId }))
        .exclusions;

    const agentA = await insertAgent();
    await scopeAgent(agentA, a);
    const channelA = await insertChannel();
    await scopeChannel(channelA, a);
    const channelB = await insertChannel();
    await scopeChannel(channelB, b);
    const agencyChannel = await insertChannel();

    // A is the only eligible agent of the workspace: it still takes only A.
    await service.reconcile(ctx, { trigger: 'agent_published' });
    expect(await defaultOf(channelA)).toBe(agentA);
    expect(await defaultOf(channelB)).toBeNull();
    expect(await defaultOf(agencyChannel)).toBeNull();
    expect((await resolveAgent(channelA, a))?.id).toBe(agentA);
    await expect(
      service.reconcile(ctx, {
        channelId: channelB,
        preferredAgentId: agentA,
        trigger: 'default_changed',
      }),
    ).rejects.toThrow('not active, published and eligible');

    // A crossed binding written before this rule is neither served nor kept.
    await AgencyDataSource.query(
      `UPDATE inbox_channels SET default_agent_id=$1, ai_enabled=true
        WHERE id=$2`,
      [agentA, channelB],
    );
    await AgencyDataSource.query(
      `INSERT INTO leadflow_agent_channel_bindings
        (tenant_id,workspace_id,agent_id,channel_key,provider,external_ref,
         status,config)
       VALUES ($1,$2,$3,'whatsapp-legacy','meta',$4,'active',
               '{"isDefault":true}')`,
      [tenantId, workspaceId, agentA, channelB],
    );
    expect(await resolveAgent(channelB, b)).toBeNull();
    expect(await exclusions(channelB)).toEqual(
      expect.arrayContaining(['agent_unpublished', 'binding_ineligible']),
    );
    const [cleared] = await service.reconcile(ctx, {
      channelId: channelB,
      trigger: 'admin_check',
    });
    expect(cleared).toMatchObject({ status: 'unbound', aiEnabled: false });

    // Each side gets its own agent.
    const agentB = await insertAgent();
    await scopeAgent(agentB, b);
    const agencyAgent = await insertAgent();
    await service.reconcile(ctx, { trigger: 'agent_published' });
    expect(await defaultOf(channelA)).toBe(agentA);
    expect(await defaultOf(channelB)).toBe(agentB);
    expect(await defaultOf(agencyChannel)).toBe(agencyAgent);
    expect((await resolveAgent(channelB, b))?.id).toBe(agentB);
    expect((await resolveAgent(agencyChannel, {}))?.id).toBe(agencyAgent);
  });

  it('shares a channel between two agents and routes by rule (L3/D10)', async () => {
    const all = await insertAgent();
    const exam = await insertAgent();
    const channelId = await insertChannel();
    const rule = (id: string, trigger: string, keywords: string[] = []) =>
      AgencyDataSource.query(
        `UPDATE leadflow_agents
            SET channel_policy = channel_policy || $1::jsonb WHERE id = $2`,
        [JSON.stringify({ activationPolicy: { trigger, keywords } }), id],
      );
    const link = (agentId: string, linked = true) =>
      service.reconcile(ctx, {
        channelId,
        link: { agentId, linked },
        trigger: 'default_changed',
      });
    await rule(all, 'every_eligible');
    await rule(exam, 'every_eligible');
    await link(all);
    await expect(link(exam)).rejects.toThrow('toda conversa elegível');

    await rule(exam, 'keywords', ['exame']);
    const [result] = await link(exam);
    expect(result).toMatchObject({ status: 'active', defaultAgentId: all });

    const activation = new AgentActivationPolicyService(AgencyDataSource);
    const route = async (messageText: string) =>
      (
        await activation.evaluate({
          tenantId,
          workspaceId,
          channelId,
          messageText,
        })
      ).resolved.agentId;
    expect(await route('quero um exame')).toBe(exam);
    expect(await route('oi')).toBe(all);

    const runtime = InboxAgentRuntimeService.prototype as unknown as {
      resolveAgent(
        this: { dataSource: typeof AgencyDataSource },
        batch: unknown,
        conversation: unknown,
      ): Promise<{ id: string } | null>;
    };
    const answering = async (assignedAgentId: string | null) =>
      (
        await runtime.resolveAgent.call(
          { dataSource: AgencyDataSource },
          { tenantId, workspaceId, channelId },
          { id: randomUUID(), assignedAgentId },
        )
      )?.id;
    // The conversation stays with whoever took it; without one, the primary.
    expect(await answering(exam)).toBe(exam);
    expect(await answering(null)).toBe(all);

    await link(all, false);
    expect(await route('oi')).toBe(exam);

    // Swapping the default with one call still replaces the other agent.
    const [swapped] = await service.reconcile(ctx, {
      channelId,
      preferredAgentId: all,
      trigger: 'default_changed',
    });
    expect(swapped).toMatchObject({ status: 'active', defaultAgentId: all });
    expect(await answering(null)).toBe(all);
  });

  it('clears the default after the only agent becomes inactive', async () => {
    const agentId = await insertAgent();
    const channelId = await insertChannel();
    await service.reconcile(ctx, { channelId, trigger: 'channel_connected' });
    await AgencyDataSource.query(
      "UPDATE leadflow_agents SET status='paused' WHERE id=$1",
      [agentId],
    );
    const [result] = await service.reconcile(ctx, {
      channelId,
      trigger: 'admin_check',
    });
    expect(result).toMatchObject({ status: 'unbound', defaultAgentId: null });
  });

  it('clears an active default when the user removes the channel', async () => {
    const agentId = await insertAgent();
    const channelId = await insertChannel();
    await service.reconcile(ctx, {
      channelId,
      preferredAgentId: agentId,
      trigger: 'default_changed',
    });

    const [result] = await service.reconcile(ctx, {
      channelId,
      clearDefault: true,
      trigger: 'default_changed',
    });

    expect(result).toMatchObject({
      status: 'unbound',
      defaultAgentId: null,
      changed: true,
    });
  });
});

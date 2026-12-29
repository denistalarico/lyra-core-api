import { ConflictException } from '@nestjs/common';
import { AgentActivationPolicyService } from '../../inbox/services/agent-activation-policy.service';
import { LeadFlowAgentBindingReconcilerService } from './leadflow-agent-binding-reconciler.service';

/**
 * L3/D10 over an in-memory data source: the reconciler writes the links and the
 * activation policy reads them, as in production.
 */
type Row = Record<string, any>;

function matches(row: Row, where: Row | Row[]): boolean {
  if (Array.isArray(where)) return where.some((item) => matches(row, item));
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && '_type' in value) {
      return value._type === 'in'
        ? value._value.includes(row[key])
        : row[key] == null;
    }
    return row[key] === value;
  });
}

function repository(rows: Row[]) {
  return {
    find: async ({ where }: { where: Row }) =>
      rows.filter((row) => matches(row, where)),
    findBy: async (where: Row) => rows.filter((row) => matches(row, where)),
    findOneBy: async (where: Row) =>
      rows.find((row) => matches(row, where)) ?? null,
    create: (value: Row) => ({ ...value }),
    save: async (value: Row) => {
      // UQ_lf_default_binding_per_channel, as the database enforces it.
      const isDefault = (row: Row) =>
        row.status === 'active' && row.config?.isDefault === true;
      if (
        isDefault(value) &&
        rows.some(
          (row) =>
            row !== value &&
            isDefault(row) &&
            row.externalRef === value.externalRef,
        )
      )
        throw new Error('two active default bindings on one channel');
      if (!rows.includes(value)) {
        value.id ??= `row-${rows.length + 1}`;
        rows.push(value);
      }
      return value;
    },
    createQueryBuilder: () => {
      const filters: Array<(row: Row) => boolean> = [];
      const add = (sql: string, params: Row = {}) => {
        if (sql.includes("= 'active'"))
          filters.push((row) => row.status === 'active');
        if (sql.includes("->>'linked'"))
          filters.push((row) => row.config.linked === true);
        if (params.channelId)
          filters.push(
            (row) =>
              row.externalRef === params.channelId ||
              row.config.channelId === params.channelId,
          );
        if (params.agentId)
          filters.push((row) => row.agentId === params.agentId);
        return builder;
      };
      const found = () =>
        rows.filter((row) => filters.every((filter) => filter(row)));
      const builder = {
        where: add,
        andWhere: add,
        getMany: async () => found(),
        getOne: async () => found()[0] ?? null,
      };
      return builder;
    },
  };
}

const ids = { tenantId: 't', workspaceId: 'w' };
const ctx = { ...ids, userId: 'u' };

const agent = (id: string, trigger: string, extra: Row = {}): Row => ({
  ...ids,
  id,
  name: id,
  status: 'active',
  publishedVersionId: `v-${id}`,
  behaviorConfig: {},
  channelPolicy: {
    allowedChannels: ['whatsapp'],
    activationPolicy: {
      trigger,
      keywords: trigger === 'keywords' ? ['exame'] : [],
    },
  },
  ...extra,
});

const channel = (id: string, extra: Row = {}): Row => ({
  ...ids,
  id,
  name: id,
  type: 'whatsapp',
  provider: 'meta',
  status: 'active',
  connectionStatus: 'connected',
  defaultAgentId: null,
  aiEnabled: false,
  ...extra,
});

function setup(agents: Row[], channels: Row[] = [channel('c1')]) {
  const bindings: Row[] = [];
  const repositories: Record<string, ReturnType<typeof repository>> = {
    LeadFlowAgentEntity: repository(agents),
    InboxChannelEntity: repository(channels),
    LeadFlowAgentChannelBindingEntity: repository(bindings),
  };
  const manager = {
    query: async () => [],
    getRepository: (entity: { name: string }) => repositories[entity.name],
  };
  const dataSource = {
    ...manager,
    manager,
    transaction: async (work: (value: unknown) => unknown) => work(manager),
  };
  const reconciler = new LeadFlowAgentBindingReconcilerService(
    dataSource as never,
  );
  const activation = new AgentActivationPolicyService(dataSource as never);
  const link = (agentId: string, linked = true, channelId = 'c1') =>
    reconciler.reconcile(ctx, {
      channelId,
      link: { agentId, linked },
      trigger: 'default_changed',
    });
  const sweep = () => reconciler.reconcile(ctx, { trigger: 'agent_published' });
  const route = async (messageText: string) =>
    (await activation.evaluate({ ...ids, channelId: 'c1', messageText }))
      .resolved.agentId;
  const rowOf = (agentId: string, channelId = 'c1') =>
    bindings.find(
      (row) => row.agentId === agentId && row.externalRef === channelId,
    );
  return { agents, channels, bindings, reconciler, link, sweep, route, rowOf };
}

describe('several agents on one channel (L3/D10)', () => {
  it('keeps a single-agent channel as before, even in manual mode', async () => {
    const { channels, sweep, route, rowOf } = setup([agent('a', 'manual')]);
    await sweep();
    expect(channels[0]).toMatchObject({ defaultAgentId: 'a', aiEnabled: true });
    expect(rowOf('a')).toMatchObject({
      status: 'active',
      config: { isDefault: true, linked: true },
    });
    expect(await route('quero um exame')).toBe('a');
  });

  it('routes a shared channel by keyword, else to the catch-all agent', async () => {
    const { channels, link, route } = setup([
      agent('all', 'every_eligible'),
      agent('exam', 'keywords'),
    ]);
    await link('all');
    await link('exam');
    expect(channels[0].defaultAgentId).toBe('all');
    expect(await route('quero um exame')).toBe('exam');
    expect(await route('oi')).toBe('all');
  });

  it('refuses a second agent while the channel has a manual one', async () => {
    const { link, rowOf } = setup([
      agent('a', 'manual'),
      agent('b', 'every_eligible'),
    ]);
    await link('a');
    await expect(link('b')).rejects.toThrow(ConflictException);
    expect(rowOf('b')).toBeUndefined();
  });

  it('saves the choice of a draft and applies it on activation', async () => {
    const draft = agent('b', 'keywords', {
      status: 'draft',
      publishedVersionId: null,
    });
    const { channels, sweep, link, route, rowOf, reconciler } = setup([
      agent('a', 'every_eligible'),
      draft,
    ]);
    await link('a');
    await link('b');
    expect(rowOf('b')).toMatchObject({
      status: 'pending',
      config: { linked: true, isDefault: false },
    });
    expect(await route('quero um exame')).toBe('a');

    await reconciler.assertRouting(draft as never);
    Object.assign(draft, { status: 'active', publishedVersionId: 'v-b' });
    await sweep();
    expect(channels[0].defaultAgentId).toBe('a');
    expect(rowOf('b')!.status).toBe('active');
    expect(await route('quero um exame')).toBe('b');
  });

  it('refuses to activate a draft whose rule collides', async () => {
    const draft = agent('b', 'every_eligible', {
      status: 'draft',
      publishedVersionId: null,
    });
    const { link, reconciler } = setup([agent('a', 'every_eligible'), draft]);
    await link('a');
    await link('b');
    await expect(reconciler.assertRouting(draft as never)).rejects.toThrow(
      'toda conversa elegível',
    );
  });

  it('takes one agent off and leaves the other; the last one turns AI off for good', async () => {
    const { channels, sweep, link, rowOf } = setup([
      agent('a', 'every_eligible'),
      agent('b', 'keywords'),
    ]);
    await link('a');
    await link('b');
    await link('a', false);
    expect(channels[0]).toMatchObject({ defaultAgentId: 'b', aiEnabled: true });
    expect(rowOf('a')).toMatchObject({
      status: 'disabled',
      config: { linked: false },
    });
    await link('b', false);
    await sweep();
    expect(channels[0]).toMatchObject({
      defaultAgentId: null,
      aiEnabled: false,
    });
  });

  it('still hands a paused agent channel to the only other eligible agent', async () => {
    const first = agent('a', 'manual');
    const { agents, channels, sweep, link, rowOf } = setup([first]);
    await link('a');
    first.status = 'paused';
    agents.push(agent('b', 'manual'));
    await sweep();
    expect(channels[0].defaultAgentId).toBe('b');
    expect(rowOf('a')!.config.linked).toBeUndefined();
    first.status = 'active';
    await sweep();
    expect(channels[0].defaultAgentId).toBe('b');
  });

  it('keeps one row per channel for an agent on two numbers', async () => {
    const { sweep, rowOf } = setup(
      [agent('a', 'every_eligible')],
      [channel('c1'), channel('c2')],
    );
    await sweep();
    expect(rowOf('a', 'c1')!.status).toBe('active');
    expect(rowOf('a', 'c2')!.status).toBe('active');
  });
});

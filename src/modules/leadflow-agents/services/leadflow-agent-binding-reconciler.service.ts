import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull } from 'typeorm';
import type { RequestContext } from '../../../common/context/request-context.interface';
import { agentServesCompany } from '../../inbox/inbox-company-scope';
import { InboxChannelEntity } from '../../inbox/entities/inbox-channel.entity';
import {
  LeadFlowAgentChannelBindingEntity,
  LeadFlowAgentEntity,
} from '../entities';
import { LeadFlowAgentChannelStatus } from '../enums/leadflow-agent-channel-status.enum';
import { LeadFlowAgentStatus } from '../enums/leadflow-agent-status.enum';
import {
  channelActivationRule,
  commentActivationRule,
  findChannelConflict,
} from '../catalog/channel-routing';

export type BindingReconcileTrigger =
  | 'agent_published'
  | 'agent_activated'
  | 'agent_archived'
  | 'channel_connected'
  | 'channel_reconnected'
  | 'channel_resumed'
  | 'default_changed'
  | 'admin_check';

export type BindingReconcileResult = {
  channelId: string;
  status: 'active' | 'pending' | 'unbound' | 'choice_required';
  defaultAgentId: string | null;
  aiEnabled: boolean;
  changed: boolean;
};

/** L3/D10: one person turning one agent on or off on one channel. */
export type ChannelAgentLink = { agentId: string; linked: boolean };

type ReconcileInput = {
  channelId?: string;
  preferredAgentId?: string;
  clearDefault?: boolean;
  link?: ChannelAgentLink;
  trigger: BindingReconcileTrigger;
  requireChoice?: boolean;
};

/**
 * Binding `config.linked`: true = the agent is on the channel (served when it is
 * active and published), false = a person turned it off, absent = no decision.
 */
const isLinked = (binding: LeadFlowAgentChannelBindingEntity) =>
  binding.config?.linked === true;

@Injectable()
export class LeadFlowAgentBindingReconcilerService {
  constructor(
    @InjectDataSource('agency') private readonly dataSource: DataSource,
  ) {}

  async reconcile(
    ctx: RequestContext,
    input: ReconcileInput,
  ): Promise<BindingReconcileResult[]> {
    if (!ctx.workspaceId) throw new NotFoundException('Workspace not found.');

    return this.dataSource.transaction(async (manager) => {
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`leadflow-default-binding:${ctx.tenantId}:${ctx.workspaceId}`],
      );
      const channels = await manager.getRepository(InboxChannelEntity).find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId!,
          ...(input.channelId ? { id: input.channelId } : {}),
        },
        order: { createdAt: 'ASC' },
      });
      if (input.channelId && channels.length === 0) {
        throw new NotFoundException('Inbox channel not found.');
      }

      const results: BindingReconcileResult[] = [];
      for (const channel of channels) {
        results.push(await this.reconcileChannel(manager, ctx, channel, input));
      }
      return results;
    });
  }

  /**
   * L3/D10: refuses the agent's current rules when they collide with another
   * agent already answering on one of its channels. Called before activating an
   * agent and before saving new rules on an active one.
   */
  async assertRouting(agent: LeadFlowAgentEntity): Promise<void> {
    const manager = this.dataSource.manager;
    const scope = {
      tenantId: agent.tenantId,
      workspaceId: agent.workspaceId,
    };
    const bindings = manager.getRepository(LeadFlowAgentChannelBindingEntity);
    const own = await bindings.findBy({ ...scope, agentId: agent.id });
    const channelIds = own
      .filter(isLinked)
      .map((binding) => binding.config.channelId)
      .filter((id): id is string => typeof id === 'string');
    const channels = await manager.getRepository(InboxChannelEntity).find({
      where: [
        { ...scope, defaultAgentId: agent.id },
        ...(channelIds.length ? [{ ...scope, id: In(channelIds) }] : []),
      ],
    });
    for (const channel of channels) {
      if (
        channel.deletedAt ||
        channel.type === 'webchat' ||
        !agentServesCompany(agent, channel) ||
        !this.supportsChannel(agent, channel.type)
      )
        continue;
      const rows = await this.channelBindings(manager, scope, channel.id);
      const otherIds = [
        ...new Set([
          ...rows.filter(isLinked).map((binding) => binding.agentId),
          ...(channel.defaultAgentId ? [channel.defaultAgentId] : []),
        ]),
      ].filter((id) => id !== agent.id);
      if (!otherIds.length) continue;
      const others = await manager.getRepository(LeadFlowAgentEntity).find({
        where: { ...scope, id: In(otherIds) },
        order: { createdAt: 'ASC' },
      });
      this.assertNoConflict(channel, [
        agent,
        ...others.filter((other) => this.isEligible(other, channel)),
      ]);
    }
  }

  private async reconcileChannel(
    manager: EntityManager,
    ctx: RequestContext,
    channel: InboxChannelEntity,
    input: ReconcileInput,
  ): Promise<BindingReconcileResult> {
    const scope = {
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId!,
    };
    const rows = await this.channelBindings(manager, scope, channel.id);
    if (input.clearDefault) {
      for (const row of rows) {
        if (!isLinked(row) && row.config?.isDefault !== true) continue;
        await this.saveBinding(
          manager,
          row,
          channel.id,
          LeadFlowAgentChannelStatus.Disabled,
          { isDefault: false, linked: false },
        );
      }
      return this.unbind(manager, ctx, channel, input.trigger, 'unbound');
    }

    const usable = (
      await manager.getRepository(LeadFlowAgentEntity).find({
        where: scope,
        order: { createdAt: 'ASC' },
      })
    ).filter(
      (agent) =>
        agent.status !== LeadFlowAgentStatus.Archived &&
        agentServesCompany(agent, channel),
    );
    const eligible = usable.filter((agent) => this.isEligible(agent, channel));
    const turnedOff = new Set(
      rows.filter((row) => row.config?.linked === false).map((r) => r.agentId),
    );
    const linkedIds = new Set(rows.filter(isLinked).map((r) => r.agentId));
    const chosen = new Set(
      usable
        .filter(
          (agent) =>
            linkedIds.has(agent.id) ||
            (agent.id === channel.defaultAgentId && !turnedOff.has(agent.id)),
        )
        .map((agent) => agent.id),
    );
    let link = input.link;
    let preferredAgentId = input.preferredAgentId;
    // The Webchat widget speaks as one agent: turning another on replaces it.
    if (link?.linked && channel.type === 'webchat') {
      preferredAgentId = link.agentId;
      link = undefined;
    }

    if (preferredAgentId) {
      if (!eligible.some((agent) => agent.id === preferredAgentId)) {
        throw new ConflictException(
          'Selected default agent is not active, published and eligible for this channel.',
        );
      }
      for (const id of chosen) {
        if (id !== preferredAgentId) turnedOff.add(id);
      }
      chosen.clear();
      chosen.add(preferredAgentId);
      turnedOff.delete(preferredAgentId);
    } else if (link) {
      const agent = usable.find((item) => item.id === link.agentId);
      if (!agent) throw new NotFoundException('Agent not found.');
      if (link.linked) {
        const active =
          agent.status === LeadFlowAgentStatus.Active &&
          Boolean(agent.publishedVersionId);
        if (active && !this.supportsChannel(agent, channel.type)) {
          throw new ConflictException(
            'Selected agent is not eligible for this channel.',
          );
        }
        chosen.add(agent.id);
        turnedOff.delete(agent.id);
        // A draft or paused agent only records the choice; activating checks it.
        if (active) {
          this.assertNoConflict(
            channel,
            eligible.filter((item) => chosen.has(item.id)),
          );
        }
      } else {
        chosen.delete(agent.id);
        turnedOff.add(agent.id);
      }
    }

    let serving = eligible.filter((agent) => chosen.has(agent.id));
    // Nobody chosen can answer: the only eligible agent takes the channel, as
    // before, unless a person just turned an agent off here.
    if (!serving.length && !link && !preferredAgentId) {
      if (eligible.length === 1 && !turnedOff.has(eligible[0].id)) {
        serving = [eligible[0]];
        // The takeover is permanent for published agents. Drafts keep the
        // choice: it takes effect when they are activated.
        for (const agent of usable) {
          if (agent.publishedVersionId) chosen.delete(agent.id);
        }
        chosen.add(eligible[0].id);
      } else if (eligible.length > 1 && input.requireChoice) {
        throw new ConflictException(
          'Multiple agents are eligible. Choose the default agent explicitly.',
        );
      }
    }

    const active =
      channel.status === 'active' && channel.connectionStatus === 'connected';
    const desiredStatus = active
      ? LeadFlowAgentChannelStatus.Active
      : LeadFlowAgentChannelStatus.Pending;
    const priorAgentId = channel.defaultAgentId;
    const primary =
      serving.find((agent) => agent.id === priorAgentId) ??
      serving.find(
        (agent) =>
          channelActivationRule(agent.channelPolicy, channel.id).trigger ===
          'every_eligible',
      ) ??
      serving[0] ??
      null;
    let changed = false;

    const bindings = manager.getRepository(LeadFlowAgentChannelBindingEntity);
    const planned: Array<{
      agent: LeadFlowAgentEntity;
      row: LeadFlowAgentChannelBindingEntity;
    }> = [];
    for (const agent of usable.filter((item) => chosen.has(item.id))) {
      let row =
        rows.find(
          (item) =>
            item.agentId === agent.id && item.channelKey === channel.type,
        ) ??
        // A row no channel is using yet (created with the agent) is reused.
        (await this.unusedBinding(manager, scope, agent.id, channel.type));
      row ??= bindings.create({
        ...scope,
        agentId: agent.id,
        channelKey: channel.type,
        config: {},
      });
      planned.push({ agent, row });
    }
    // A channel has one active default row (unique index): every other row is
    // written first and the primary agent's last.
    const kept = new Set(planned.map((item) => item.row));
    for (const row of rows) {
      if (kept.has(row)) continue;
      const off = turnedOff.has(row.agentId);
      const flagged = isLinked(row) || row.config?.isDefault === true;
      // Rows nobody is using are only swept when an agent takes the channel.
      if (!off && !flagged && !serving.length) continue;
      if (
        !off &&
        !flagged &&
        row.status === LeadFlowAgentChannelStatus.Disabled
      )
        continue;
      changed ||= row.status !== LeadFlowAgentChannelStatus.Disabled;
      await this.saveBinding(
        manager,
        row,
        channel.id,
        LeadFlowAgentChannelStatus.Disabled,
        { isDefault: false, linked: off ? false : undefined },
      );
    }
    planned.sort(
      (a, b) => Number(a.agent === primary) - Number(b.agent === primary),
    );
    for (const { agent, row } of planned) {
      row.provider = channel.provider ?? channel.type;
      row.externalRef = channel.id;
      const status = serving.includes(agent)
        ? desiredStatus
        : LeadFlowAgentChannelStatus.Pending;
      changed ||= row.status !== status;
      await this.saveBinding(manager, row, channel.id, status, {
        isDefault: agent === primary,
        linked: true,
        reconciledBy: input.trigger,
      });
    }

    if (!primary) {
      return this.unbind(
        manager,
        ctx,
        channel,
        input.trigger,
        !link && eligible.length > 1 ? 'choice_required' : 'unbound',
        changed,
      );
    }

    channel.defaultAgentId = primary.id;
    // Selecting a channel for an agent IS the activation: there is no
    // separate "turn the channel on" step. A gate that only a one-off DB
    // write could flip was a latent bug, not a deliberate safeguard.
    channel.aiEnabled = true;
    await manager.getRepository(InboxChannelEntity).save(channel);

    changed ||= priorAgentId !== primary.id;
    if (changed) {
      await this.audit(
        manager,
        ctx,
        channel,
        primary.id,
        input.trigger,
        desiredStatus,
      );
    }
    return {
      channelId: channel.id,
      status: active ? 'active' : 'pending',
      defaultAgentId: primary.id,
      aiEnabled: channel.aiEnabled,
      changed,
    };
  }

  private channelBindings(
    manager: EntityManager,
    scope: { tenantId: string; workspaceId: string },
    channelId: string,
  ) {
    return manager
      .getRepository(LeadFlowAgentChannelBindingEntity)
      .createQueryBuilder('binding')
      .where('binding.tenantId = :tenantId', { tenantId: scope.tenantId })
      .andWhere('binding.workspaceId = :workspaceId', {
        workspaceId: scope.workspaceId,
      })
      .andWhere(
        "(binding.externalRef = :channelId OR binding.config->>'channelId' = :channelId)",
        { channelId },
      )
      .getMany();
  }

  private async unusedBinding(
    manager: EntityManager,
    scope: { tenantId: string; workspaceId: string },
    agentId: string,
    channelKey: string,
  ) {
    const row = await manager
      .getRepository(LeadFlowAgentChannelBindingEntity)
      .findOneBy({ ...scope, agentId, channelKey, externalRef: IsNull() });
    return row ?? null;
  }

  private async saveBinding(
    manager: EntityManager,
    binding: LeadFlowAgentChannelBindingEntity,
    channelId: string,
    status: LeadFlowAgentChannelStatus,
    flags: { isDefault: boolean; linked?: boolean; reconciledBy?: string },
  ) {
    const config = { ...binding.config, channelId, ...flags };
    if (flags.linked === undefined) delete config.linked;
    binding.status = status;
    binding.config = config as LeadFlowAgentChannelBindingEntity['config'];
    await manager
      .getRepository(LeadFlowAgentChannelBindingEntity)
      .save(binding);
  }

  private async unbind(
    manager: EntityManager,
    ctx: RequestContext,
    channel: InboxChannelEntity,
    trigger: BindingReconcileTrigger,
    status: 'unbound' | 'choice_required',
    bindingsChanged = false,
  ): Promise<BindingReconcileResult> {
    const changed = channel.defaultAgentId !== null || bindingsChanged;
    channel.defaultAgentId = null;
    channel.aiEnabled = false;
    await manager.getRepository(InboxChannelEntity).save(channel);
    if (changed) {
      await this.audit(manager, ctx, channel, null, trigger, status);
    }
    return {
      channelId: channel.id,
      status,
      defaultAgentId: null,
      aiEnabled: channel.aiEnabled,
      changed,
    };
  }

  private assertNoConflict(
    channel: InboxChannelEntity,
    agents: LeadFlowAgentEntity[],
  ) {
    if (channel.type === 'webchat') return;
    const conflict = findChannelConflict(
      { name: channel.name || channel.type, type: channel.type },
      agents.map((agent) => ({
        name: agent.name,
        rule: channelActivationRule(agent.channelPolicy, channel.id),
        commentRule: commentActivationRule(agent.channelPolicy),
      })),
    );
    if (conflict) throw new ConflictException(conflict);
  }

  private isEligible(agent: LeadFlowAgentEntity, channel: InboxChannelEntity) {
    return (
      agent.status === LeadFlowAgentStatus.Active &&
      Boolean(agent.publishedVersionId) &&
      agentServesCompany(agent, channel) &&
      this.supportsChannel(agent, channel.type)
    );
  }

  private supportsChannel(agent: LeadFlowAgentEntity, channelType: string) {
    const allowed = Array.isArray(agent.channelPolicy?.allowedChannels)
      ? agent.channelPolicy.allowedChannels
      : [];
    return allowed.includes(channelType);
  }

  private async audit(
    manager: EntityManager,
    ctx: RequestContext,
    channel: InboxChannelEntity,
    agentId: string | null,
    trigger: BindingReconcileTrigger,
    outcome: string,
  ) {
    await manager.query(
      `INSERT INTO platform_permission_audit_events
        (tenant_id, workspace_id, actor_user_id, action, resource_type,
         resource_id, risk_level, metadata)
       VALUES ($1, $2, $3, 'leadflow.default_binding.reconciled',
               'inbox_channel', $4, 'high', $5::jsonb)`,
      [
        ctx.tenantId,
        ctx.workspaceId,
        ctx.userId ?? null,
        channel.id,
        JSON.stringify({ trigger, outcome, agentId }),
      ],
    );
    await manager.query(
      `INSERT INTO inbox_domain_outbox
        (tenant_id, workspace_id, aggregate_type, aggregate_id, event_name,
         idempotency_key, payload)
       VALUES ($1, $2, 'inbox_channel', $3,
               'leadflow.agent.default_binding.reconciled', $4, $5::jsonb)
       ON CONFLICT (tenant_id, workspace_id, idempotency_key) DO NOTHING`,
      [
        ctx.tenantId,
        ctx.workspaceId,
        channel.id,
        `binding:${channel.id}:v${channel.lifecycleVersion}:${agentId ?? 'none'}:${outcome}`,
        JSON.stringify({ channelId: channel.id, agentId, trigger, outcome }),
      ],
    );
  }
}

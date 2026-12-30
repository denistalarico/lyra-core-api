import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { resolveCompanyAwareScope } from '../../common/context/company-aware-scope';
import type { RequestContext } from '../../common/context/request-context.interface';
import { analyticsDomainContext } from '../client-area-analytics/client-area-sources.adapter';
import {
  AnalyticsSourceUnavailable,
  ClientAreaSourcesRegistry,
  type AnalyticsSourceInput,
} from '../client-area-analytics/client-area-sources.registry';
import { projectAgencyPermissions } from '../client-area/client-area-agency-permission-projection';
import { toCompanyAwareScope } from '../client-area/client-area-scope';
import type {
  ClientAreaContext,
  ClientAreaModuleKey,
} from '../client-area/client-area.types';
import { ClientAreaManagementService } from '../client-area/services/client-area-management.service';
import { LeadFlowAgendaService } from '../leadflow-agenda/leadflow-agenda.service';
import { LeadFlowAgentService } from '../leadflow-agents/services/leadflow-agent.service';
import {
  operationsActionRequirement,
  type LeadFlowActionRequirement,
} from '../leadflow-agents/services/leadflow-operations-action-access.service';
import { agentChannelIds } from '../leadflow-agents/services/leadflow-operations-action-domain';
import { LeadFlowAnalyticsService } from '../leadflow-analytics/services/leadflow-analytics.service';
import { LeadFlowOperationalAnalyticsService } from '../leadflow-analytics/services/leadflow-operational-analytics.service';
import { PlatformPermissionService } from '../permissions/services/platform-permission.service';
import { OrionConfigService } from '../orion/orion-config.service';
import {
  resolveOrionPeriod,
  type OrionPeriod,
} from '../orion/tools/orion-period';
import type { OrionProposalIntent } from '../orion/tools/orion-proposal.service';
import {
  OrionToolAccessService,
  type OrionAccess,
} from '../orion/tools/orion-tool-access.service';
import {
  ORION_TOOL_CATALOG,
  type OrionToolName,
} from '../orion/tools/orion-tool-catalog';
import {
  day,
  duration,
  greet,
  INACTIVE_TEXT,
  money,
  periodLabel,
  plural,
  type OrionAnswer,
  deniedText,
  UNAVAILABLE_TEXT,
} from './orion-assistant.answers';
import {
  ORION_QUERY_INTENTS,
  type OrionAnalysisTopic,
  type OrionQueryIntent,
} from './orion-assistant.intents';

export type OrionPermission = 'ok' | 'denied' | 'inactive' | 'unsupported';

/** An agent answering: only the channels it serves (D24). */
export type OrionAgentScope = {
  id: string;
  name: string;
  status: string;
  channelIds: string[];
};

export type OrionReadInput = {
  access: OrionAccess;
  ctx: RequestContext;
  intent: OrionQueryIntent;
  period: OrionPeriod;
  firstName: string | null;
  agent?: OrionAgentScope;
  /** The agency↔client channel: everyone reads it, so no titles or items. */
  summaryOnly?: boolean;
};

const CLIENT_MODULE: Record<OrionQueryIntent, ClientAreaModuleKey> = {
  invoices: 'agency_billing',
  contract: 'agency_billing',
  approvals: 'approvals',
  tasks: 'agency_projects',
  conversations: 'leadflow_inbox',
  response_time: 'leadflow_inbox',
  handoffs: 'leadflow_inbox',
  opportunities: 'leadflow_crm',
  appointments: 'leadflow_appointments',
  social: 'analytics',
  agent_status: 'leadflow_agents',
};

/** What an agent answers about its own channels; the rest is the Orion's. */
export const AGENT_INTENTS: readonly OrionQueryIntent[] = [
  'conversations',
  'response_time',
  'handoffs',
  'opportunities',
  'appointments',
  'agent_status',
];

/** The Agency answers reuse the read tool's requirement (same keys, same route). */
const AGENCY_TOOL: Partial<Record<OrionQueryIntent, OrionToolName>> = {
  conversations: 'leadflow_operational_overview',
  response_time: 'leadflow_operational_overview',
  handoffs: 'leadflow_operational_overview',
  opportunities: 'leadflow_commercial_journey',
  appointments: 'agenda_for_day',
  agent_status: 'list_agents',
};

/** The agent is taken from the caller's own list, never trusted by id. */
export async function resolveAgentScope(
  agents: LeadFlowAgentService,
  ctx: RequestContext,
  agentId: string,
): Promise<OrionAgentScope> {
  const listed = await agents.list(ctx);
  const agent = listed.items.find(
    (item) => item.id === agentId && !item.deletedAt,
  );
  if (!agent)
    throw new NotFoundException({
      code: 'orion_agent_not_found',
      message: 'Agente não encontrado.',
    });
  return {
    id: agent.id,
    name: agent.name,
    status: agent.status,
    channelIds: agentChannelIds(agent),
  };
}

const OPEN_INVOICES = ['issued', 'partially_paid', 'overdue'];
const TOP = 5;

type Row = Record<string, unknown>;

/**
 * F7 — the data of each ready answer. `permission` is checked before every
 * read and depends only on the person and the subject, never on the wording.
 * Client answers come from the readers of the Visão Geral, so they match what
 * the person already sees on screen.
 */
@Injectable()
export class OrionAssistantDataService {
  constructor(
    private readonly sources: ClientAreaSourcesRegistry,
    private readonly management: ClientAreaManagementService,
    private readonly toolAccess: OrionToolAccessService,
    private readonly operational: LeadFlowOperationalAnalyticsService,
    private readonly commercial: LeadFlowAnalyticsService,
    private readonly agenda: LeadFlowAgendaService,
    private readonly agents: LeadFlowAgentService,
    private readonly config: OrionConfigService,
    @InjectDataSource('agency') private readonly dataSource: DataSource,
    private readonly permissions: PlatformPermissionService,
  ) {}

  async permission(
    access: OrionAccess,
    intent: OrionQueryIntent,
    agent?: OrionAgentScope,
  ): Promise<OrionPermission> {
    if (access.kind === 'agency') {
      const tool = ORION_TOOL_CATALOG.find(
        (spec) => spec.name === AGENCY_TOOL[intent],
      );
      if (!tool?.requirement) return 'unsupported';
      return (await this.toolAccess.allowed(access, tool.requirement))
        ? 'ok'
        : 'denied';
    }
    const context = access.context;
    const own = await this.clientPermission(context, CLIENT_MODULE[intent]);
    // An agent is a LeadFlow agent: its answers also need that module.
    if (own !== 'ok' || !agent) return own;
    return this.clientPermission(context, 'leadflow_agents');
  }

  /**
   * F9 (D20) — whether this person may do an action at all, before any record
   * or model: the key of the route the screen's button calls. The record itself
   * is checked when proposing and again when confirming.
   */
  async actionPermission(
    access: OrionAccess,
    intent: OrionProposalIntent,
    company: boolean,
  ): Promise<Exclude<OrionPermission, 'unsupported'>> {
    const requirement = operationsActionRequirement(
      intent,
      null,
      company,
    ) as LeadFlowActionRequirement;
    if (access.kind === 'agency') {
      for (const key of requirement.agency.anyOf)
        if (await this.permissions.can(access.permission, key)) return 'ok';
      return 'denied';
    }
    const { module, key, method } = requirement.clientArea;
    const own = await this.clientPermission(access.context, module);
    if (own !== 'ok') return own;
    const level = access.context.memberAccess?.[module]?.level;
    return projectAgencyPermissions(
      module,
      level!,
      access.context.accountRole,
    ).some((grant) => grant.key === key && grant.methods.includes(method))
      ? 'ok'
      : 'denied';
  }

  /** The subjects this person may ask about, for the examples. */
  async allowed(
    access: OrionAccess,
    agent?: OrionAgentScope,
  ): Promise<OrionQueryIntent[]> {
    const intents = agent ? AGENT_INTENTS : ORION_QUERY_INTENTS;
    const checks = await Promise.all(
      intents.map((intent) => this.permission(access, intent, agent)),
    );
    return intents.filter((_, index) => checks[index] === 'ok');
  }

  /** A module for the company and for this member (D3 for Financeiro). */
  async clientPermission(
    context: ClientAreaContext,
    module: ClientAreaModuleKey,
  ): Promise<Exclude<OrionPermission, 'unsupported'>> {
    // Billing has no module level: only Owner or Financeiro (D3).
    if (
      module === 'agency_billing' &&
      (context.accountRole ?? context.role) !== 'client_owner' &&
      !context.responsibilities?.financeiro
    )
      return 'denied';
    const member = context.memberAccess?.[module];
    if (member?.available && member.level) return 'ok';
    const company = await this.management.resolveCompanyModules({
      tenantId: context.tenantId,
      workspaceId: context.workspaceId,
      agencyClientId: context.agencyClientId,
      companyContextId: context.companyContextId,
    });
    return company[module] ? 'denied' : 'inactive';
  }

  /**
   * The channel, asked by the agency: how many pieces wait for the company.
   * The cards of those approvals are already in that conversation.
   */
  async companyApprovals(
    scope: NonNullable<AnalyticsSourceInput['scope']>,
  ): Promise<string> {
    const modules = await this.management.resolveCompanyModules(scope);
    if (!modules.approvals) return INACTIVE_TEXT;
    const { items } = (await this.sources
      .get('social.approvals')
      .read({ scope, userId: '', query: {} })) as { items: Row[] };
    const waiting = items.filter((item) => item.needsYou).length;
    return waiting
      ? `Há ${plural(waiting, 'peça esperando', 'peças esperando')} a aprovação da empresa.`
      : 'Não há nada esperando a aprovação da empresa.';
  }

  /**
   * The channel, asked by the agency: the company's numbers, only for a module
   * the company has too (the same one its own people need) and for who reaches
   * that client and holds the Agency key.
   */
  async companyNumbers(
    scope: NonNullable<AnalyticsSourceInput['scope']>,
    user: {
      tenantId: string;
      workspaceId: string;
      userId: string;
      role?: string | null;
    },
    intent: OrionQueryIntent,
    period: OrionPeriod,
  ): Promise<string> {
    const modules = await this.management.resolveCompanyModules(scope);
    if (!modules[CLIENT_MODULE[intent]]) return INACTIVE_TEXT;
    const permission = {
      tenantId: user.tenantId,
      workspaceId: user.workspaceId,
      userId: user.userId,
      role: user.role ?? 'member',
    };
    const access: OrionAccess = { kind: 'agency', permission };
    const allowed =
      (await this.permissions.canAccessClient({
        ...permission,
        clientId: scope.agencyClientId,
      })) && (await this.permission(access, intent)) === 'ok';
    if (!allowed) return deniedText(null, intent, 'agency');
    const found = await this.read({
      access,
      ctx: analyticsDomainContext(
        { scope, userId: user.userId, query: {} },
        'leadflow',
      ),
      intent,
      period,
      firstName: null,
      summaryOnly: true,
    });
    return found?.text ?? UNAVAILABLE_TEXT;
  }

  /** `null` when the source could not be read. */
  async read(input: OrionReadInput): Promise<OrionAnswer | null> {
    try {
      switch (input.intent) {
        case 'invoices':
          return await this.invoices(input);
        case 'contract':
          return await this.contract(input);
        case 'approvals':
          return await this.approvals(input);
        case 'tasks':
          return await this.tasks(input);
        case 'conversations':
        case 'response_time':
        case 'handoffs':
          return await this.service(input);
        case 'opportunities':
          return await this.opportunities(input);
        case 'appointments':
          return await this.appointments(input);
        case 'social':
          return await this.social(input);
        case 'agent_status':
          return await this.agentStatus(input);
      }
    } catch (error) {
      if (!(error instanceof AnalyticsSourceUnavailable)) throw error;
      if (error.reason === 'source_not_configured')
        return answer(
          greet(input.firstName, 'ainda não há conta conectada para isso.'),
        );
      return null;
    }
  }

  /**
   * F8 — everything an analysis receives: counts and averages of the period and
   * of the one before it, with no name, title or text of anyone. `null` when
   * there is nothing to analyze. The caller checks the permission first.
   */
  async aggregates(input: {
    context: ClientAreaContext;
    topic: OrionAnalysisTopic;
    period: OrionPeriod;
    agent?: OrionAgentScope;
  }): Promise<Record<string, unknown> | null> {
    const access = { kind: 'client_area' as const, context: input.context };
    if (input.topic === 'social') return this.socialAggregates(access);
    const read: OrionReadInput = {
      access,
      ctx: this.leadflowContext({ access } as OrionReadInput),
      intent: 'conversations',
      period: input.period,
      firstName: null,
      agent: input.agent,
    };
    const range = resolveOrionPeriod(input.period, this.config.timeZone);
    const before = {
      from: new Date(2 * range.from.getTime() - range.to.getTime()),
      to: range.from,
    };
    const totals = (window: { from: Date; to: Date }) =>
      input.topic === 'service'
        ? this.serviceTotals(read, window)
        : this.salesTotals(read, window);
    const [current, previous] = await Promise.all([
      totals(range),
      totals(before),
    ]);
    const empty = (values: object) =>
      Object.values(values).every((value) => !value);
    if (empty(current) && empty(previous)) return null;
    // "Em aberto" is today's stock, not something the window before had.
    return {
      current,
      previous:
        'open' in previous ? { ...previous, open: undefined } : previous,
    };
  }

  private async socialAggregates(
    access: OrionAccess,
  ): Promise<Record<string, unknown> | null> {
    type Totals = { views: number | null; followersGained: number | null };
    let data: {
      windows: Array<{
        days: number;
        current: Totals;
        previous: Totals | null;
      }>;
    };
    try {
      data = await this.source('social.organic', access);
    } catch (error) {
      if (
        error instanceof AnalyticsSourceUnavailable &&
        error.reason === 'source_not_configured'
      )
        return null;
      throw error;
    }
    // Field by field: nothing else of the source reaches the model.
    const numbers = (totals: Totals | null) =>
      totals && {
        views: totals.views,
        followersGained: totals.followersGained,
      };
    const windows = data.windows.map((window) => ({
      days: window.days,
      current: numbers(window.current),
      previous: numbers(window.previous),
    }));
    // `null` is a number nobody has; zero was read. Something to analyze takes
    // a current reading and a number above zero in it or in the window before.
    const read = windows.some((window) =>
      Object.values(window.current ?? {}).some((value) => value !== null),
    );
    const moved = windows.some((window) =>
      [window.current, window.previous].some(
        (totals) => totals?.views || totals?.followersGained,
      ),
    );
    return read && moved ? { windows } : null;
  }

  private source<T>(key: string, access: OrionAccess): Promise<T> {
    if (access.kind !== 'client_area')
      throw new AnalyticsSourceUnavailable('module_unavailable');
    return this.sources
      .get(key)
      .read(sourceInput(access.context)) as Promise<T>;
  }

  /** The LeadFlow services' context, built from the proven membership. */
  private leadflowContext(
    input: Pick<OrionReadInput, 'access' | 'ctx'>,
  ): RequestContext {
    return input.access.kind === 'client_area'
      ? analyticsDomainContext(sourceInput(input.access.context), 'leadflow')
      : input.ctx;
  }

  private async invoices(input: OrionReadInput): Promise<OrionAnswer> {
    const data = await this.source<{
      invoices: Row[];
      pix: { key: string; keyType: string | null } | null;
    }>('agency.invoices', input.access);
    const open = data.invoices.filter((row) =>
      OPEN_INVOICES.includes(String(row.status)),
    );
    // Oldest due date first.
    open.sort(
      (a, b) =>
        new Date((a.dueDate ?? 0) as string).getTime() -
        new Date((b.dueDate ?? 0) as string).getTime(),
    );
    if (!open.length)
      return answer(greet(input.firstName, 'não há faturas em aberto.'), [
        { target: 'billing' },
      ]);
    const lines = open.slice(0, TOP).map((row) => {
      const value = money(row.balanceDue, row.currency as string | null);
      const late = row.status === 'overdue' ? ' (em atraso)' : '';
      return `• Fatura ${(row.invoiceNumber ?? '') as string}: ${value}, vence em ${day(row.dueDate)}${late}`;
    });
    // The key belongs to the agency's BRL account (F4).
    const pix =
      data.pix && open.some((row) => (row.currency ?? 'BRL') === 'BRL')
        ? [`Chave Pix: ${data.pix.key}`]
        : [];
    return answer(
      [
        greet(
          input.firstName,
          `você tem ${plural(open.length, 'fatura', 'faturas')} em aberto:`,
        ),
        ...lines,
        ...pix,
        'O PDF está em cada fatura.',
      ].join('\n'),
      open
        .slice(0, TOP)
        .map((row) => ({ target: 'invoice' as const, id: String(row.id) })),
    );
  }

  private async contract(input: OrionReadInput): Promise<OrionAnswer> {
    const { current } = await this.source<{ current: Row | null }>(
      'agency.contract',
      input.access,
    );
    const links = [{ target: 'contract' as const }];
    if (!current)
      return answer(
        greet(input.firstName, 'não encontrei contrato vigente assinado.'),
        links,
      );
    const lines = [
      greet(
        input.firstName,
        `seu contrato: ${(current.title ?? '') as string}.`,
      ),
      current.validUntil
        ? `Vigência até ${day(current.validUntil)}.`
        : 'Sem data de término.',
    ];
    if (current.terminatesAt)
      lines.push(`Encerramento marcado para ${day(current.terminatesAt)}.`);
    else if (current.autoRenewal) lines.push('Renovação automática.');
    if (current.monthlyValue != null)
      lines.push(
        `Mensalidade: ${money(current.monthlyValue, current.currency as string | null)}${
          current.dueDay ? `, vence no dia ${current.dueDay as number}` : ''
        }.`,
      );
    return answer(lines.join('\n'), links);
  }

  private async approvals(input: OrionReadInput): Promise<OrionAnswer> {
    const { items } = await this.source<{ items: Row[] }>(
      'social.approvals',
      input.access,
    );
    const waiting = items.filter((item) => item.needsYou);
    const links = [{ target: 'approvals' as const }];
    if (!waiting.length)
      return answer(
        greet(input.firstName, 'não há nada esperando a sua aprovação.'),
        links,
      );
    const lead = greet(
      input.firstName,
      `há ${plural(waiting.length, 'peça esperando', 'peças esperando')} a sua aprovação`,
    );
    if (input.summaryOnly) return answer(`${lead}.`, links);
    return answer(
      [
        `${lead}:`,
        ...waiting.slice(0, TOP).map((item) => `• ${String(item.title)}`),
      ].join('\n'),
      links,
    );
  }

  private async tasks(input: OrionReadInput): Promise<OrionAnswer> {
    const rows = await this.source<Array<{ title: string; dueDate: Date }>>(
      'agency.tasks.deadlines',
      input.access,
    );
    const links = [{ target: 'tasks' as const }];
    if (!rows.length)
      return answer(
        greet(input.firstName, 'não há tarefas com prazo em aberto.'),
        links,
      );
    const now = Date.now();
    const late = rows.filter((row) => new Date(row.dueDate).getTime() < now);
    const next = rows.filter((row) => new Date(row.dueDate).getTime() >= now);
    const counts = [
      late.length ? plural(late.length, 'atrasada', 'atrasadas') : null,
      next.length ? plural(next.length, 'a vencer', 'a vencer') : null,
    ]
      .filter(Boolean)
      .join(' e ');
    const lead = greet(
      input.firstName,
      `${plural(rows.length, 'tarefa', 'tarefas')} com prazo em aberto: ${counts}.`,
    );
    if (input.summaryOnly)
      return answer(
        next.length ? `${lead} Próximo prazo: ${day(next[0].dueDate)}.` : lead,
        links,
      );
    return answer(
      [
        lead,
        ...[...late, ...next]
          .slice(0, TOP)
          .map(
            (row) =>
              `• ${row.title} (${day(row.dueDate)}${new Date(row.dueDate).getTime() < now ? ', atrasada' : ''})`,
          ),
      ].join('\n'),
      links,
    );
  }

  /** Conversations, first response and handoffs: the screen's own numbers. */
  private async service(input: OrionReadInput): Promise<OrionAnswer> {
    const totals = await this.serviceTotals(input);
    const when = periodLabel(input.period);
    const owner = input.agent ? 'nos meus canais, ' : '';
    let text: string;
    if (input.intent === 'handoffs')
      text = `${owner}${plural(totals.handoffs, 'passagem', 'passagens')} para humano.`;
    else if (input.intent === 'response_time')
      text =
        totals.firstResponseSeconds === null
          ? `${owner}ainda não há resposta para medir o tempo.`
          : `${owner}o tempo médio da primeira resposta foi de ${duration(totals.firstResponseSeconds)}.`;
    else
      text = `${owner}${plural(totals.conversations, 'conversa', 'conversas')}, ${plural(totals.responded, 'respondida', 'respondidas')}; ${plural(totals.inbound, 'mensagem recebida', 'mensagens recebidas')}.`;
    return answer(greet(input.firstName, `${when.toLowerCase()}, ${text}`), [
      { target: 'conversations' },
    ]);
  }

  private async serviceTotals(
    input: OrionReadInput,
    window?: { from: Date; to: Date },
  ) {
    const ctx = this.leadflowContext(input);
    const { from, to } =
      window ?? resolveOrionPeriod(input.period, this.config.timeZone);
    const range = { from: from.toISOString(), to: to.toISOString() };
    const channels: (string | undefined)[] = input.agent
      ? input.agent.channelIds
      : [undefined];
    const results = await Promise.all(
      channels.map((channelId) =>
        this.operational
          .getOverview(ctx, channelId ? { ...range, channelId } : range)
          .catch((error: unknown) => {
            // A bound channel that is not of this company contributes nothing.
            if (channelId && error instanceof BadRequestException) return null;
            throw error;
          }),
      ),
    );
    const totals = {
      conversations: 0,
      responded: 0,
      inbound: 0,
      handoffs: 0,
      firstResponseSeconds: null as number | null,
    };
    let weighted = 0;
    let weight = 0;
    for (const result of results) {
      if (!result) continue;
      const summary = result.messages.summary;
      totals.conversations += summary.conversations;
      totals.responded += summary.respondedConversations;
      totals.inbound += summary.inbound;
      totals.handoffs += result.messages.handoffs.requested;
      if (summary.averageFirstResponseSeconds !== null) {
        const count = Math.max(1, summary.respondedConversations);
        weighted += summary.averageFirstResponseSeconds * count;
        weight += count;
      }
    }
    if (weight) totals.firstResponseSeconds = weighted / weight;
    return totals;
  }

  private async opportunities(input: OrionReadInput): Promise<OrionAnswer> {
    const totals = await this.salesTotals(
      input,
      resolveOrionPeriod(input.period, this.config.timeZone),
    );
    const owner = input.agent ? 'nos meus canais, ' : '';
    return answer(
      greet(
        input.firstName,
        `${periodLabel(input.period).toLowerCase()}, ${owner}${plural(totals.created, 'oportunidade nova', 'oportunidades novas')}, ${plural(totals.won, 'ganha', 'ganhas')} e ${plural(totals.lost, 'perdida', 'perdidas')}. Em aberto: ${totals.open.toLocaleString('pt-BR')}.`,
      ),
      [{ target: 'crm' }],
    );
  }

  private async salesTotals(
    input: OrionReadInput,
    { from, to }: { from: Date; to: Date },
  ) {
    const ctx = this.leadflowContext(input);
    type Totals = {
      created: number;
      open: number;
      won: number;
      lost: number;
    };
    let totals: Totals;
    if (input.agent) {
      const scope = resolveCompanyAwareScope(ctx);
      const [row]: Totals[] = await this.dataSource.query(
        `SELECT count(*) FILTER (WHERE o.created_at >= $6 AND o.created_at < $7)::int AS created,
                count(*) FILTER (WHERE o.status = 'open')::int AS open,
                count(*) FILTER (WHERE o.won_at >= $6 AND o.won_at < $7)::int AS won,
                count(*) FILTER (WHERE o.lost_at >= $6 AND o.lost_at < $7)::int AS lost
           FROM crm_opportunities o
           JOIN inbox_conversations c
             ON c.id = o.inbox_conversation_id
            AND c.tenant_id = o.tenant_id AND c.workspace_id = o.workspace_id
          WHERE o.tenant_id = $1 AND o.workspace_id = $2 AND o.deleted_at IS NULL
            AND o.agency_client_id IS NOT DISTINCT FROM $3::uuid
            AND o.company_context_id IS NOT DISTINCT FROM $4::uuid
            AND c.channel_id = ANY($5::uuid[])`,
        [
          scope.tenantId,
          scope.workspaceId,
          scope.agencyClientId,
          scope.companyContextId,
          input.agent.channelIds,
          from,
          to,
        ],
      );
      totals = row;
    } else {
      const { summary } = await this.commercial.getCommercialJourney(ctx, {
        from: from.toISOString(),
        to: to.toISOString(),
      });
      totals = {
        created: summary.opportunities,
        open: summary.open,
        won: summary.won,
        lost: summary.lost,
      };
    }
    return totals;
  }

  private async appointments(input: OrionReadInput): Promise<OrionAnswer> {
    let upcoming: Array<{ title: string; startAt: Date | string | null }>;
    if (input.agent) {
      upcoming = await this.agentAppointments(input, input.agent);
    } else if (input.access.kind === 'client_area') {
      upcoming = (
        await this.source<{ items: typeof upcoming }>(
          'leadflow.appointments',
          input.access,
        )
      ).items;
    } else {
      upcoming = upcomingOf(await this.agenda.listAppointments(input.ctx));
    }
    const links = [{ target: 'appointments' as const }];
    if (!upcoming.length)
      return answer(
        greet(input.firstName, 'não há compromissos marcados à frente.'),
        links,
      );
    const format = new Intl.DateTimeFormat('pt-BR', {
      timeZone: this.config.timeZone,
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    const when = (startAt: Date | string | null) =>
      format.format(new Date(startAt as string));
    // A title may name a lead: the channel gets the next time only.
    if (input.summaryOnly)
      return answer(
        greet(
          input.firstName,
          `há compromissos marcados; o próximo é em ${when(upcoming[0].startAt)}.`,
        ),
        links,
      );
    return answer(
      [
        greet(input.firstName, 'próximos compromissos:'),
        ...upcoming
          .slice(0, TOP)
          .map((item) => `• ${when(item.startAt)} — ${item.title}`),
      ].join('\n'),
      links,
    );
  }

  /** Visibility of the person first, then only the agent's channels. */
  private async agentAppointments(
    input: OrionReadInput,
    agent: OrionAgentScope,
  ) {
    const ctx = this.leadflowContext(input);
    const context =
      input.access.kind === 'client_area' ? input.access.context : null;
    const items = upcomingOf(
      context
        ? await this.agenda.listOverviewAppointments(
            ctx,
            context.accountRole === 'client_owner' ||
              context.memberAccess?.leadflow_appointments?.level === 'manager',
          )
        : await this.agenda.listAppointments(ctx),
    );
    if (!items.length || !agent.channelIds.length) return [];
    const scope = resolveCompanyAwareScope(ctx);
    const rows: Array<{ id: string }> = await this.dataSource.query(
      `SELECT s.id FROM scheduled_items s
         JOIN inbox_conversations c
           ON c.id = s.source_conversation_id
          AND c.tenant_id = s.tenant_id AND c.workspace_id = s.workspace_id
        WHERE s.tenant_id = $1 AND s.workspace_id = $2
          AND s.agency_client_id IS NOT DISTINCT FROM $3::uuid
          AND s.company_context_id IS NOT DISTINCT FROM $4::uuid
          AND c.channel_id = ANY($5::uuid[]) AND s.id = ANY($6::uuid[])`,
      [
        scope.tenantId,
        scope.workspaceId,
        scope.agencyClientId,
        scope.companyContextId,
        agent.channelIds,
        items.map((item) => item.id),
      ],
    );
    const ids = new Set(rows.map((row) => row.id));
    return items.filter((item) => ids.has(item.id));
  }

  private async social(input: OrionReadInput): Promise<OrionAnswer> {
    const data = await this.source<{
      windows: Array<{
        days: number;
        current: { views: number | null; followersGained: number | null };
      }>;
    }>('social.organic', input.access);
    const count = (value: number | null) =>
      value === null ? 'sem dado' : value.toLocaleString('pt-BR');
    return answer(
      [
        greet(input.firstName, 'suas redes sociais:'),
        ...data.windows.map(
          (window) =>
            `• ${window.days} dias: ${count(window.current.views)} visualizações; ${count(window.current.followersGained)} novos seguidores`,
        ),
      ].join('\n'),
      [{ target: 'analytics' }],
    );
  }

  private async agentStatus(input: OrionReadInput): Promise<OrionAnswer> {
    const label = (status: string) =>
      ({ active: 'ativo', paused: 'pausado', draft: 'em configuração' })[
        status
      ] ?? 'inativo';
    if (input.agent)
      return answer(
        greet(input.firstName, `estou ${label(input.agent.status)}.`),
      );
    const listed = await this.agents.list(input.ctx);
    const items = listed.items.filter(
      (agent) => !agent.deletedAt && !agent.archivedAt,
    );
    if (!items.length)
      return answer(greet(input.firstName, 'não há agentes configurados.'));
    return answer(
      [
        greet(input.firstName, 'situação dos agentes:'),
        ...items
          .slice(0, 10)
          .map((agent) => `• ${agent.name}: ${label(agent.status)}`),
      ].join('\n'),
    );
  }
}

function answer(text: string, links: OrionAnswer['links'] = []): OrionAnswer {
  return { text, links };
}

function sourceInput(context: ClientAreaContext): AnalyticsSourceInput {
  return {
    scope: toCompanyAwareScope(context),
    userId: context.userId,
    context,
    query: {},
  };
}

function upcomingOf<T extends { startAt: Date | null; status: string }>(
  items: T[],
): Array<T & { startAt: Date }> {
  return items
    .filter(
      (item): item is T & { startAt: Date } =>
        item.startAt !== null &&
        item.startAt.getTime() >= Date.now() &&
        !['cancelled', 'missed', 'completed'].includes(item.status),
    )
    .sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
}

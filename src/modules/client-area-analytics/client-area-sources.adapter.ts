import { projectSocialAnalyticsData } from './client-area-social-data.projection';
import type { InboxConversationEntity } from '../inbox/entities/inbox-conversation.entity';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type {
  RequestContext,
  ProductKey,
} from '../../common/context/request-context.interface';
import { ProjectsCrudService } from '../projects/services/projects-crud.service';
import { TasksCrudService } from '../projects/services/tasks-crud.service';
import { ProjectStatus } from '../projects/enums';
import { clientAreaFollowsOnly } from '../projects/client-area/project-visibility';
import type { ClientAreaContext } from '../client-area/client-area.types';
import { ClientAgencyBillingService } from '../client-agency-billing/client-agency-billing.service';
import { ClientApprovalsService } from '../social-approvals/client/client-approvals.service';
import { SocialPlannerService } from '../social-planner/services/social-planner.service';
import { SocialAnalyticsReadService } from '../social-integrations/services/social-analytics-read.service';
import { InboxService } from '../inbox/inbox.service';
import { LeadFlowAgendaService } from '../leadflow-agenda/leadflow-agenda.service';
import { LeadFlowOverviewService } from '../leadflow-analytics/services/leadflow-overview.service';
import { LeadFlowAnalyticsService } from '../leadflow-analytics/services/leadflow-analytics.service';
import { LeadFlowTimeseriesService } from '../leadflow-analytics/services/leadflow-timeseries.service';
import { LeadFlowOperationalAnalyticsService } from '../leadflow-analytics/services/leadflow-operational-analytics.service';
import { SocialOrganicAnalyticsReadService } from '../social-organic/analytics/social-organic-analytics-read.service';
import {
  ClientAreaSourcesRegistry,
  AnalyticsSourceUnavailable,
  type AnalyticsSourceInput,
} from './client-area-sources.registry';

/** Scope was produced by toCompanyAwareScope (or the Agency's resolved managed context).
 * This adapter never constructs an Agency role for a client or accepts browser authority. */
export function analyticsDomainContext(
  input: AnalyticsSourceInput,
  productKey: ProductKey,
): RequestContext & { workspaceId: string; userId: string } {
  if (input.agencyContext) {
    return {
      ...input.agencyContext,
      workspaceId: input.agencyContext.workspaceId!,
      userId: input.userId,
      managedContext: {
        productKey,
        operatingMode: 'agency',
        clientId: null,
        companyContextId: null,
        managedTenantId: null,
      },
    };
  }
  if (!input.scope) throw new AnalyticsSourceUnavailable('module_unavailable');
  return {
    tenantId: input.scope.tenantId,
    workspaceId: input.scope.workspaceId,
    userId: input.userId,
    managedContext: {
      productKey,
      operatingMode: 'client',
      clientId: input.scope.agencyClientId,
      companyContextId: input.scope.companyContextId,
      managedTenantId: null,
    },
  };
}
function companyScope(input: AnalyticsSourceInput) {
  if (!input.scope) throw new AnalyticsSourceUnavailable('module_unavailable');
  return input.scope;
}
/** Calendar days `[today - (days - 1), today]` as YYYY-MM-DD (UTC). */
export function calendarWindow(days: number, now = new Date()) {
  const until = now.toISOString().slice(0, 10);
  const since = new Date(now.getTime() - (days - 1) * 86400000)
    .toISOString()
    .slice(0, 10);
  return { since, until };
}
/** The Overview's 7D/30D toggles: each window with the window right before it. */
const OVERVIEW_WINDOWS = [7, 30] as const;
/** `calendarWindow(days)` ending `offsetDays` before today. */
function calendarRange(days: number, offsetDays = 0, now = new Date()) {
  return calendarWindow(days, new Date(now.getTime() - offsetDays * 86400000));
}
/** Calendar range as instants; the current window ends now. */
function rangeInstants(
  range: { since: string; until: string },
  now = new Date(),
) {
  const end = new Date(`${range.until}T23:59:59.999Z`);
  return {
    from: `${range.since}T00:00:00.000Z`,
    to: (end > now ? now : end).toISOString(),
  };
}
function sumNullable(values: Array<number | string | null | undefined>) {
  const present = values.filter(
    (value): value is number | string => value !== null && value !== undefined,
  );
  return present.length
    ? present.reduce<number>((total, value) => total + Number(value), 0)
    : null;
}
/** Asset types read for the Overview's social networks card, one per network. */
const ORGANIC_OVERVIEW_PROVIDERS = new Set([
  'facebook_page',
  'instagram_professional',
  'youtube_channel',
  'tiktok_business_account',
  'tiktok_account',
  'linkedin_organization',
  'threads_account',
]);
export function analyticsPeriod(input: AnalyticsSourceInput) {
  const to = input.query.to ? new Date(input.query.to) : new Date();
  const from = input.query.from
    ? new Date(input.query.from)
    : new Date(to.getTime() - 7 * 86400000);
  return { from: from.toISOString(), to: to.toISOString() };
}
/** 2026-12-06 — a client Member counts only the projects and tasks they follow. */
const projectsClientArea = (context?: ClientAreaContext) =>
  context && {
    ...context,
    followersOnly: clientAreaFollowsOnly(context),
  };
/** The projection adapter registers real canonical readers at module init (D-09), never a DI token bound by a third module. */
@Injectable()
export class ClientAreaSourcesAdapter implements OnModuleInit {
  constructor(
    private readonly registry: ClientAreaSourcesRegistry,
    private readonly projects: ProjectsCrudService,
    private readonly tasks: TasksCrudService,
    private readonly billing: ClientAgencyBillingService,
    private readonly approvals: ClientApprovalsService,
    private readonly planner: SocialPlannerService,
    private readonly paid: SocialAnalyticsReadService,
    private readonly inbox: InboxService,
    private readonly agenda: LeadFlowAgendaService,
    private readonly lfOverview: LeadFlowOverviewService,
    private readonly commercial: LeadFlowAnalyticsService,
    private readonly lfTimeseries: LeadFlowTimeseriesService,
    private readonly organic: SocialOrganicAnalyticsReadService,
    private readonly operational: LeadFlowOperationalAnalyticsService,
  ) {}
  onModuleInit() {
    this.registry.register({
      key: 'agency.projects',
      modules: ['agency_projects'],
      read: async (input) =>
        (
          await this.projects.list(
            {
              ...analyticsDomainContext(input, 'agency'),
              clientArea: projectsClientArea(input.context),
            },
            {
              ...(input.scope ? { clientId: input.scope.agencyClientId } : {}),
              status: ProjectStatus.Active,
            },
          )
        ).map((row) => ({
          id: row.id,
          name: row.name,
          status: row.status,
          priority: row.priority,
          dueDate: row.dueDate,
        })),
    });
    this.registry.register({
      key: 'agency.tasks',
      modules: ['agency_projects'],
      read: async (input) =>
        (
          await this.tasks.listWorkspaceTasks(
            {
              ...analyticsDomainContext(input, 'agency'),
              clientArea: projectsClientArea(input.context),
            },
            input.scope ? { clientId: input.scope.agencyClientId } : {},
          )
        )
          .filter(
            (row) =>
              row.dueDate &&
              row.dueDate.getTime() >= Date.now() &&
              !['done', 'cancelled', 'archived'].includes(row.status),
          )
          .sort((a, b) => a.dueDate!.getTime() - b.dueDate!.getTime())
          .slice(0, 10)
          .map((row) => ({
            id: row.id,
            title: row.title,
            status: row.status,
            priority: row.priority,
            dueDate: row.dueDate,
            projectId: row.projectId,
          })),
    });
    // F7 — the Orion's deadlines: the same list, late tasks included.
    this.registry.register({
      key: 'agency.tasks.deadlines',
      modules: ['agency_projects'],
      read: async (input) =>
        (
          await this.tasks.listWorkspaceTasks(
            {
              ...analyticsDomainContext(input, 'agency'),
              clientArea: projectsClientArea(input.context),
            },
            input.scope ? { clientId: input.scope.agencyClientId } : {},
          )
        )
          .filter(
            (row) =>
              row.dueDate &&
              !['done', 'cancelled', 'archived'].includes(row.status),
          )
          .sort((a, b) => a.dueDate!.getTime() - b.dueDate!.getTime())
          .map((row) => ({ title: row.title, dueDate: row.dueDate })),
    });
    this.registry.register({
      key: 'agency.invoices',
      modules: ['agency_billing'],
      ownerOnly: true,
      read: async (input) => {
        const scope = companyScope(input);
        const invoices = (
          await this.billing.invoicesInScope({
            ...scope,
            sharedBilling:
              (input.context?.accountRole ?? input.context?.role) ===
              'client_owner',
          })
        ).invoices.filter((row) =>
          ['issued', 'partially_paid', 'overdue'].includes(row.status),
        );
        // F4 — the due-date card's Pix key, only when there is something to pay.
        return {
          invoices,
          pix: invoices.length
            ? await this.billing.paymentPix({ ...scope, userId: input.userId })
            : null,
        };
      },
    });
    this.registry.register({
      key: 'agency.contract',
      modules: ['agency_billing'],
      ownerOnly: true,
      read: async (input) => ({
        current: (
          await this.billing.contractHistoryInScope(companyScope(input))
        ).current,
      }),
    });
    this.registry.register({
      key: 'social.approvals',
      modules: ['approvals'],
      read: async (input) => ({
        items: (await this.approvals.list(companyScope(input))).items
          .filter((row) => row.needsYou || row.downloadable)
          .map((row) => ({
            id: row.id,
            title: row.title,
            status: row.status,
            needsYou: row.needsYou,
            downloadable: row.downloadable,
            versionLabel: row.versionLabel,
          })),
      }),
    });
    this.registry.register({
      key: 'social.contents',
      modules: ['social_planner'],
      read: async (input) => {
        const now = new Date(),
          from = now.toISOString().slice(0, 10),
          until = new Date(now.getTime() + 7 * 86400000)
            .toISOString()
            .slice(0, 10);
        const scope = companyScope(input);
        const plans = await this.planner.listPlans(scope);
        const groups = await Promise.all(
          plans.items.map((plan) => this.planner.listContent(scope, plan.id)),
        );
        return {
          period: { from, until, untilExclusive: true },
          items: groups
            .flatMap((g) => g.items)
            .filter(
              (row) =>
                row.plannedDate &&
                row.plannedDate >= from &&
                row.plannedDate < until,
            )
            .sort((a, b) =>
              String(a.plannedDate).localeCompare(String(b.plannedDate)),
            )
            .slice(0, 20)
            .map((row) => ({
              id: row.id,
              planId: row.planId,
              title: row.title,
              plannedDate: row.plannedDate,
              planningStatus: row.planningStatus,
            })),
        };
      },
    });
    this.registry.register({
      key: 'social.campaign',
      modules: ['social_campaigns'],
      read: async (input) => {
        const scope = companyScope(input);
        const connections = await this.paid.listConnections(scope);
        if (!connections.length)
          throw new AnalyticsSourceUnavailable('source_not_configured');
        // 2026-12-03: the campaign is chosen over 30 days; its daily points
        // cover 60, so the Overview's 7D/30D compares with the window before.
        const period = calendarWindow(30);
        const results = await Promise.all(
          connections.map(async (connection) => {
            const latest = await this.paid.latestCampaign({
              ...scope,
              connectionId: connection.id,
              since: period.since,
              until: period.until,
            });
            return latest ? { connectionId: connection.id, latest } : null;
          }),
        );
        const selected =
          results
            .filter((row): row is NonNullable<typeof row> => row !== null)
            .sort((a, b) =>
              b.latest.selectedAt.localeCompare(a.latest.selectedAt),
            )[0] ?? null;
        if (!selected) return { campaign: projectSocialAnalyticsData(null) };
        const series = await this.paid.timeseries({
          ...scope,
          connectionId: selected.connectionId,
          since: calendarWindow(60).since,
          until: period.until,
          campaignExternalId: selected.latest.externalId,
        });
        return {
          campaign: projectSocialAnalyticsData({
            ...selected.latest,
            points: series.points,
          }),
        };
      },
    });
    this.registry.register({
      key: 'leadflow.inbox',
      modules: ['leadflow_inbox'],
      read: async (input) => {
        const result = await this.inbox.listConversations(
          analyticsDomainContext(input, 'leadflow'),
          { status: 'open' },
        );
        return {
          total: result.total,
          limit: 100,
          items: (result.items as InboxConversationEntity[]).map((row) => ({
            id: row.id,
            title: row.title,
            status: row.status,
            unreadCount: row.unreadCount,
            lastMessageAt: row.lastMessageAt,
          })),
        };
      },
    });
    this.registry.register({
      key: 'leadflow.series',
      modules: ['leadflow_inbox'],
      read: async (input) => {
        // 2026-12-03: 60 days of conversations per day (7D/30D and the window
        // before) plus the average first response of each window.
        const ctx = analyticsDomainContext(input, 'leadflow');
        const [result, firstResponse] = await Promise.all([
          this.lfTimeseries.get(ctx, {
            ...rangeInstants(calendarWindow(60)),
            metrics: 'conversations',
          }),
          Promise.all(
            OVERVIEW_WINDOWS.map(async (days) => {
              const [current, previous] = await Promise.allSettled(
                [0, days].map((offset) =>
                  this.operational.getOverview(
                    ctx,
                    rangeInstants(calendarRange(days, offset)),
                  ),
                ),
              );
              const seconds = (outcome: typeof current) =>
                outcome.status === 'fulfilled'
                  ? (outcome.value.messages.summary
                      .averageFirstResponseSeconds ?? null)
                  : null;
              return {
                days,
                current: seconds(current),
                previous: seconds(previous),
              };
            }),
          ),
        ]);
        return {
          period: { from: result.period.from, to: result.period.to },
          rows: result.rows.map((row) => ({
            day: row.day,
            conversations: row.conversations ?? 0,
          })),
          firstResponse,
        };
      },
    });
    this.registry.register({
      key: 'social.organic',
      modules: ['analytics'],
      read: async (input) => {
        const scope = companyScope(input);
        const period = calendarWindow(30);
        const assets = (await this.organic.listAssets(scope)).filter(
          (asset) =>
            ORGANIC_OVERVIEW_PROVIDERS.has(asset.assetType) &&
            asset.status !== 'disconnected',
        );
        if (!assets.length)
          throw new AnalyticsSourceUnavailable('source_not_configured');
        const outcomes = await Promise.allSettled(
          assets.slice(0, 8).map((asset) =>
            this.organic.overview({
              ...scope,
              assetId: asset.id,
              since: period.since,
              until: period.until,
            }),
          ),
        );
        // 7D/30D for the card's totals, each with the window before. The
        // per-network list stays on the 30-day read above.
        const fulfilledTotals = (settled: typeof outcomes) =>
          settled.flatMap((outcome) =>
            outcome.status === 'fulfilled' ? [outcome.value.totals] : [],
          );
        const totalsFor = async (days: number, offset: number) =>
          days === 30 && offset === 0
            ? fulfilledTotals(outcomes)
            : fulfilledTotals(
                await Promise.allSettled(
                  assets.slice(0, 8).map((asset) =>
                    this.organic.overview({
                      ...scope,
                      assetId: asset.id,
                      ...calendarRange(days, offset),
                    }),
                  ),
                ),
              );
        const sums = (rows: Awaited<ReturnType<typeof totalsFor>>) => ({
          views: sumNullable(
            rows.map(
              (row) => row.periodViews ?? row.channelViews ?? row.impressions,
            ),
          ),
          followersGained: sumNullable(rows.map((row) => row.followersGained)),
        });
        const windows = await Promise.all(
          OVERVIEW_WINDOWS.map(async (days) => {
            const [current, previous] = await Promise.all([
              totalsFor(days, 0),
              totalsFor(days, days),
            ]);
            return {
              days,
              current: sums(current),
              previous: previous.length ? sums(previous) : null,
            };
          }),
        );
        const items = outcomes.flatMap((outcome, index) => {
          if (outcome.status !== 'fulfilled') return [];
          const asset = assets[index];
          const totals = outcome.value.totals;
          return [
            {
              assetId: asset.id,
              provider: asset.provider,
              assetType: asset.assetType,
              displayName: asset.displayName,
              username: asset.username,
              views:
                totals.periodViews ?? totals.channelViews ?? totals.impressions,
              followersCount: totals.followersCount,
              followersGained: totals.followersGained,
              followersLost: totals.followersLost,
            },
          ];
        });
        // `windows` holds only sums built here, so it skips the projection.
        return {
          ...(projectSocialAnalyticsData({ period, items }) as object),
          windows,
        };
      },
    });
    this.registry.register({
      key: 'leadflow.leads',
      modules: ['leadflow_crm'],
      read: async (input) => {
        const result = await this.commercial.getCommercialJourney(
          analyticsDomainContext(input, 'leadflow'),
          analyticsPeriod(input),
        );
        // 2026-12-03: created opportunities per 7D/30D window and the window
        // before, from the same daily creation cohorts (60 days, one read).
        const ctx = analyticsDomainContext(input, 'leadflow');
        const daily = await this.commercial.getCommercialDaily(
          ctx,
          rangeInstants(calendarWindow(60)),
        );
        const created = (range: { since: string; until: string }) =>
          daily
            .filter((row) => row.day >= range.since && row.day <= range.until)
            .reduce((total, row) => total + row.opportunities_created, 0);
        return {
          period: result.period,
          newOpportunities: result.summary.opportunities,
          windows: OVERVIEW_WINDOWS.map((days) => ({
            days,
            current: created(calendarRange(days)),
            previous: created(calendarRange(days, days)),
          })),
        };
      },
    });
    this.registry.register({
      key: 'leadflow.appointments',
      modules: ['leadflow_appointments'],
      read: async (input) => ({
        items: (
          await this.agenda.listOverviewAppointments(
            analyticsDomainContext(input, 'leadflow'),
            (input.context?.accountRole ?? input.context?.role) ===
              'client_owner' ||
              input.context?.role === 'client_admin' ||
              input.context?.memberAccess?.leadflow_appointments?.level ===
                'manager',
          )
        )
          .filter(
            (row) =>
              row.startAt &&
              row.startAt.getTime() >= Date.now() &&
              !['cancelled', 'missed', 'completed'].includes(row.status),
          )
          .slice(0, 10)
          .map((row) => ({
            id: row.id,
            title: row.title,
            type: row.type,
            status: row.status,
            startAt: row.startAt,
            endAt: row.endAt,
          })),
      }),
    });
    this.registry.register({
      key: 'leadflow.kpis',
      modules: ['leadflow_inbox', 'leadflow_crm'],
      read: async (input) => {
        const result = await this.lfOverview.getOverview(
          analyticsDomainContext(input, 'leadflow'),
          analyticsPeriod(input),
        );
        return {
          window: result.window,
          kpis: result.kpis.map((k) => ({
            key: k.key,
            label: k.label,
            value: k.value,
            unit: k.unit,
            formula: k.formula,
            source: k.source,
            window: k.window,
            limitation: k.limitation,
          })),
        };
      },
    });
  }
}

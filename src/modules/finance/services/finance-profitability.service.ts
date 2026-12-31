import { resolveClientInvoiceOwnership } from './client-invoice-ownership.resolver';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  AgencyClient,
  AgencyClientCompanyContext,
} from '../../clients/entities';
import {
  AgencyProject,
  AgencyProjectSettings,
  AgencyTask,
  AgencyTaskChecklistItem,
  AgencyTaskTimeEntry,
} from '../../projects/entities';
import { TeamMember } from '../../team/entities';
import {
  AiCostLedgerService,
  EMPTY_AI_COST_SUMMARY,
  type AiCostCurrencyTotal,
  type AiCostFilter,
  type AiCostSummary,
} from '../../ai-costs/ai-cost-ledger.service';
import type { AiCostCurrencyAmount } from '../../ai-costs/ai-cost-money';
import type { FinanceAiCostQueryDto } from '../dto/finance-ai-cost.dto';
import {
  FinanceBill,
  FinanceBillLine,
  FinanceCostCenter,
  FinanceInvoice,
  FinanceProfitabilityRule,
  FinanceRecurringProfile,
  FinanceSetting,
} from '../entities';
import { FinanceRequestContext } from './finance-context';

// Average paid hours per month used to derive an hourly rate from a member's
// monthly cost when neither an explicit hourly cost nor a contracted-hours value
// is configured (≈ 40h/week × 52 weeks / 12 months).
const DEFAULT_MONTHLY_HOURS = 173.33;
const DELINQUENCY_RISK_DAYS = 30;

type ClientDelinquency = {
  overdueInvoiceCount: number;
  overdueBalance: number;
  oldestOverdueDays: number;
};

type LaborAggregate = {
  minutes: number;
  cost: number;
  minutesWithoutCost: number;
  membersMissingCost: Set<string>;
};

type ProfitabilityHealth =
  | 'healthy'
  | 'attention'
  | 'risk'
  | 'loss'
  | 'no_revenue';

/**
 * CS6-B — AI operational cost of a profitability row, from the
 * provider-neutral ledger. Kept per currency: the platform has no FX, so only
 * the part already in the Finance base currency enters `grossProfit`
 * (`includedInGrossProfit`); any other currency is reported, never converted
 * (`excludedFromGrossProfit`). Unknown costs are counted, never taken as 0.
 */
type ProfitabilityAiCost = {
  totals: AiCostCurrencyTotal[];
  unknownOperations: number;
  operations: number;
  generations: number;
  includedInGrossProfit: number;
  excludedFromGrossProfit: AiCostCurrencyAmount[];
};

type ProfitabilityItem = {
  id: string;
  name: string;
  clientId: string | null;
  revenue: number;
  recurringRevenue: number;
  invoicedRevenue: number;
  directCosts: number;
  laborMinutes: number;
  laborHours: number;
  laborCost: number;
  aiCost: ProfitabilityAiCost;
  grossProfit: number;
  margin: number;
  health: ProfitabilityHealth;
  delinquency: ClientDelinquency | null;
  tasks: number;
  // Configuration completeness signals for labor cost: how much tracked time
  // had no hourly cost available, and which responsibles are missing a cost.
  hoursWithoutCost: number;
  membersMissingCost: string[];
};

function toNumber(value: string | number | null | undefined): number {
  if (value === null || value === undefined || value === '') return 0;

  const parsed = Number(value);

  if (Number.isNaN(parsed)) return 0;

  return parsed;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundRate(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function getMetadataString(
  metadata: Record<string, unknown> | null | undefined,
  keys: string[],
): string | null {
  if (!metadata) return null;

  for (const key of keys) {
    const value = metadata[key];

    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }

  return null;
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100;
}

// Splits an AI cost summary into the base-currency part (a Finance cost
// component, in the margin) and the rest (no FX: reported, not converted).
function toProfitabilityAiCost(
  summary: AiCostSummary | undefined,
  baseCurrency: string,
): ProfitabilityAiCost {
  const source = summary ?? EMPTY_AI_COST_SUMMARY;
  const included = source.totals
    .filter((total) => total.currency === baseCurrency)
    .reduce((sum, total) => sum + toNumber(total.amount), 0);
  return {
    totals: source.totals.map((total) => ({ ...total })),
    unknownOperations: source.unknownOperations,
    operations: source.operations,
    generations: source.generations,
    includedInGrossProfit: roundMoney(included),
    excludedFromGrossProfit: source.totals
      .filter((total) => total.currency !== baseCurrency)
      .map(({ currency, amount }) => ({ currency, amount })),
  };
}

const AI_COST_NOTE =
  'AI cost: paid AI provider operations from the provider-neutral ledger (ai_operational_costs), dated by the operation, in the provider currency. Only sources with an allocation policy are listed (Creative Studio, Orion, contract assistance and form e-mail extraction); other AI consumption is measured but not treated as agency cost. Only AI cost already in the base currency is subtracted from grossProfit; other currencies are listed in aiCost.excludedFromGrossProfit and are NOT converted (no FX source). Unknown costs are counted in aiCost.unknownOperations, never as zero. Agency-own AI cost (no client) is in summary.aiCost.internal and is not allocated to clients.';

// ── Month helpers (YYYY-MM) ──────────────────────────────────────────────────
// The monthly profitability series buckets every figure into a YYYY-MM key and
// fills gaps with zero so the chart stays continuous.

const MONTH_RE = /^(\d{4})-(\d{2})/;

// Accepts 'YYYY-MM' or any 'YYYY-MM-...' date string and returns the YYYY-MM
// part, or null when the value is not a recognisable month.
function normalizeMonth(value: string | null | undefined): string | null {
  if (!value) return null;

  const match = MONTH_RE.exec(String(value));
  if (!match) return null;

  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;

  return `${match[1]}-${match[2]}`;
}

function monthIndex(month: string): number {
  const [year, mon] = month.split('-').map(Number);
  return year * 12 + (mon - 1);
}

function monthFromIndex(index: number): string {
  const year = Math.floor(index / 12);
  const mon = (index % 12) + 1;
  return `${year}-${String(mon).padStart(2, '0')}`;
}

function listMonths(start: string, end: string): string[] {
  const months: string[] = [];
  for (let i = monthIndex(start); i <= monthIndex(end); i++) {
    months.push(monthFromIndex(i));
  }
  return months;
}

// YYYY-MM bucket for a date (Date or string). Dates are read in UTC to match the
// rest of the profitability window logic.
function monthOfDate(value: string | Date | null | undefined): string | null {
  if (!value) return null;

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return value.toISOString().slice(0, 7);
  }

  return normalizeMonth(value);
}

@Injectable()
export class FinanceProfitabilityService {
  constructor(
    @InjectRepository(FinanceSetting, 'agency')
    private readonly settingsRepo: Repository<FinanceSetting>,

    @InjectRepository(FinanceProfitabilityRule, 'agency')
    private readonly rulesRepo: Repository<FinanceProfitabilityRule>,

    @InjectRepository(FinanceInvoice, 'agency')
    private readonly invoicesRepo: Repository<FinanceInvoice>,

    @InjectRepository(FinanceBill, 'agency')
    private readonly billsRepo: Repository<FinanceBill>,

    @InjectRepository(FinanceBillLine, 'agency')
    private readonly billLinesRepo: Repository<FinanceBillLine>,

    @InjectRepository(FinanceCostCenter, 'agency')
    private readonly costCentersRepo: Repository<FinanceCostCenter>,

    @InjectRepository(TeamMember, 'agency')
    private readonly teamMembersRepo: Repository<TeamMember>,

    @InjectRepository(FinanceRecurringProfile, 'agency')
    private readonly recurringProfilesRepo: Repository<FinanceRecurringProfile>,

    @InjectRepository(AgencyProject, 'agency')
    private readonly projectsRepo: Repository<AgencyProject>,

    @InjectRepository(AgencyTask, 'agency')
    private readonly tasksRepo: Repository<AgencyTask>,

    @InjectRepository(AgencyTaskChecklistItem, 'agency')
    private readonly checklistItemsRepo: Repository<AgencyTaskChecklistItem>,

    @InjectRepository(AgencyTaskTimeEntry, 'agency')
    private readonly timeEntriesRepo: Repository<AgencyTaskTimeEntry>,

    @InjectRepository(AgencyProjectSettings, 'agency')
    private readonly projectSettingsRepo: Repository<AgencyProjectSettings>,

    private readonly aiCosts: AiCostLedgerService,

    @InjectRepository(AgencyClient, 'agency')
    private readonly clientsRepo: Repository<AgencyClient>,

    @InjectRepository(AgencyClientCompanyContext, 'agency')
    private readonly companyContextsRepo: Repository<AgencyClientCompanyContext>,
  ) {}

  async getOverview(ctx: FinanceRequestContext) {
    const now = new Date();
    const periodStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
    );
    const periodEnd = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0),
    );

    const periodStartDate = periodStart.toISOString().slice(0, 10);
    const periodEndDate = periodEnd.toISOString().slice(0, 10);

    const [
      settings,
      rules,
      projects,
      tasks,
      checklistItems,
      timeEntries,
      invoices,
      bills,
      billLines,
      costCenters,
      teamMembers,
      recurringProfiles,
    ] = await Promise.all([
      this.getSettings(ctx),
      this.getRules(ctx),
      this.projectsRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.tasksRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.checklistItemsRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.timeEntriesRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.invoicesRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.billsRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.billLinesRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.costCentersRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.teamMembersRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.recurringProfilesRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
    ]);

    // AI cost of the period, by the operation's own date (never approval or
    // publication date). `to` is exclusive: the day after the period end.
    const aiPeriod: AiCostFilter = {
      allocatedOnly: true,
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      from: periodStart,
      to: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
    };
    const [aiByClient, aiByProject, aiTotal] = await Promise.all([
      this.aiCosts.summarize(aiPeriod, 'client'),
      this.aiCosts.summarize(aiPeriod, 'project'),
      this.aiCosts.summarize(aiPeriod, 'none'),
    ]);
    const baseCurrency = settings.baseCurrency;

    const defaultHourlyCost = toNumber(rules.defaultHourlyCost);
    const tasksById = new Map(tasks.map((task) => [task.id, task]));
    const tasksByProjectId = this.groupTasksByProject(tasks);
    // A task inherits its client from its project when it has no client of its
    // own — tasks created inside a client's project only carry projectId.
    const projectClientById = new Map<string, string | null>(
      projects.map((project) => [project.id, project.clientId ?? null]),
    );

    // Labor cost = tracked time × the responsible member's hourly cost (with a
    // monthlyCost/contracted-hours and a workspace-default fallback). Computed
    // once and bucketed per project and per client.
    const labor = this.calculateLabor(
      tasks,
      checklistItems,
      timeEntries,
      teamMembers,
      projectClientById,
      defaultHourlyCost,
    );

    const customerClientIds = await this.resolveCustomerClientIds(ctx);
    const clientInvoices = invoices.map((invoice) => ({
      ...invoice,
      customerId:
        customerClientIds.get(invoice.customerId ?? '') ?? invoice.customerId,
    }));
    const clientRecurringProfiles = recurringProfiles.map((profile) => ({
      ...profile,
      customerId:
        customerClientIds.get(profile.customerId ?? '') ?? profile.customerId,
    }));
    const validInvoices = clientInvoices.filter(
      (invoice) =>
        !['cancelled', 'void', 'draft'].includes(String(invoice.status)),
    );
    const delinquencyByClientId = this.calculateClientDelinquency(
      validInvoices,
      now,
    );

    const periodInvoices = validInvoices.filter((invoice) => {
      const date = invoice.issueDate ?? invoice.createdAt.toISOString().slice(0, 10);
      return date >= periodStartDate && date <= periodEndDate;
    });

    const validBills = bills.filter(
      (bill) => String(bill.status) !== 'cancelled',
    );

    const periodBills = validBills.filter((bill) => {
      const date = bill.issueDate ?? bill.createdAt.toISOString().slice(0, 10);
      return date >= periodStartDate && date <= periodEndDate;
    });

    // Direct cost (per client) = confirmed payable lines whose effective cost
    // center is the client's own cost center. Draft bills are not recognised yet
    // so they never count as a realised direct cost.
    const periodCostBills = periodBills.filter(
      (bill) => String(bill.status) !== 'draft',
    );
    const directCostByClientId = this.calculateDirectCostByClient(
      periodCostBills,
      billLines,
      costCenters,
    );

    const activeRecurringProfiles = clientRecurringProfiles.filter(
      (profile) => String(profile.status) === 'active',
    );
    const agencyClientIds = new Set(customerClientIds.values());
    const clientRevenueRecurringProfiles =
      this.deduplicateAgencyClientRecurringProfiles(
        activeRecurringProfiles,
        agencyClientIds,
      );

    const projectsProfitability = projects.map((project) => {
      const projectTasks = tasksByProjectId.get(project.id) ?? [];
      const projectLabor = labor.byProject.get(project.id);

      const invoicedRevenue = this.sumProjectInvoiceRevenue(
        project.id,
        periodInvoices,
      );

      const recurringRevenue = this.sumProjectRecurringRevenue(
        project.id,
        activeRecurringProfiles,
      );

      const directCosts = this.sumProjectDirectCosts(project.id, periodCostBills);

      return this.buildItem({
        id: project.id,
        name: project.name,
        clientId: project.clientId ?? null,
        revenue: invoicedRevenue + recurringRevenue,
        invoicedRevenue,
        recurringRevenue,
        directCosts,
        laborMinutes: projectLabor?.minutes ?? 0,
        laborCost: projectLabor?.cost ?? 0,
        labor: projectLabor,
        aiCost: toProfitabilityAiCost(
          aiByProject.get(project.id),
          baseCurrency,
        ),
        tasks: projectTasks.length,
        rules,
      });
    });

    const clientIds = Array.from(
      new Set(
        [
          ...projects.map((project) => project.clientId),
          ...tasks.map((task) => task.clientId),
          ...periodInvoices.map((invoice) => invoice.customerId),
          ...activeRecurringProfiles.map((profile) => profile.customerId),
          ...delinquencyByClientId.keys(),
          // A client may have no project, task, invoice or recurring profile
          // yet. Its linked payable cost center must still make it visible in
          // profitability, otherwise the direct cost is calculated and then
          // silently discarded before the client rows are built.
          ...directCostByClientId.keys(),
          // Same for a client whose only movement in the period is AI cost.
          ...aiByClient.keys(),
        ].filter(Boolean) as string[],
      ),
    );

    const clientsProfitability = clientIds.map((clientId) => {
      const clientProjects = projects.filter(
        (project) => project.clientId === clientId,
      );

      const clientTasks = tasks.filter(
        (task) =>
          this.resolveTaskClientId(task, projectClientById) === clientId,
      );

      const clientLabor = labor.byClient.get(clientId);

      const invoicedRevenue = this.sumClientInvoiceRevenue(
        clientId,
        periodInvoices,
      );

      const recurringRevenue = this.sumClientRecurringRevenue(
        clientId,
        clientRevenueRecurringProfiles,
      );
      // A recurrence is a forecast, not a second revenue when its invoice
      // already recognizes the same service. Keep unrelated invoices additive.
      const uninvoicedRecurringRevenue = clientRevenueRecurringProfiles
        .filter((profile) => profile.customerId === clientId)
        .reduce((sum, profile) => {
          const relatedProfiles = agencyClientIds.has(clientId)
            ? activeRecurringProfiles.filter(
                (item) => item.customerId === clientId,
              )
            : [profile];
          const invoiced = periodInvoices
            .filter(
              (invoice) =>
                invoice.customerId === clientId &&
                relatedProfiles.some(
                  (item) =>
                    (invoice.sourceModule === 'finance_recurring_profile' &&
                      invoice.sourceId === item.id) ||
                    invoice.metadata?.recurringProfileId === item.id ||
                    invoice.metadata?.generatedFromRecurringProfileId ===
                      item.id ||
                    (item.sourceModule === 'finance_invoice' &&
                      item.sourceId === invoice.id),
                ),
            )
            .reduce(
              (total, invoice) => total + toNumber(invoice.totalAmount),
              0,
            );
          return (
            sum + Math.max(0, this.normalizeRecurringAmount(profile) - invoiced)
          );
        }, 0);

      const directCosts = directCostByClientId.get(clientId) ?? 0;

      return this.buildItem({
        id: clientId,
        name: `Cliente ${clientId.slice(0, 8)}`,
        clientId,
        revenue: invoicedRevenue + uninvoicedRecurringRevenue,
        invoicedRevenue,
        recurringRevenue,
        directCosts,
        laborMinutes: clientLabor?.minutes ?? 0,
        laborCost: clientLabor?.cost ?? 0,
        labor: clientLabor,
        aiCost: toProfitabilityAiCost(aiByClient.get(clientId), baseCurrency),
        tasks: clientTasks.length,
        rules,
        delinquency: delinquencyByClientId.get(clientId) ?? null,
        metadata: {
          projects: clientProjects.length,
        },
      });
    });

    // The portfolio summary is client-based. Using project rows here omitted
    // payable lines linked directly to a client's cost center (the canonical
    // direct-cost path) whenever they had no project metadata.
    const totals = this.calculateTotals(clientsProfitability);

    return {
      status: 'ok',
      module: 'agency-finance',
      area: 'profitability',
      currency: settings.baseCurrency,
      period: {
        type: 'monthly',
        start: periodStartDate,
        end: periodEndDate,
      },
      rules: {
        defaultHourlyCost,
        healthyMarginThreshold: toNumber(rules.healthyMarginThreshold),
        attentionMarginThreshold: toNumber(rules.attentionMarginThreshold),
        riskMarginThreshold: toNumber(rules.riskMarginThreshold),
        overheadAllocationMethod: rules.overheadAllocationMethod,
        includeFixedCostsInClientMargin: rules.includeFixedCostsInClientMargin,
        includeTeamTimeCosts: rules.includeTeamTimeCosts,
      },
      summary: {
        projects: projects.length,
        clients: clientIds.length,
        tasks: tasks.length,
        timeEntries: timeEntries.length,
        laborMinutes: totals.laborMinutes,
        laborHours: roundMoney(totals.laborHours),
        revenue: roundMoney(totals.revenue),
        invoicedRevenue: roundMoney(totals.invoicedRevenue),
        recurringRevenue: roundMoney(totals.recurringRevenue),
        directCosts: roundMoney(totals.directCosts),
        laborCost: roundMoney(totals.laborCost),
        // Every AI cost of the period (clients + the agency's own operation).
        // `includedInGrossProfit` is what this summary's grossProfit actually
        // subtracted: the clients' base-currency part. The agency's own AI
        // cost is in `internal` and is not allocated to clients.
        aiCost: {
          ...toProfitabilityAiCost(aiTotal.get(null), baseCurrency),
          includedInGrossProfit: roundMoney(totals.aiCost),
          internal: toProfitabilityAiCost(aiByClient.get(null), baseCurrency),
        },
        grossProfit: roundMoney(totals.grossProfit),
        margin: roundRate(totals.margin),
        health: this.resolveHealth(totals.margin, totals.revenue, totals.grossProfit, rules),
      },
      projects: projectsProfitability,
      clients: clientsProfitability,
      notes: [
        'Revenue source: confirmed/issued invoices (draft and cancelled excluded) linked by customerId, plus the uninvoiced portion of active recurring profiles. Recurring revenue is the full monthly forecast, not an additional issued revenue.',
        'Direct cost source: confirmed payable (bill) lines whose effective cost center is the client cost center (draft/cancelled bills excluded). Falls back to bill/line metadata clientId when no cost center matches.',
        'Labor cost: subtask time entries × subtask responsible hourly cost (falling back to task responsible). Task trackedMinutes is used only when a task has no subtask time; missing responsible/cost is reported in membersMissingCost/hoursWithoutCost.',
        'This is a DIRECT margin: shared/overhead costs (tools, infrastructure, internal cost centers) are NOT allocated to clients in this view.',
        AI_COST_NOTE,
      ],
      debug: {
        invoicesInPeriod: periodInvoices.length,
        billsInPeriod: periodBills.length,
        recurringProfilesActive: activeRecurringProfiles.length,
        tasksKnownById: tasksById.size,
      },
    };
  }


  async getProjectDetail(ctx: FinanceRequestContext, projectId: string) {
    const overview = await this.getOverview(ctx);
    const project = overview.projects.find((item) => item.id === projectId);

    if (!project) {
      return {
        status: 'not_found',
        module: 'agency-finance',
        area: 'profitability',
        type: 'project',
        id: projectId,
        message: 'Project profitability not found for this workspace.',
      };
    }

    return {
      status: 'ok',
      module: 'agency-finance',
      area: 'profitability',
      type: 'project',
      currency: overview.currency,
      period: overview.period,
      rules: overview.rules,
      project,
      notes: overview.notes,
    };
  }

  async getClientDetail(ctx: FinanceRequestContext, clientId: string) {
    const overview = await this.getOverview(ctx);
    const client = overview.clients.find((item) => item.id === clientId);

    if (!client) {
      return {
        status: 'not_found',
        module: 'agency-finance',
        area: 'profitability',
        type: 'client',
        id: clientId,
        message: 'Client profitability not found for this workspace.',
      };
    }

    const projects = overview.projects.filter(
      (project) => project.clientId === clientId,
    );

    const hoursByTaskType = await this.getClientHoursByTaskType(ctx, clientId);

    return {
      status: 'ok',
      module: 'agency-finance',
      area: 'profitability',
      type: 'client',
      currency: overview.currency,
      period: overview.period,
      rules: overview.rules,
      client,
      projects,
      hoursByTaskType,
      notes: overview.notes,
    };
  }

  // ── Monthly profitability series (análise mensal) ───────────────────────────
  //
  // Same canonical sources as the headline KPIs, aggregated per YYYY-MM month
  // instead of the single current-month window:
  //   • revenue     — confirmed/issued invoices by customerId (draft/cancelled/
  //                   void excluded), bucketed by issueDate (createdAt fallback);
  //   • directCost  — payable bill lines whose effective cost center is the
  //                   client cost center (draft/cancelled bills excluded),
  //                   bucketed by competence (metadata, then bill periodStart);
  //   • laborCost   — subtask time entries by startedAt × responsible member
  //                   hourly cost, with task trackedMinutes fallback only when
  //                   a task has no subtask time.
  //
  // Months with no movement are emitted with zero so the chart stays continuous.
  // Recurring profiles and contracted fees are NOT projected into the historical
  // series (they are "current snapshot" concepts) — see notes.
  getClientMonthlyProfitability(
    ctx: FinanceRequestContext,
    clientId: string,
    options: { startMonth?: string; endMonth?: string; months?: number } = {},
  ) {
    return this.getMonthlyProfitability(ctx, clientId, options);
  }

  getPortfolioMonthlyProfitability(
    ctx: FinanceRequestContext,
    clientIds: string[],
    options: { startMonth?: string; endMonth?: string; months?: number } = {},
  ) {
    return this.getMonthlyProfitability(ctx, clientIds, options);
  }

  private async getMonthlyProfitability(
    ctx: FinanceRequestContext,
    clientId: string | string[],
    options: { startMonth?: string; endMonth?: string; months?: number } = {},
  ) {
    const clientIds = new Set(Array.isArray(clientId) ? clientId : [clientId]);
    const customerClientIds = await this.resolveCustomerClientIds(ctx);
    const [settings, rules] = await Promise.all([
      this.getSettings(ctx),
      this.getRules(ctx),
    ]);
    const defaultHourlyCost = toNumber(rules.defaultHourlyCost);

    const range = this.resolveMonthRange(options);
    const monthsInRange = new Set(range.months);

    const [invoices, bills, billLines, costCenters, members, clientProjects] =
      await Promise.all([
        this.invoicesRepo.find({
          where: { tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
        }),
        this.billsRepo.find({
          where: { tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
        }),
        this.billLinesRepo.find({
          where: { tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
        }),
        this.costCentersRepo.find({
          where: { tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
        }),
        this.teamMembersRepo.find({
          where: { tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
        }),
        this.projectsRepo.find({
          where: {
            tenantId: ctx.tenantId,
            workspaceId: ctx.workspaceId,
            clientId: In([...clientIds]),
          },
        }),
      ]);

    const projectIds = clientProjects.map((project) => project.id);
    const projectClientById = new Map<string, string | null>(
      clientProjects.map((project) => [project.id, project.clientId ?? null]),
    );

    // Tasks owned by the client directly OR belonging to one of its projects.
    const tasks = await this.tasksRepo.find({
      where: [
        {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
          clientId: In([...clientIds]),
        },
        ...(projectIds.length
          ? [
              {
                tenantId: ctx.tenantId,
                workspaceId: ctx.workspaceId,
                projectId: In(projectIds),
              },
            ]
          : []),
      ],
    });
    const relevantTasks = tasks.filter((task) =>
      clientIds.has(this.resolveTaskClientId(task, projectClientById) ?? ''),
    );
    const taskIds = relevantTasks.map((task) => task.id);

    const timeEntries = taskIds.length
      ? await this.timeEntriesRepo.find({
          where: {
            tenantId: ctx.tenantId,
            workspaceId: ctx.workspaceId,
            taskId: In(taskIds),
          },
        })
      : [];
    const checklistItems = taskIds.length
      ? await this.checklistItemsRepo.find({
          where: {
            tenantId: ctx.tenantId,
            workspaceId: ctx.workspaceId,
            taskId: In(taskIds),
          },
        })
      : [];

    const revenueByMonth = this.aggregateClientRevenueByMonth(
      invoices.map((invoice) => ({
        ...invoice,
        customerId:
          customerClientIds.get(invoice.customerId ?? '') ?? invoice.customerId,
      })),
      clientIds,
      monthsInRange,
    );
    const directCostByMonth = this.aggregateClientDirectCostByMonth(
      bills,
      billLines,
      costCenters,
      clientIds,
      monthsInRange,
    );
    const laborByMonth = this.aggregateClientLaborByMonth(
      relevantTasks,
      checklistItems,
      timeEntries,
      members,
      defaultHourlyCost,
      monthsInRange,
    );
    // AI cost by the UTC month of each paid operation.
    const aiRange: AiCostFilter = {
      allocatedOnly: true,
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      ...(Array.isArray(clientId)
        ? { agencyClientIds: clientId }
        : { agencyClientId: clientId }),
      from: new Date(`${range.start}-01T00:00:00.000Z`),
      to: new Date(
        `${monthFromIndex(monthIndex(range.end) + 1)}-01T00:00:00.000Z`,
      ),
    };
    const [aiByMonth, aiInRange] = await Promise.all([
      this.aiCosts.summarize(aiRange, 'month'),
      this.aiCosts.summarize(aiRange, 'none'),
    ]);
    const baseCurrency = settings.baseCurrency;

    let totalHoursWithoutCost = 0;
    const allMembersMissing = new Set<string>();

    const series = range.months.map((month) => {
      const revenue = roundMoney(revenueByMonth.get(month) ?? 0);
      const directCost = roundMoney(directCostByMonth.get(month) ?? 0);
      const labor = laborByMonth.get(month);
      const laborCost = roundMoney(labor?.cost ?? 0);
      const aiCost = toProfitabilityAiCost(aiByMonth.get(month), baseCurrency);
      const directProfit = roundMoney(
        revenue - directCost - laborCost - aiCost.includedInGrossProfit,
      );
      // Margin is 0 (not 100%) when there is no revenue, even if costs exist —
      // the negative result is still visible in directProfit.
      const directMargin =
        revenue > 0 ? roundPercent((directProfit / revenue) * 100) : 0;
      const minutes = labor?.minutes ?? 0;
      const hoursWithoutCost = roundMoney((labor?.minutesWithoutCost ?? 0) / 60);
      const membersMissingCost = labor
        ? Array.from(labor.membersMissingCost)
        : [];

      totalHoursWithoutCost += labor?.minutesWithoutCost ?? 0;
      membersMissingCost.forEach((name) => allMembersMissing.add(name));

      return {
        month,
        revenue,
        directCost,
        laborCost,
        aiCost,
        directProfit,
        directMargin,
        hoursLogged: roundMoney(minutes / 60),
        entriesWithoutCostCount: labor?.entriesWithoutCost ?? 0,
        hoursWithoutCost,
        membersMissingCost,
      };
    });

    const sum = (pick: (point: (typeof series)[number]) => number) =>
      roundMoney(series.reduce((total, point) => total + pick(point), 0));

    return {
      status: 'ok' as const,
      module: 'agency-finance',
      area: 'profitability',
      type: Array.isArray(clientId) ? 'portfolio_monthly' : 'client_monthly',
      id: Array.isArray(clientId) ? null : clientId,
      currency: settings.baseCurrency,
      period: {
        type: 'monthly_series',
        start: range.start,
        end: range.end,
        months: range.months.length,
      },
      series,
      summary: {
        revenue: sum((point) => point.revenue),
        directCost: sum((point) => point.directCost),
        laborCost: sum((point) => point.laborCost),
        aiCost: toProfitabilityAiCost(aiInRange.get(null), baseCurrency),
        directProfit: sum((point) => point.directProfit),
        hoursLogged: sum((point) => point.hoursLogged),
        hoursWithoutCost: roundMoney(totalHoursWithoutCost / 60),
        membersMissingCost: Array.from(allMembersMissing),
      },
      notes: [
        'Monthly revenue: confirmed/issued invoices by customerId (draft/cancelled/void excluded), bucketed by issueDate (createdAt fallback). Recurring profiles and contracted monthly fees are NOT projected into the historical series.',
        'Monthly direct cost: payable (bill) lines whose effective cost center is the client cost center (draft/cancelled bills excluded), bucketed by competence (metadata competencePeriod/accrualDate, then bill periodStart/issueDate/createdAt).',
        'Monthly labor cost: subtask time entries by startedAt × subtask/task responsible hourly cost; task trackedMinutes fallback is used only when a task has no subtask time. Missing responsible/cost is reported in hoursWithoutCost/membersMissingCost.',
        'This is a DIRECT margin: shared/overhead costs are NOT allocated to the client in this view.',
        AI_COST_NOTE,
      ],
    };
  }

  // ── AI cost drill-down (CS6-B) ──────────────────────────────────────────────
  //
  // Every AI cost figure above decomposes into these rows: the paid operations
  // themselves, provider-neutral, newest first. The summary covers the whole
  // filter (not just the page) and stays per currency.
  async getAiCostDrilldown(
    ctx: FinanceRequestContext,
    query: FinanceAiCostQueryDto,
  ) {
    const now = new Date();
    const start = query.startDate
      ? new Date(`${query.startDate.slice(0, 10)}T00:00:00.000Z`)
      : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const endExclusive = query.endDate
      ? new Date(
          Date.parse(`${query.endDate.slice(0, 10)}T00:00:00.000Z`) +
            24 * 60 * 60 * 1000,
        )
      : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const filter: AiCostFilter = {
      allocatedOnly: true,
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      from: start,
      to: endExclusive,
      ...(query.internal ? { agencyClientId: null } : {}),
      ...(query.clientId && !query.internal
        ? { agencyClientId: query.clientId }
        : {}),
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(query.taskId ? { taskId: query.taskId } : {}),
      ...(query.contentItemId ? { contentItemId: query.contentItemId } : {}),
    };
    const [settings, summary, page] = await Promise.all([
      this.getSettings(ctx),
      this.aiCosts.summarize(filter, 'none'),
      this.aiCosts.page(filter, { cursor: query.cursor, limit: query.limit }),
    ]);
    return {
      status: 'ok' as const,
      module: 'agency-finance',
      area: 'profitability',
      type: 'ai_costs',
      baseCurrency: settings.baseCurrency,
      period: {
        start: start.toISOString().slice(0, 10),
        end: new Date(endExclusive.getTime() - 1).toISOString().slice(0, 10),
      },
      summary: toProfitabilityAiCost(summary.get(null), settings.baseCurrency),
      items: page.items,
      nextCursor: page.nextCursor,
      notes: [AI_COST_NOTE],
    };
  }

  // Resolves the requested window into an inclusive ascending list of YYYY-MM
  // months. Defaults to the trailing 12 months ending in the current month; a
  // 36-month span cap protects against unbounded ranges.
  private resolveMonthRange(options: {
    startMonth?: string;
    endMonth?: string;
    months?: number;
  }): { months: string[]; start: string; end: string } {
    const MAX_MONTHS = 36;
    const currentMonth = new Date().toISOString().slice(0, 7);

    const end = normalizeMonth(options.endMonth) ?? currentMonth;
    const startInput = normalizeMonth(options.startMonth);

    let start: string;
    if (startInput) {
      start = startInput;
    } else {
      const requested = Math.trunc(Number(options.months));
      const count = Math.min(
        Math.max(Number.isFinite(requested) && requested > 0 ? requested : 12, 1),
        MAX_MONTHS,
      );
      start = monthFromIndex(monthIndex(end) - (count - 1));
    }

    let from = monthIndex(start);
    let to = monthIndex(end);
    if (from > to) [from, to] = [to, from];
    if (to - from + 1 > MAX_MONTHS) from = to - (MAX_MONTHS - 1);

    const startMonth = monthFromIndex(from);
    const endMonth = monthFromIndex(to);

    return {
      months: listMonths(startMonth, endMonth),
      start: startMonth,
      end: endMonth,
    };
  }

  private aggregateClientRevenueByMonth(
    invoices: FinanceInvoice[],
    clientIds: Set<string>,
    monthsInRange: Set<string>,
  ): Map<string, number> {
    const byMonth = new Map<string, number>();

    for (const invoice of invoices) {
      if (!clientIds.has(invoice.customerId ?? '')) continue;
      if (['cancelled', 'void', 'draft'].includes(String(invoice.status))) {
        continue;
      }

      const month =
        monthOfDate(invoice.issueDate) ?? monthOfDate(invoice.createdAt);
      if (!month || !monthsInRange.has(month)) continue;

      byMonth.set(month, (byMonth.get(month) ?? 0) + toNumber(invoice.totalAmount));
    }

    return byMonth;
  }

  private aggregateClientDirectCostByMonth(
    bills: FinanceBill[],
    billLines: FinanceBillLine[],
    costCenters: FinanceCostCenter[],
    clientIds: Set<string>,
    monthsInRange: Set<string>,
  ): Map<string, number> {
    const clientIdByCostCenterId = new Map<string, string>();
    for (const cc of costCenters) {
      if (cc.relatedEntityType === 'client' && cc.relatedEntityId) {
        clientIdByCostCenterId.set(cc.id, cc.relatedEntityId);
      }
    }

    const linesByBillId = new Map<string, FinanceBillLine[]>();
    for (const line of billLines) {
      const current = linesByBillId.get(line.billId) ?? [];
      current.push(line);
      linesByBillId.set(line.billId, current);
    }

    const byMonth = new Map<string, number>();

    for (const bill of bills) {
      const status = String(bill.status);
      if (status === 'cancelled' || status === 'draft') continue;

      const month = this.resolveBillCompetenceMonth(bill);
      if (!month || !monthsInRange.has(month)) continue;

      const lines = linesByBillId.get(bill.id) ?? [];
      for (const line of lines) {
        const amount = toNumber(line.totalAmount);
        if (amount === 0) continue;

        const effectiveCostCenter =
          line.costCenterId ?? bill.costCenterId ?? null;
        let lineClientId = effectiveCostCenter
          ? clientIdByCostCenterId.get(effectiveCostCenter) ?? null
          : null;

        if (!lineClientId) {
          lineClientId =
            getMetadataString(line.metadata, [
              'clientId',
              'client_id',
              'customerId',
              'customer_id',
            ]) ??
            getMetadataString(bill.metadata, [
              'clientId',
              'client_id',
              'customerId',
              'customer_id',
            ]);
        }

        if (!clientIds.has(lineClientId ?? '')) continue;
        byMonth.set(month, (byMonth.get(month) ?? 0) + amount);
      }
    }

    return byMonth;
  }

  // Competence month for a bill: metadata competence first, then the bill's own
  // accrual/issue/creation dates as fallback.
  private resolveBillCompetenceMonth(bill: FinanceBill): string | null {
    const metadataMonth =
      normalizeMonth(
        getMetadataString(bill.metadata, [
          'competencePeriod',
          'competence',
          'competenceMonth',
        ]),
      ) ??
      monthOfDate(
        getMetadataString(bill.metadata, ['accrualDate', 'competenceDate']),
      );
    if (metadataMonth) return metadataMonth;

    return (
      monthOfDate(bill.periodStart) ??
      monthOfDate(bill.issueDate) ??
      monthOfDate(bill.createdAt)
    );
  }

  private aggregateClientLaborByMonth(
    tasks: AgencyTask[],
    checklistItems: AgencyTaskChecklistItem[],
    timeEntries: AgencyTaskTimeEntry[],
    members: TeamMember[],
    defaultHourlyCost: number,
    monthsInRange: Set<string>,
  ): Map<
    string,
    {
      minutes: number;
      cost: number;
      minutesWithoutCost: number;
      entriesWithoutCost: number;
      membersMissingCost: Set<string>;
    }
  > {
    type MonthLabor = {
      minutes: number;
      cost: number;
      minutesWithoutCost: number;
      entriesWithoutCost: number;
      membersMissingCost: Set<string>;
    };

    const memberById = new Map<string, TeamMember>();
    for (const member of members) {
      memberById.set(member.id, member);
    }

    const taskById = new Map(tasks.map((task) => [task.id, task]));
    const checklistItemById = new Map(
      checklistItems.map((item) => [item.id, item]),
    );
    const byMonth = new Map<string, MonthLabor>();
    const tasksWithSubtaskEntries = new Set<string>();

    const ensure = (month: string): MonthLabor => {
      let bucket = byMonth.get(month);
      if (!bucket) {
        bucket = {
          minutes: 0,
          cost: 0,
          minutesWithoutCost: 0,
          entriesWithoutCost: 0,
          membersMissingCost: new Set<string>(),
        };
        byMonth.set(month, bucket);
      }
      return bucket;
    };

    const addLabor = (
      month: string | null,
      minutes: number,
      member: TeamMember | null,
    ) => {
      if (!month || !monthsInRange.has(month) || minutes <= 0) return;

      const memberRate = this.resolveMemberHourlyCost(member);
      const rate = member ? (memberRate > 0 ? memberRate : defaultHourlyCost) : 0;
      const bucket = ensure(month);
      bucket.minutes += minutes;
      bucket.cost += (minutes / 60) * rate;
      if (rate <= 0) {
        bucket.minutesWithoutCost += minutes;
        bucket.entriesWithoutCost += 1;
        bucket.membersMissingCost.add(
          member?.displayName ?? 'Responsável sem custo definido',
        );
      }
    };

    for (const entry of timeEntries) {
      const task = taskById.get(entry.taskId);
      if (!task) continue;
      if (!entry.checklistItemId) continue;
      tasksWithSubtaskEntries.add(task.id);
      const minutes = entry.durationMinutes ?? 0;
      if (minutes <= 0) continue;
      const checklistItem = entry.checklistItemId
        ? checklistItemById.get(entry.checklistItemId) ?? null
        : null;
      const member = checklistItem?.assigneeId
        ? memberById.get(checklistItem.assigneeId) ?? null
        : task.assigneeId
          ? memberById.get(task.assigneeId) ?? null
          : null;
      addLabor(monthOfDate(entry.startedAt), minutes, member);
    }

    for (const task of tasks) {
      if (tasksWithSubtaskEntries.has(task.id)) continue;
      const minutes = task.trackedMinutes ?? 0;
      if (minutes <= 0) continue;
      const member = task.assigneeId
        ? memberById.get(task.assigneeId) ?? null
        : null;
      const month =
        monthOfDate(task.completedAt) ??
        monthOfDate(task.updatedAt) ??
        monthOfDate(task.createdAt);
      addLabor(month, minutes, member);
    }

    return byMonth;
  }

  // Hours spent on a client's tasks grouped by task/subtask type (the "horas
  // por tipo de tarefa" breakdown). Time entries tagged with a checklist item
  // use that subtask's taskTypeId; plain task entries and trackedMinutes
  // fallback use the parent task's type.
  private async getClientHoursByTaskType(
    ctx: FinanceRequestContext,
    clientId: string,
  ): Promise<Array<{ taskType: string; minutes: number; hours: number }>> {
    const [clientProjects, settings] = await Promise.all([
      this.projectsRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
          clientId,
        },
      }),
      this.projectSettingsRepo.findOne({
        where: { tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
      }),
    ]);

    const projectIds = clientProjects.map((project) => project.id);

    // Tasks owned by the client directly OR belonging to one of its projects
    // (tasks created inside a client's project only carry projectId).
    const tasks = await this.tasksRepo.find({
      where: [
        {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
          clientId,
        },
        ...(projectIds.length
          ? [
              {
                tenantId: ctx.tenantId,
                workspaceId: ctx.workspaceId,
                projectId: In(projectIds),
              },
            ]
          : []),
      ],
    });

    if (tasks.length === 0) return [];

    // Exclude tasks that were matched via projectId but explicitly tagged to a
    // different client, so the breakdown matches the labor-hours total.
    const relevantTasks = tasks.filter(
      (task) => !task.clientId || task.clientId === clientId,
    );

    if (relevantTasks.length === 0) return [];

    const taskIds = relevantTasks.map((task) => task.id);
    const timeEntries = await this.timeEntriesRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
        taskId: In(taskIds),
      },
    });
    const checklistItems = await this.checklistItemsRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
        taskId: In(taskIds),
      },
    });

    const entriesByTaskId = this.groupTimeEntriesByTask(timeEntries);
    const checklistItemById = new Map(
      checklistItems.map((item) => [item.id, item]),
    );
    const typeNames = new Map(
      (settings?.taskTypes ?? []).map((type) => [type.id, type.name]),
    );

    const minutesByType = new Map<string, number>();
    for (const task of relevantTasks) {
      const subtaskEntries = (entriesByTaskId.get(task.id) ?? []).filter(
        (entry) => entry.checklistItemId,
      );
      if (subtaskEntries.length > 0) {
        for (const entry of subtaskEntries) {
          const minutes = entry.durationMinutes ?? 0;
          if (minutes <= 0) continue;
          const checklistItem = entry.checklistItemId
            ? checklistItemById.get(entry.checklistItemId) ?? null
            : null;
          const typeId = checklistItem?.taskTypeId ?? task.taskTypeId;
          const label = typeId
            ? typeNames.get(typeId) ?? 'Outros'
            : 'Sem tipo';

          minutesByType.set(label, (minutesByType.get(label) ?? 0) + minutes);
        }
        continue;
      }

      const minutes = task.trackedMinutes ?? 0;
      if (minutes <= 0) continue;

      const label = task.taskTypeId
        ? typeNames.get(task.taskTypeId) ?? 'Outros'
        : 'Sem tipo';

      minutesByType.set(label, (minutesByType.get(label) ?? 0) + minutes);
    }

    return Array.from(minutesByType.entries())
      .map(([taskType, minutes]) => ({
        taskType,
        minutes,
        hours: roundMoney(minutes / 60),
      }))
      .sort((a, b) => b.minutes - a.minutes);
  }

  private async getSettings(ctx: FinanceRequestContext) {
    let settings = await this.settingsRepo.findOne({
      where: {
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      },
    });

    if (!settings) {
      settings = await this.settingsRepo.save(
        this.settingsRepo.create({
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        }),
      );
    }

    return settings;
  }

  private async getRules(ctx: FinanceRequestContext) {
    let rules = await this.rulesRepo.findOne({
      where: {
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      },
    });

    if (!rules) {
      rules = await this.rulesRepo.save(
        this.rulesRepo.create({
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        }),
      );
    }

    return rules;
  }

  private groupTasksByProject(tasks: AgencyTask[]) {
    const grouped = new Map<string, AgencyTask[]>();

    for (const task of tasks) {
      if (!task.projectId) continue;

      const current = grouped.get(task.projectId) ?? [];
      current.push(task);
      grouped.set(task.projectId, current);
    }

    return grouped;
  }

  // ── Labor cost (mão de obra) ────────────────────────────────────────────
  //
  // Buckets tracked time and its cost per project and per client. Each minute is
  // priced with the responsible member's hourly cost:
  //   • subtask time entries are priced by the checklist item's assignee,
  //     falling back to the parent task assignee;
  //   • tasks without subtask entries fall back to trackedMinutes priced by the task
  //     assignee (assigneeId is a team_member id).
  // When a responsible member exists but has no cost, the workspace default rate
  // is used. If there is no responsible, or every available rate is 0, the time
  // is flagged in minutesWithoutCost / membersMissingCost.
  private calculateLabor(
    tasks: AgencyTask[],
    checklistItems: AgencyTaskChecklistItem[],
    timeEntries: AgencyTaskTimeEntry[],
    members: TeamMember[],
    projectClientById: Map<string, string | null>,
    defaultHourlyCost: number,
  ): { byProject: Map<string, LaborAggregate>; byClient: Map<string, LaborAggregate> } {
    const memberById = new Map<string, TeamMember>();
    for (const member of members) {
      memberById.set(member.id, member);
    }

    const taskById = new Map(tasks.map((task) => [task.id, task]));
    const checklistItemById = new Map(
      checklistItems.map((item) => [item.id, item]),
    );
    const byProject = new Map<string, LaborAggregate>();
    const byClient = new Map<string, LaborAggregate>();
    const tasksWithSubtaskEntries = new Set<string>();

    const accumulate = (
      map: Map<string, LaborAggregate>,
      key: string | null,
      minutes: number,
      rate: number,
      label: string,
    ) => {
      if (!key || minutes <= 0) return;
      const agg = map.get(key) ?? {
        minutes: 0,
        cost: 0,
        minutesWithoutCost: 0,
        membersMissingCost: new Set<string>(),
      };
      agg.minutes += minutes;
      agg.cost += (minutes / 60) * rate;
      if (rate <= 0) {
        agg.minutesWithoutCost += minutes;
        agg.membersMissingCost.add(label);
      }
      map.set(key, agg);
    };

    const apply = (
      task: AgencyTask,
      minutes: number,
      member: TeamMember | null,
    ) => {
      if (minutes <= 0) return;
      const memberRate = this.resolveMemberHourlyCost(member);
      const rate = member ? (memberRate > 0 ? memberRate : defaultHourlyCost) : 0;
      const label = member?.displayName ?? 'Responsável sem custo definido';
      const clientId = this.resolveTaskClientId(task, projectClientById);
      accumulate(byClient, clientId, minutes, rate, label);
      accumulate(byProject, task.projectId, minutes, rate, label);
    };

    for (const entry of timeEntries) {
      const task = taskById.get(entry.taskId);
      if (!task) continue;
      if (!entry.checklistItemId) continue;
      tasksWithSubtaskEntries.add(task.id);
      const minutes = entry.durationMinutes ?? 0;
      if (minutes <= 0) continue;
      const checklistItem = entry.checklistItemId
        ? checklistItemById.get(entry.checklistItemId) ?? null
        : null;
      const member = checklistItem?.assigneeId
        ? memberById.get(checklistItem.assigneeId) ?? null
        : task.assigneeId
          ? memberById.get(task.assigneeId) ?? null
          : null;
      apply(task, minutes, member);
    }

    for (const task of tasks) {
      if (tasksWithSubtaskEntries.has(task.id)) continue;
      const minutes = task.trackedMinutes ?? 0;
      if (minutes <= 0) continue;
      const member = task.assigneeId
        ? memberById.get(task.assigneeId) ?? null
        : null;
      apply(task, minutes, member);
    }

    return { byProject, byClient };
  }

  // Hourly cost for a member following the configured fallback chain:
  //   1. explicit hourlyCost; 2. monthlyCost / contracted-hours; else 0.
  private resolveMemberHourlyCost(member: TeamMember | null | undefined): number {
    if (!member) return 0;

    const hourly = toNumber(member.hourlyCost);
    if (hourly > 0) return hourly;

    const monthly = toNumber(member.monthlyCost);
    if (monthly > 0) {
      const hours = this.resolveMonthlyContractedHours(member);
      if (hours > 0) return monthly / hours;
    }

    return 0;
  }

  private resolveMonthlyContractedHours(member: TeamMember): number {
    const metadata = member.metadata as Record<string, unknown> | undefined;
    const monthly = toNumber(
      (metadata?.contractedHours as number) ??
        (metadata?.contractedMonthlyHours as number) ??
        (metadata?.monthlyHours as number),
    );
    if (monthly > 0) return monthly;

    const weekly = toNumber(
      (metadata?.weeklyHours as number) ??
        (metadata?.contractedWeeklyHours as number),
    );
    if (weekly > 0) return weekly * 4.333;

    return DEFAULT_MONTHLY_HOURS;
  }

  // ── Direct cost (custo direto) ──────────────────────────────────────────
  //
  // Sums payable lines per client using the client's own cost center as the
  // canonical link (effective cost center = line.costCenterId ?? bill.costCenterId).
  // When a line resolves to no client cost center it falls back to a clientId
  // stored in line/bill metadata, so each line is attributed at most once.
  private calculateDirectCostByClient(
    bills: FinanceBill[],
    billLines: FinanceBillLine[],
    costCenters: FinanceCostCenter[],
  ): Map<string, number> {
    const clientIdByCostCenterId = new Map<string, string>();
    for (const cc of costCenters) {
      if (cc.relatedEntityType === 'client' && cc.relatedEntityId) {
        clientIdByCostCenterId.set(cc.id, cc.relatedEntityId);
      }
    }

    const linesByBillId = new Map<string, FinanceBillLine[]>();
    for (const line of billLines) {
      const current = linesByBillId.get(line.billId) ?? [];
      current.push(line);
      linesByBillId.set(line.billId, current);
    }

    const result = new Map<string, number>();
    for (const bill of bills) {
      const lines = linesByBillId.get(bill.id) ?? [];
      for (const line of lines) {
        const amount = toNumber(line.totalAmount);
        if (amount === 0) continue;

        const effectiveCostCenter = line.costCenterId ?? bill.costCenterId ?? null;
        let clientId = effectiveCostCenter
          ? clientIdByCostCenterId.get(effectiveCostCenter) ?? null
          : null;

        if (!clientId) {
          clientId =
            getMetadataString(line.metadata, [
              'clientId',
              'client_id',
              'customerId',
              'customer_id',
            ]) ??
            getMetadataString(bill.metadata, [
              'clientId',
              'client_id',
              'customerId',
              'customer_id',
            ]);
        }

        if (!clientId) continue;
        result.set(clientId, (result.get(clientId) ?? 0) + amount);
      }
    }

    return result;
  }

  // Effective client of a task: its own clientId when set, otherwise the client
  // of the project it belongs to.
  private resolveTaskClientId(
    task: AgencyTask,
    projectClientById: Map<string, string | null>,
  ): string | null {
    if (task.clientId) return task.clientId;
    if (task.projectId) return projectClientById.get(task.projectId) ?? null;
    return null;
  }

  private groupTimeEntriesByTask(timeEntries: AgencyTaskTimeEntry[]) {
    const grouped = new Map<string, AgencyTaskTimeEntry[]>();

    for (const entry of timeEntries) {
      const current = grouped.get(entry.taskId) ?? [];
      current.push(entry);
      grouped.set(entry.taskId, current);
    }

    return grouped;
  }

  private resolveTaskTrackedMinutes(
    task: AgencyTask,
    entriesByTaskId: Map<string, AgencyTaskTimeEntry[]>,
  ) {
    const entries = entriesByTaskId.get(task.id) ?? [];

    if (entries.length > 0) {
      return entries.reduce(
        (sum, entry) => sum + (entry.durationMinutes ?? 0),
        0,
      );
    }

    return task.trackedMinutes ?? 0;
  }

  private sumProjectInvoiceRevenue(
    projectId: string,
    invoices: FinanceInvoice[],
  ) {
    return invoices
      .filter((invoice) => this.isProjectSource(invoice.sourceModule, invoice.sourceId, projectId))
      .reduce((sum, invoice) => sum + toNumber(invoice.totalAmount), 0);
  }

  private sumClientInvoiceRevenue(clientId: string, invoices: FinanceInvoice[]) {
    return invoices
      .filter((invoice) => invoice.customerId === clientId)
      .reduce((sum, invoice) => sum + toNumber(invoice.totalAmount), 0);
  }

  // Finance invoices/recurrences identify a Contact; operational work identifies
  // an Agency Client. Resolve only structurally proven, unambiguous ownership in
  // this tenant/workspace. Primary-company flags and display names are not proof.
  private async resolveCustomerClientIds(ctx: FinanceRequestContext) {
    return resolveClientInvoiceOwnership(
      this.clientsRepo,
      this.companyContextsRepo,
      { tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
    );
  }

  private calculateClientDelinquency(
    invoices: FinanceInvoice[],
    now: Date,
  ): Map<string, ClientDelinquency> {
    const today = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
    );
    const result = new Map<string, ClientDelinquency>();

    for (const invoice of invoices) {
      if (!invoice.customerId || !invoice.dueDate) continue;

      const balanceDue = toNumber(invoice.balanceDue);
      if (balanceDue <= 0) continue;

      const dueAt = Date.parse(`${String(invoice.dueDate).slice(0, 10)}T00:00:00.000Z`);
      if (Number.isNaN(dueAt)) continue;

      const overdueDays = Math.floor((today - dueAt) / (24 * 60 * 60 * 1000));
      if (overdueDays <= DELINQUENCY_RISK_DAYS) continue;

      const current = result.get(invoice.customerId) ?? {
        overdueInvoiceCount: 0,
        overdueBalance: 0,
        oldestOverdueDays: 0,
      };

      current.overdueInvoiceCount += 1;
      current.overdueBalance += balanceDue;
      current.oldestOverdueDays = Math.max(
        current.oldestOverdueDays,
        overdueDays,
      );
      result.set(invoice.customerId, current);
    }

    for (const [clientId, delinquency] of result) {
      result.set(clientId, {
        ...delinquency,
        overdueBalance: roundMoney(delinquency.overdueBalance),
      });
    }

    return result;
  }

  private sumProjectRecurringRevenue(
    projectId: string,
    profiles: FinanceRecurringProfile[],
  ) {
    return profiles
      .filter((profile) => this.isProjectSource(profile.sourceModule, profile.sourceId, projectId))
      .reduce((sum, profile) => sum + this.normalizeRecurringAmount(profile), 0);
  }

  private sumClientRecurringRevenue(
    clientId: string,
    profiles: FinanceRecurringProfile[],
  ) {
    return profiles
      .filter((profile) => profile.customerId === clientId)
      .reduce((sum, profile) => sum + this.normalizeRecurringAmount(profile), 0);
  }

  private deduplicateAgencyClientRecurringProfiles(
    profiles: FinanceRecurringProfile[],
    agencyClientIds: Set<string>,
  ) {
    const independentProfiles: FinanceRecurringProfile[] = [];
    const latestProfileByClient = new Map<string, FinanceRecurringProfile>();

    for (const profile of profiles) {
      const clientId = profile.customerId ?? '';
      if (!agencyClientIds.has(clientId)) {
        independentProfiles.push(profile);
        continue;
      }

      const current = latestProfileByClient.get(clientId);
      const profileTimestamp =
        profile.updatedAt?.getTime() ?? profile.createdAt?.getTime() ?? 0;
      const currentTimestamp =
        current?.updatedAt?.getTime() ?? current?.createdAt?.getTime() ?? 0;
      if (!current || profileTimestamp >= currentTimestamp) {
        latestProfileByClient.set(clientId, profile);
      }
    }

    return [...independentProfiles, ...latestProfileByClient.values()];
  }

  private sumProjectDirectCosts(projectId: string, bills: FinanceBill[]) {
    return bills
      .filter((bill) => {
        const metadataProjectId = getMetadataString(bill.metadata, [
          'projectId',
          'project_id',
          'agencyProjectId',
        ]);

        return metadataProjectId === projectId;
      })
      .reduce((sum, bill) => sum + toNumber(bill.totalAmount), 0);
  }

  private normalizeRecurringAmount(profile: FinanceRecurringProfile) {
    const amount = toNumber(profile.amount);

    switch (String(profile.interval)) {
      case 'weekly':
        return amount * 4;
      case 'quarterly':
        return amount / 3;
      case 'semiannual':
        return amount / 6;
      case 'yearly':
        return amount / 12;
      case 'monthly':
      default:
        return amount;
    }
  }

  private isProjectSource(
    sourceModule: string | null,
    sourceId: string | null,
    projectId: string,
  ) {
    if (!sourceModule || !sourceId) return false;

    const normalized = sourceModule.toLowerCase();

    return (
      ['project', 'projects', 'agency_project', 'agency_projects'].includes(
        normalized,
      ) && sourceId === projectId
    );
  }

  private buildItem(input: {
    id: string;
    name: string;
    clientId: string | null;
    revenue: number;
    invoicedRevenue: number;
    recurringRevenue: number;
    directCosts: number;
    laborMinutes: number;
    laborCost: number;
    labor?: LaborAggregate;
    aiCost: ProfitabilityAiCost;
    tasks: number;
    rules: FinanceProfitabilityRule;
    delinquency?: ClientDelinquency | null;
    metadata?: Record<string, unknown>;
  }): ProfitabilityItem & { metadata?: Record<string, unknown> } {
    const laborHours = input.laborMinutes / 60;
    const grossProfit =
      input.revenue -
      input.directCosts -
      input.laborCost -
      input.aiCost.includedInGrossProfit;
    const margin = input.revenue > 0 ? grossProfit / input.revenue : 0;

    return {
      id: input.id,
      name: input.name,
      clientId: input.clientId,
      revenue: roundMoney(input.revenue),
      recurringRevenue: roundMoney(input.recurringRevenue),
      invoicedRevenue: roundMoney(input.invoicedRevenue),
      directCosts: roundMoney(input.directCosts),
      laborMinutes: input.laborMinutes,
      laborHours: roundMoney(laborHours),
      laborCost: roundMoney(input.laborCost),
      aiCost: input.aiCost,
      grossProfit: roundMoney(grossProfit),
      margin: roundRate(margin),
      health: this.resolveHealth(
        margin,
        input.revenue,
        grossProfit,
        input.rules,
        input.delinquency,
      ),
      delinquency: input.delinquency ?? null,
      tasks: input.tasks,
      hoursWithoutCost: roundMoney((input.labor?.minutesWithoutCost ?? 0) / 60),
      membersMissingCost: input.labor
        ? Array.from(input.labor.membersMissingCost)
        : [],
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
  }

  private calculateTotals(items: ProfitabilityItem[]) {
    const revenue = items.reduce((sum, item) => sum + item.revenue, 0);
    const invoicedRevenue = items.reduce(
      (sum, item) => sum + item.invoicedRevenue,
      0,
    );
    const recurringRevenue = items.reduce(
      (sum, item) => sum + item.recurringRevenue,
      0,
    );
    const directCosts = items.reduce((sum, item) => sum + item.directCosts, 0);
    const laborMinutes = items.reduce((sum, item) => sum + item.laborMinutes, 0);
    const laborHours = laborMinutes / 60;
    const laborCost = items.reduce((sum, item) => sum + item.laborCost, 0);
    const aiCost = items.reduce(
      (sum, item) => sum + item.aiCost.includedInGrossProfit,
      0,
    );
    const grossProfit = revenue - directCosts - laborCost - aiCost;
    const margin = revenue > 0 ? grossProfit / revenue : 0;

    return {
      revenue,
      invoicedRevenue,
      recurringRevenue,
      directCosts,
      laborMinutes,
      laborHours,
      laborCost,
      aiCost,
      grossProfit,
      margin,
    };
  }

  private resolveHealth(
    margin: number,
    revenue: number,
    grossProfit: number,
    rules: FinanceProfitabilityRule,
    delinquency?: ClientDelinquency | null,
  ): ProfitabilityHealth {
    let health: ProfitabilityHealth;

    if (revenue <= 0 && grossProfit < 0) health = 'loss';
    else if (revenue <= 0) health = 'no_revenue';
    else if (grossProfit < 0) health = 'loss';
    else if (margin >= toNumber(rules.healthyMarginThreshold)) health = 'healthy';
    else if (margin >= toNumber(rules.attentionMarginThreshold)) health = 'attention';
    else if (margin >= toNumber(rules.riskMarginThreshold)) health = 'risk';
    else health = 'loss';

    // An invoice still unpaid more than 30 days after its due date is a
    // collection risk even when issued revenue keeps the direct margin high.
    // Never soften an existing loss; otherwise delinquency sets the minimum
    // client health to risk.
    if (delinquency && health !== 'loss') return 'risk';

    return health;
  }
}

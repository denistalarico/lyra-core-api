import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, In, Repository } from 'typeorm';
import {
  CreateFinanceAccountDto,
  CreateFinanceBankAccountDto,
  CreateFinanceCategoryDto,
  CreateFinanceCostCenterDto,
  CreateFinanceJournalDto,
  CreateFinanceTagDto,
  UpdateFinanceAccountDto,
  UpdateFinanceBankAccountDto,
  UpdateFinanceCategoryDto,
  UpdateFinanceCostCenterDto,
  UpdateFinanceJournalDto,
  UpdateFinanceProfitabilityRulesDto,
  UpdateFinanceSettingsDto,
  FinanceMetricsHistoryQueryDto,
} from '../dto';
import {
  FinanceAccount,
  FinanceBankAccount,
  FinanceBankTransfer,
  FinanceBill,
  FinanceBillLine,
  FinanceCategory,
  FinanceCostCenter,
  FinanceInvoice,
  FinanceJournal,
  FinanceMetricSnapshot,
  FinancePayment,
  FinanceProfitabilityRule,
  FinanceRecurringProfile,
  FinanceReportSnapshot,
  FinanceSetting,
  FinanceTag,
} from '../entities';
import {
  FinanceMetricKey,
  FinanceMetricPeriodType,
  FinanceAccountType,
  FinanceCostBehavior,
  FinanceBankAccountType,
  FinanceBillStatus,
  FinanceInvoiceStatus,
  FinancePaymentDirection,
  FinancePaymentStatus,
  FinanceRecurringInterval,
  FinanceRecurringProfileStatus,
} from '../enums';
import { AgencyClient } from '../../clients/entities';
import { AgencyClientStatus } from '../../clients/enums';
import { FinanceRequestContext } from './finance-context';
import { FilesService } from '../../../common/files/files.service';

@Injectable()
export class FinanceService {
  constructor(
    @InjectRepository(FinanceSetting, 'agency')
    private readonly settingsRepo: Repository<FinanceSetting>,
    @InjectRepository(FinanceAccount, 'agency')
    private readonly accountsRepo: Repository<FinanceAccount>,
    @InjectRepository(FinanceJournal, 'agency')
    private readonly journalsRepo: Repository<FinanceJournal>,
    @InjectRepository(FinanceCategory, 'agency')
    private readonly categoriesRepo: Repository<FinanceCategory>,
    @InjectRepository(FinanceInvoice, 'agency')
    private readonly invoicesRepo: Repository<FinanceInvoice>,
    @InjectRepository(FinanceBill, 'agency')
    private readonly billsRepo: Repository<FinanceBill>,
    @InjectRepository(FinanceBillLine, 'agency')
    private readonly billLinesRepo: Repository<FinanceBillLine>,
    @InjectRepository(FinanceRecurringProfile, 'agency')
    private readonly recurringProfilesRepo: Repository<FinanceRecurringProfile>,
    @InjectRepository(AgencyClient, 'agency')
    private readonly clientsRepo: Repository<AgencyClient>,
    @InjectRepository(FinanceTag, 'agency')
    private readonly tagsRepo: Repository<FinanceTag>,
    @InjectRepository(FinanceCostCenter, 'agency')
    private readonly costCentersRepo: Repository<FinanceCostCenter>,
    @InjectRepository(FinanceBankAccount, 'agency')
    private readonly bankAccountsRepo: Repository<FinanceBankAccount>,
    @InjectRepository(FinancePayment, 'agency')
    private readonly paymentsRepo: Repository<FinancePayment>,
    @InjectRepository(FinanceBankTransfer, 'agency')
    private readonly bankTransfersRepo: Repository<FinanceBankTransfer>,
    @InjectRepository(FinanceProfitabilityRule, 'agency')
    private readonly profitabilityRulesRepo: Repository<FinanceProfitabilityRule>,
    @InjectRepository(FinanceMetricSnapshot, 'agency')
    private readonly metricSnapshotsRepo: Repository<FinanceMetricSnapshot>,
    @InjectRepository(FinanceReportSnapshot, 'agency')
    private readonly reportSnapshotsRepo: Repository<FinanceReportSnapshot>,
    private readonly filesService: FilesService,
  ) {}

  getHealth() {
    return {
      status: 'ok',
      module: 'agency-finance',
      scope: 'lyra-agency',
      areas: [
        'overview',
        'invoices',
        'bills',
        'payments',
        'customers',
        'vendors',
        'entries',
        'reports',
        'profitability',
        'settings',
      ],
      profitabilityInsideFinance: true,
    };
  }

  async getSettings(ctx: FinanceRequestContext) {
    const scope = { tenantId: ctx.tenantId, workspaceId: ctx.workspaceId };
    const settings = await this.settingsRepo.findOneBy(scope);
    if (settings) return settings;

    await this.settingsRepo.createQueryBuilder().insert().values(scope)
      .orIgnore().execute();
    return this.settingsRepo.findOneByOrFail(scope);
  }

  async updateSettings(
    ctx: FinanceRequestContext,
    dto: UpdateFinanceSettingsDto,
  ) {
    const scope = { tenantId: ctx.tenantId, workspaceId: ctx.workspaceId };
    await this.settingsRepo.upsert({ ...scope, ...dto }, ['tenantId', 'workspaceId']);
    return this.settingsRepo.findOneByOrFail(scope);
  }

  listAccounts(ctx: FinanceRequestContext) {
    return this.accountsRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      },
      order: {
        code: 'ASC',
        name: 'ASC',
      },
    });
  }

  createAccount(ctx: FinanceRequestContext, dto: CreateFinanceAccountDto) {
    const account = this.accountsRepo.create({
      ...dto,
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      status: dto.status,
    });

    return this.accountsRepo.save(account);
  }

  async updateAccount(
    ctx: FinanceRequestContext,
    id: string,
    dto: UpdateFinanceAccountDto,
  ) {
    const account = await this.accountsRepo.findOne({
      where: {
        id,
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      },
    });

    if (!account) {
      throw new NotFoundException('Finance account not found');
    }

    Object.assign(account, dto);
    return this.accountsRepo.save(account);
  }

  async deleteAccount(ctx: FinanceRequestContext, id: string) {
    const account = await this.accountsRepo.findOne({
      where: { id, tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
    });
    if (!account) throw new NotFoundException('Finance account not found');
    await this.accountsRepo.remove(account);
    return { success: true, id };
  }

  listJournals(ctx: FinanceRequestContext) {
    return this.journalsRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      },
      order: {
        code: 'ASC',
      },
    });
  }

  createJournal(ctx: FinanceRequestContext, dto: CreateFinanceJournalDto) {
    const journal = this.journalsRepo.create({
      ...dto,
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
    });

    return this.journalsRepo.save(journal);
  }

  async updateJournal(
    ctx: FinanceRequestContext,
    id: string,
    dto: UpdateFinanceJournalDto,
  ) {
    const journal = await this.journalsRepo.findOne({
      where: { id, tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
    });
    if (!journal) throw new NotFoundException('Finance journal not found');
    Object.assign(journal, dto);
    return this.journalsRepo.save(journal);
  }

  async deleteJournal(ctx: FinanceRequestContext, id: string) {
    const journal = await this.journalsRepo.findOne({
      where: { id, tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
    });
    if (!journal) throw new NotFoundException('Finance journal not found');
    await this.journalsRepo.remove(journal);
    return { success: true, id };
  }

  listCategories(ctx: FinanceRequestContext) {
    return this.categoriesRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      },
      order: {
        type: 'ASC',
        name: 'ASC',
      },
    });
  }

  createCategory(ctx: FinanceRequestContext, dto: CreateFinanceCategoryDto) {
    const { description: _description, ...categoryData } = dto;
    const category = this.categoriesRepo.create({
      ...categoryData,
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
    });

    return this.categoriesRepo.save(category);
  }

  async updateCategory(
    ctx: FinanceRequestContext,
    id: string,
    dto: UpdateFinanceCategoryDto,
  ) {
    const category = await this.categoriesRepo.findOne({
      where: { id, tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
    });
    if (!category) throw new NotFoundException('Finance category not found');
    const { description: _description, ...categoryData } = dto;
    Object.assign(category, categoryData);
    return this.categoriesRepo.save(category);
  }

  async deleteCategory(ctx: FinanceRequestContext, id: string) {
    const category = await this.categoriesRepo.findOne({
      where: { id, tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
    });
    if (!category) throw new NotFoundException('Finance category not found');
    await this.categoriesRepo.remove(category);
    return { success: true, id };
  }

  listTags(ctx: FinanceRequestContext) {
    return this.tagsRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      },
      order: {
        name: 'ASC',
      },
    });
  }

  createTag(ctx: FinanceRequestContext, dto: CreateFinanceTagDto) {
    const tag = this.tagsRepo.create({
      ...dto,
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
    });

    return this.tagsRepo.save(tag);
  }

  listCostCenters(ctx: FinanceRequestContext) {
    return this.costCentersRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      },
      order: {
        type: 'ASC',
        name: 'ASC',
      },
    });
  }

  createCostCenter(
    ctx: FinanceRequestContext,
    dto: CreateFinanceCostCenterDto,
  ) {
    const costCenter = this.costCentersRepo.create({
      ...dto,
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
    });

    return this.costCentersRepo.save(costCenter);
  }

  async updateCostCenter(
    ctx: FinanceRequestContext,
    id: string,
    dto: UpdateFinanceCostCenterDto,
  ) {
    const costCenter = await this.costCentersRepo.findOne({
      where: { id, tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
    });
    if (!costCenter)
      throw new NotFoundException('Finance cost center not found');
    Object.assign(costCenter, dto);
    return this.costCentersRepo.save(costCenter);
  }

  async deleteCostCenter(ctx: FinanceRequestContext, id: string) {
    const costCenter = await this.costCentersRepo.findOne({
      where: { id, tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
    });
    if (!costCenter)
      throw new NotFoundException('Finance cost center not found');
    await this.costCentersRepo.remove(costCenter);
    return { success: true, id };
  }

  listBankAccounts(ctx: FinanceRequestContext) {
    return this.bankAccountsRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      },
      order: {
        name: 'ASC',
      },
    });
  }

  async getBankAccount(ctx: FinanceRequestContext, id: string) {
    const bankAccount = await this.bankAccountsRepo.findOne({
      where: { id, tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
    });
    if (!bankAccount) throw new NotFoundException('Bank account not found');
    return bankAccount;
  }

  async createBankAccount(
    ctx: FinanceRequestContext,
    dto: CreateFinanceBankAccountDto,
  ) {
    const type = dto.type ?? FinanceBankAccountType.Checking;
    await this.assertChartAccountCompatible(ctx, type, dto.accountId ?? null);

    const currency = (dto.currency ?? 'BRL').toUpperCase();
    const bankAccount = this.bankAccountsRepo.create({
      ...dto,
      type,
      currency,
      bankDetails: dto.bankDetails ?? {},
      cardDetails: dto.cardDetails ?? {},
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
    });

    if (bankAccount.isPrimary) {
      await this.clearPrimaryBankAccounts(ctx, currency, null);
    }

    return this.bankAccountsRepo.save(bankAccount);
  }

  async updateBankAccount(
    ctx: FinanceRequestContext,
    id: string,
    dto: UpdateFinanceBankAccountDto,
  ) {
    const bankAccount = await this.getBankAccount(ctx, id);

    const nextType = dto.type ?? bankAccount.type;
    const nextAccountId =
      dto.accountId !== undefined ? dto.accountId : bankAccount.accountId;
    if (dto.type !== undefined || dto.accountId !== undefined) {
      await this.assertChartAccountCompatible(ctx, nextType, nextAccountId);
    }

    // Assign only the scalar fields that were actually provided so we never
    // wipe columns that were omitted from the PATCH payload.
    const { bankDetails, cardDetails, ...scalars } = dto;
    const target = bankAccount as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(scalars)) {
      if (value !== undefined) {
        target[key] = value;
      }
    }
    if (dto.currency !== undefined) {
      bankAccount.currency = dto.currency.toUpperCase();
    }

    // JSON columns are merged so partial updates keep existing identifiers.
    if (bankDetails !== undefined) {
      bankAccount.bankDetails = { ...bankAccount.bankDetails, ...bankDetails };
    }
    if (cardDetails !== undefined) {
      bankAccount.cardDetails = { ...bankAccount.cardDetails, ...cardDetails };
    }

    if (dto.isPrimary === true) {
      await this.clearPrimaryBankAccounts(ctx, bankAccount.currency, id);
    }

    return this.bankAccountsRepo.save(bankAccount);
  }

  async uploadBankAccountAvatar(
    ctx: FinanceRequestContext,
    id: string,
    file: Express.Multer.File,
  ) {
    const bankAccount = await this.getBankAccount(ctx, id);
    const stored = await this.filesService.uploadImageAsset({
      file,
      path: `agency/tenants/${ctx.tenantId}/workspaces/${ctx.workspaceId}/finance/bank-accounts/${id}/avatar-${Date.now()}.webp`,
      maxDimension: 512,
    });
    bankAccount.avatarUrl = stored.url;
    return this.bankAccountsRepo.save(bankAccount);
  }

  async deleteBankAccount(ctx: FinanceRequestContext, id: string) {
    const bankAccount = await this.getBankAccount(ctx, id);

    const [payments, transfers] = await Promise.all([
      this.paymentsRepo.count({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
          bankAccountId: id,
        },
      }),
      this.bankTransfersRepo.count({
        where: [
          {
            tenantId: ctx.tenantId,
            workspaceId: ctx.workspaceId,
            fromBankAccountId: id,
          },
          {
            tenantId: ctx.tenantId,
            workspaceId: ctx.workspaceId,
            toBankAccountId: id,
          },
        ],
      }),
    ]);
    const movements = payments + transfers;
    if (movements > 0) {
      throw new ConflictException(
        'Esta conta possui movimentações e não pode ser excluída. Inative-a para impedir novos lançamentos.',
      );
    }

    await this.bankAccountsRepo.remove(bankAccount);
    return { success: true, id };
  }

  private async assertChartAccountCompatible(
    ctx: FinanceRequestContext,
    type: FinanceBankAccountType,
    accountId: string | null,
  ) {
    if (!accountId) return;

    const account = await this.accountsRepo.findOne({
      where: {
        id: accountId,
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      },
    });
    if (!account) {
      throw new BadRequestException(
        'A conta no plano de contas informada não foi encontrada.',
      );
    }

    const requiresAsset =
      type === FinanceBankAccountType.Checking ||
      type === FinanceBankAccountType.Savings ||
      type === FinanceBankAccountType.Cash ||
      type === FinanceBankAccountType.PaymentProvider;
    const requiresLiability = type === FinanceBankAccountType.CreditCard;

    if (requiresAsset && account.type !== FinanceAccountType.Asset) {
      throw new BadRequestException(
        'A conta no plano de contas deve ser do tipo Ativo para este tipo de conta financeira.',
      );
    }
    if (requiresLiability && account.type !== FinanceAccountType.Liability) {
      throw new BadRequestException(
        'Cartões devem usar uma conta contábil do tipo Passivo (ex.: Cartões de crédito a pagar).',
      );
    }
    // "Outro" (Other) accepts both asset and liability accounts.
  }

  private async clearPrimaryBankAccounts(
    ctx: FinanceRequestContext,
    currency: string,
    exceptId: string | null,
  ) {
    const qb = this.bankAccountsRepo
      .createQueryBuilder()
      .update(FinanceBankAccount)
      .set({ isPrimary: false })
      .where('tenant_id = :tenantId', { tenantId: ctx.tenantId })
      .andWhere('workspace_id = :workspaceId', {
        workspaceId: ctx.workspaceId,
      })
      .andWhere('currency = :currency', { currency })
      .andWhere('is_primary = true');
    if (exceptId) {
      qb.andWhere('id != :exceptId', { exceptId });
    }
    await qb.execute();
  }

  async getProfitabilityRules(ctx: FinanceRequestContext) {
    let rules = await this.profitabilityRulesRepo.findOne({
      where: {
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      },
    });

    if (!rules) {
      rules = this.profitabilityRulesRepo.create({
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
      });

      rules = await this.profitabilityRulesRepo.save(rules);
    }

    return rules;
  }

  async updateProfitabilityRules(
    ctx: FinanceRequestContext,
    dto: UpdateFinanceProfitabilityRulesDto,
  ) {
    const rules = await this.getProfitabilityRules(ctx);
    Object.assign(rules, dto);
    return this.profitabilityRulesRepo.save(rules);
  }

  private async loadOverviewSources(
    ctx: FinanceRequestContext,
    periodStartDate: string,
    periodEndDate: string,
  ) {
    const settings = await this.getSettings(ctx);
    const rows = await Promise.all([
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
      this.recurringProfilesRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.clientsRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.categoriesRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.metricSnapshotsRepo.count({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.reportSnapshotsRepo.count({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
        },
      }),
      this.paymentsRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
          status: FinancePaymentStatus.Completed,
          paymentDate: Between(periodStartDate, periodEndDate),
        },
      }),
      this.billLinesRepo.find({
        where: { tenantId: ctx.tenantId, workspaceId: ctx.workspaceId },
      }),
    ] as const);
    return { settings, rows };
  }

  async getReportsOverview(
    ctx: FinanceRequestContext,
    now = new Date(),
    sources?: Awaited<ReturnType<FinanceService['loadOverviewSources']>>,
  ) {
    const periodStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
    );
    const periodEnd = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0),
    );

    const periodStartDate = periodStart.toISOString().slice(0, 10);
    const periodEndDate = periodEnd.toISOString().slice(0, 10);
    const today = now.toISOString().slice(0, 10);

    const data =
      sources ??
      (await this.loadOverviewSources(ctx, periodStartDate, periodEndDate));
    const { settings } = data;
    const [
      invoices,
      bills,
      recurringProfiles,
      clients,
      categories,
      metricsCount,
      reportsCount,
      periodPayments,
      billLines,
    ] = data.rows;
    const monthPayments = periodPayments.filter(
      (payment) =>
        payment.paymentDate >= periodStartDate &&
        payment.paymentDate <= periodEndDate,
    );

    const categoriesById = new Map(
      categories.map((category) => [category.id, category]),
    );

    const documentDate = (doc: FinanceInvoice | FinanceBill) =>
      doc.issueDate ?? doc.createdAt.toISOString().slice(0, 10);
    const isInReportMonth = (doc: FinanceInvoice | FinanceBill) => {
      const date = documentDate(doc);
      return date >= periodStartDate && date <= periodEndDate;
    };
    const validInvoices = invoices.filter(
      (invoice) =>
        invoice.status !== FinanceInvoiceStatus.Cancelled &&
        invoice.status !== FinanceInvoiceStatus.Void,
    );
    const validBills = bills.filter(
      (bill) => bill.status !== FinanceBillStatus.Cancelled,
    );
    const validMonthInvoices = validInvoices.filter(isInReportMonth);
    const validMonthBills = validBills.filter(isInReportMonth);

    const activeClients = clients.filter(
      (client) =>
        client.status === AgencyClientStatus.Active && !client.archivedAt,
    );
    const clientCustomerIds = new Set(
      clients.flatMap((client) => this.clientCustomerIds(client)),
    );
    const activeClientCustomerIds = new Set(
      activeClients.flatMap((client) => this.clientCustomerIds(client)),
    );
    // A recurrence can remain active after its Agency client has left.
    // Standalone Finance customers still count; known clients must be active.
    const activeRecurringProfiles = recurringProfiles.filter(
      (profile) =>
        profile.status === FinanceRecurringProfileStatus.Active &&
        profile.startDate <= today &&
        (!profile.endDate || profile.endDate >= today) &&
        (!profile.customerId ||
          !clientCustomerIds.has(profile.customerId) ||
          activeClientCustomerIds.has(profile.customerId)),
    );

    const activeMonthlyProfiles = activeRecurringProfiles.filter(
      (profile) => profile.interval === FinanceRecurringInterval.Monthly,
    );
    const activeClientIdByCustomerId = new Map<string, string>();
    for (const client of activeClients) {
      for (const customerId of this.clientCustomerIds(client)) {
        activeClientIdByCustomerId.set(customerId, client.id);
      }
    }
    const standaloneMonthlyProfiles: (typeof activeMonthlyProfiles)[number][] =
      [];
    const monthlyProfileByClient = new Map<
      string,
      (typeof activeMonthlyProfiles)[number]
    >();
    for (const profile of activeMonthlyProfiles) {
      const clientId = profile.customerId
        ? activeClientIdByCustomerId.get(profile.customerId)
        : undefined;
      if (!clientId) {
        standaloneMonthlyProfiles.push(profile);
        continue;
      }
      const current = monthlyProfileByClient.get(clientId);
      const profileTimestamp =
        profile.updatedAt?.getTime() ?? profile.createdAt?.getTime() ?? 0;
      const currentTimestamp =
        current?.updatedAt?.getTime() ?? current?.createdAt?.getTime() ?? 0;
      if (!current || profileTimestamp >= currentTimestamp) {
        monthlyProfileByClient.set(clientId, profile);
      }
    }
    // Agency clients represent one active contract in the product. Legacy or
    // retried writes can leave more than one active recurrence for the same
    // client, so only its latest monthly profile contributes to MRR. Finance-
    // only profiles remain independent and continue to be summed normally.
    const monthlyMrrProfiles = [
      ...standaloneMonthlyProfiles,
      ...monthlyProfileByClient.values(),
    ];
    const recurringProfileCustomerIds = new Set(
      activeMonthlyProfiles
        .map((profile) => profile.customerId)
        .filter((customerId): customerId is string => Boolean(customerId)),
    );
    const hasMonthlyProfile = (client: AgencyClient) =>
      this.clientCustomerIds(client).some((id) =>
        recurringProfileCustomerIds.has(id),
      );
    const contractedClientMonthlyFees = activeClients
      .filter((client) => !hasMonthlyProfile(client))
      .map((client) => this.readClientMonthlyFee(client))
      .filter((fee) => fee > 0);

    const mrr =
      monthlyMrrProfiles.reduce(
        (sum, profile) => sum + this.toNumber(profile.amount),
        0,
      ) + contractedClientMonthlyFees.reduce((sum, fee) => sum + fee, 0);

    const revenueIssued = validMonthInvoices.reduce(
      (sum, invoice) => sum + this.toNumber(invoice.totalAmount),
      0,
    );

    // Cash follows payment date, including older documents and unallocated
    // payments. Invoice/bill issue dates continue to drive accrual metrics.
    const revenueReceived = monthPayments
      .filter(
        (payment) => payment.direction === FinancePaymentDirection.Customer,
      )
      .reduce((sum, payment) => sum + this.toNumber(payment.amount), 0);
    const costsPaid = monthPayments
      .filter((payment) => payment.direction === FinancePaymentDirection.Vendor)
      .reduce((sum, payment) => sum + this.toNumber(payment.amount), 0);

    const openReceivables = validInvoices.reduce(
      (sum, invoice) => sum + this.toNumber(invoice.balanceDue),
      0,
    );

    const overdueReceivables = validInvoices
      .filter((invoice) => {
        if (!invoice.dueDate) return false;
        if (this.toNumber(invoice.balanceDue) <= 0) return false;
        return invoice.dueDate < today;
      })
      .reduce((sum, invoice) => sum + this.toNumber(invoice.balanceDue), 0);

    const totalReceivableBalance = validInvoices.reduce(
      (sum, invoice) => sum + this.toNumber(invoice.totalAmount),
      0,
    );

    const defaultRate =
      totalReceivableBalance > 0
        ? overdueReceivables / totalReceivableBalance
        : 0;

    const averageTicket =
      validMonthInvoices.length > 0
        ? revenueIssued / validMonthInvoices.length
        : 0;

    const linesByBill = new Map<string, FinanceBillLine[]>();
    for (const line of billLines) {
      const lines = linesByBill.get(line.billId) ?? [];
      lines.push(line);
      linesByBill.set(line.billId, lines);
    }
    const sumCosts = (documents: FinanceBill[]) => {
      let fixedCosts = 0;
      let variableCosts = 0;
      for (const bill of documents) {
        // Legacy bills without lines keep their document category and total.
        const items = linesByBill.get(bill.id) ?? [bill];
        for (const item of items) {
          const categoryId = item.categoryId ?? bill.categoryId;
          const behavior = categoryId
            ? categoriesById.get(categoryId)?.costBehavior
            : undefined;
          if (behavior === FinanceCostBehavior.Fixed) {
            fixedCosts += this.toNumber(item.totalAmount);
          } else {
            variableCosts += this.toNumber(item.totalAmount);
          }
        }
      }
      return { fixedCosts, variableCosts };
    };
    const { fixedCosts, variableCosts } = sumCosts(validMonthBills);

    const totalCosts = fixedCosts + variableCosts;

    const grossMargin =
      revenueIssued > 0 ? (revenueIssued - variableCosts) / revenueIssued : 0;

    const netMargin =
      revenueIssued > 0 ? (revenueIssued - totalCosts) / revenueIssued : 0;

    const historyMonths = 3;
    const year = periodStart.getUTCFullYear();
    const month = periodStart.getUTCMonth();
    const basisStart = new Date(Date.UTC(year, month - historyMonths, 1))
      .toISOString()
      .slice(0, 10);
    const basisEnd = new Date(Date.UTC(year, month, 0))
      .toISOString()
      .slice(0, 10);
    const isInBasis = (doc: FinanceInvoice | FinanceBill) => {
      const date = documentDate(doc);
      return date >= basisStart && date <= basisEnd;
    };
    const historicalInvoices = validInvoices.filter(
      (invoice) =>
        invoice.status !== FinanceInvoiceStatus.Draft && isInBasis(invoice),
    );
    const historicalBills = validBills.filter(
      (bill) => bill.status !== FinanceBillStatus.Draft && isInBasis(bill),
    );
    const historicalDocuments = [...historicalInvoices, ...historicalBills];
    const monthsWithActivity = new Set(
      historicalDocuments.map((doc) => documentDate(doc).slice(0, 7)),
    );
    const historicalRevenue = this.roundMoney(
      historicalInvoices.reduce(
        (sum, invoice) => sum + this.toNumber(invoice.totalAmount),
        0,
      ),
    );

    let breakEvenPoint: number | null = null;
    let breakEvenStatus:
      | 'calculated'
      | 'insufficient_history'
      | 'non_positive_margin'
      | 'currency_mismatch' = 'insufficient_history';
    if (
      historicalDocuments.some((doc) => doc.currency !== settings.baseCurrency)
    ) {
      breakEvenStatus = 'currency_mismatch';
    } else if (
      monthsWithActivity.size === historyMonths &&
      historicalBills.length > 0 &&
      historicalRevenue > 0
    ) {
      const historicalCosts = sumCosts(historicalBills);
      const contribution = this.roundMoney(
        historicalRevenue - historicalCosts.variableCosts,
      );
      if (contribution > 0) {
        const margin = contribution / historicalRevenue;
        breakEvenPoint = this.roundMoney(
          historicalCosts.fixedCosts / historyMonths / margin,
        );
        breakEvenStatus = 'calculated';
      } else {
        breakEvenStatus = 'non_positive_margin';
      }
    }

    const contractedClientIds = activeClients
      .filter(
        (client) =>
          this.readClientMonthlyFee(client) > 0 && !hasMonthlyProfile(client),
      )
      .map((client) => client.id);
    const activeContracts = new Set([
      ...activeClients.map((client) => client.id),
      ...activeRecurringProfiles
        .filter(
          (profile) =>
            !profile.customerId ||
            !activeClientCustomerIds.has(profile.customerId),
        )
        .map((profile) => profile.id),
    ]).size;

    const clientEndDate = (client: AgencyClient) =>
      client.endDate ??
      client.archivedAt?.toISOString().slice(0, 10) ??
      ([AgencyClientStatus.Ended, AgencyClientStatus.Archived].includes(
        client.status,
      )
        ? client.updatedAt.toISOString().slice(0, 10)
        : null);
    const clientsAtPeriodStart = clients.filter((client) => {
      const createdDate = client.createdAt.toISOString().slice(0, 10);
      const endedDate = clientEndDate(client);
      return (
        createdDate < periodStartDate &&
        (!endedDate || endedDate >= periodStartDate)
      );
    });
    const churnedClients = clients.filter((client) => {
      if (
        ![AgencyClientStatus.Ended, AgencyClientStatus.Archived].includes(
          client.status,
        )
      ) {
        return false;
      }
      const endedDate = clientEndDate(client);
      return Boolean(
        endedDate && endedDate >= periodStartDate && endedDate <= periodEndDate,
      );
    });
    const customerChurn =
      clientsAtPeriodStart.length > 0
        ? churnedClients.length / clientsAtPeriodStart.length
        : 0;

    const recurringAtPeriodStart = recurringProfiles.filter(
      (profile) =>
        profile.interval === 'monthly' &&
        profile.startDate < periodStartDate &&
        (!profile.endDate || profile.endDate >= periodStartDate),
    );
    const recurringChurnedThisMonth = recurringProfiles.filter(
      (profile) =>
        profile.interval === 'monthly' &&
        ['cancelled', 'completed'].includes(profile.status) &&
        Boolean(
          profile.endDate &&
          profile.endDate >= periodStartDate &&
          profile.endDate <= periodEndDate,
        ),
    );
    const revenueAtPeriodStart =
      clientsAtPeriodStart.reduce(
        (sum, client) => sum + this.readClientMonthlyFee(client),
        0,
      ) +
      recurringAtPeriodStart.reduce(
        (sum, profile) => sum + this.toNumber(profile.amount),
        0,
      );
    const churnedRevenue =
      churnedClients.reduce(
        (sum, client) => sum + this.readClientMonthlyFee(client),
        0,
      ) +
      recurringChurnedThisMonth.reduce(
        (sum, profile) => sum + this.toNumber(profile.amount),
        0,
      );
    const revenueChurn =
      revenueAtPeriodStart > 0 ? churnedRevenue / revenueAtPeriodStart : 0;

    return {
      currency: settings.baseCurrency,
      period: {
        type: 'monthly',
        start: periodStartDate,
        end: periodEndDate,
      },
      snapshots: {
        metrics: metricsCount,
        reports: reportsCount,
      },
      breakEvenBasis: {
        status: breakEvenStatus,
        start: basisStart,
        end: basisEnd,
      },
      cards: {
        mrr: this.roundMoney(mrr),
        revenueIssued: this.roundMoney(revenueIssued),
        revenueReceived: this.roundMoney(revenueReceived),
        costsPaid: this.roundMoney(costsPaid),
        openReceivables: this.roundMoney(openReceivables),
        overdueReceivables: this.roundMoney(overdueReceivables),
        defaultRate: this.roundRate(defaultRate),
        averageTicket: this.roundMoney(averageTicket),
        fixedCosts: this.roundMoney(fixedCosts),
        variableCosts: this.roundMoney(variableCosts),
        grossMargin: this.roundRate(grossMargin),
        netMargin: this.roundRate(netMargin),
        breakEvenPoint,
        activeContracts,
        customerChurn: this.roundRate(customerChurn),
        revenueChurn: this.roundRate(revenueChurn),
      },
      counts: {
        invoices: validInvoices.length,
        monthInvoices: validMonthInvoices.length,
        bills: validBills.length,
        monthBills: validMonthBills.length,
        recurringProfiles: recurringProfiles.length,
        activeRecurringProfiles: activeRecurringProfiles.length,
        activeClients: activeClients.length,
        contractedClients: contractedClientIds.length,
      },
      status: 'calculated',
    };
  }

  async getMetricsHistory(
    ctx: FinanceRequestContext,
    query: FinanceMetricsHistoryQueryDto,
  ) {
    const qb = this.metricSnapshotsRepo
      .createQueryBuilder('metric')
      .where('metric.tenant_id = :tenantId', { tenantId: ctx.tenantId })
      .andWhere('metric.workspace_id = :workspaceId', {
        workspaceId: ctx.workspaceId,
      });

    if (query.metricKey) {
      // Accept both camelCase (frontend) and snake_case (DB enum) — always normalise to snake_case
      const snakeKey = query.metricKey.replace(
        /[A-Z]/g,
        (c) => `_${c.toLowerCase()}`,
      );
      qb.andWhere('metric.metric_key = :metricKey', { metricKey: snakeKey });
    }

    if (query.periodType) {
      qb.andWhere('metric.period_type = :periodType', {
        periodType: query.periodType,
      });
    }

    if (query.startDate) {
      qb.andWhere('metric.period_start >= :startDate', {
        startDate: query.startDate,
      });
    }

    if (query.endDate) {
      qb.andWhere('metric.period_end <= :endDate', {
        endDate: query.endDate,
      });
    }

    const rows = await qb
      .orderBy('metric.period_start', 'ASC')
      .addOrderBy('metric.metric_key', 'ASC')
      .getMany();

    const data = rows.map((row) => ({
      id: row.id,
      metricKey: row.metricKey,
      periodType: row.periodType,
      periodStart: row.periodStart,
      periodEnd: row.periodEnd,
      value: Number(row.value),
      currency: row.currency,
      source: row.source,
      calculatedAt: row.calculatedAt,
      metadata: row.metadata,
    }));
    const supported = {
      gross_margin: 'grossMargin',
      net_margin: 'netMargin',
      customer_churn: 'customerChurn',
      revenue_churn: 'revenueChurn',
    } as const;
    const metricKey = query.metricKey?.replace(
      /[A-Z]/g,
      (c) => `_${c.toLowerCase()}`,
    );
    const keys = (
      Object.keys(supported) as Array<keyof typeof supported>
    ).filter((key) => !metricKey || key === metricKey);
    if ((!query.periodType || query.periodType === 'monthly') && keys.length) {
      const now = new Date();
      // Bound the live projection to the last twelve months. Persisted older points remain available.
      const months = Array.from({ length: 12 }, (_, index) => {
        const start = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11 + index, 1),
        );
        const end = new Date(
          Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0),
        );
        return {
          start: start.toISOString().slice(0, 10),
          end: end.toISOString().slice(0, 10),
        };
      }).filter(
        (month) =>
          (!query.startDate || month.start >= query.startDate) &&
          (!query.endDate || month.end <= query.endDate),
      );
      const missing = months.filter((month) =>
        keys.some(
          (key) =>
            !data.some(
              (point) =>
                String(point.metricKey) === key &&
                point.periodType === FinanceMetricPeriodType.Monthly &&
                point.periodStart === month.start,
            ),
        ),
      );
      if (missing.length) {
        const sources = await this.loadOverviewSources(
          ctx,
          missing[0].start,
          missing[missing.length - 1].end,
        );
        for (const month of missing) {
          const overview = await this.getReportsOverview(
            ctx,
            new Date(`${month.start}T12:00:00Z`),
            sources,
          );
          for (const key of keys) {
            if (
              data.some(
                (point) =>
                  String(point.metricKey) === key &&
                  point.periodType === FinanceMetricPeriodType.Monthly &&
                  point.periodStart === month.start,
              )
            )
              continue;
            data.push({
              id: `calculated:${key}:${month.start}`,
              metricKey: key as FinanceMetricKey,
              periodType: FinanceMetricPeriodType.Monthly,
              periodStart: month.start,
              periodEnd: month.end,
              value: overview.cards[supported[key]],
              currency: overview.currency,
              source: 'calculated',
              calculatedAt: now,
              metadata: { historicalProjection: true },
            });
          }
        }
      }
    }
    data.sort(
      (a, b) =>
        a.periodStart.localeCompare(b.periodStart) ||
        a.metricKey.localeCompare(b.metricKey),
    );
    return {
      status: 'ok',
      module: 'agency-finance',
      filters: {
        metricKey: query.metricKey ?? null,
        periodType: query.periodType ?? null,
        startDate: query.startDate ?? null,
        endDate: query.endDate ?? null,
      },
      total: data.length,
      data,
    };
  }

  async createMonthlyReportSnapshot(ctx: FinanceRequestContext) {
    const overview = await this.getReportsOverview(ctx);
    const calculatedAt = new Date();

    const periodStart = overview.period.start;
    const periodEnd = overview.period.end;
    const periodType = 'monthly';

    const cards = overview.cards;

    const metricEntries = [
      ['mrr', cards.mrr],
      ['revenue_issued', cards.revenueIssued],
      ['revenue_received', cards.revenueReceived],
      ['open_receivables', cards.openReceivables],
      ['overdue_receivables', cards.overdueReceivables],
      ['default_rate', cards.defaultRate],
      ['average_ticket', cards.averageTicket],
      ['fixed_costs', cards.fixedCosts],
      ['variable_costs', cards.variableCosts],
      ['gross_margin', cards.grossMargin],
      ['net_margin', cards.netMargin],
      [FinanceMetricKey.BreakEvenPoint, cards.breakEvenPoint],
      ['active_contracts', cards.activeContracts],
      ['customer_churn', cards.customerChurn],
      ['revenue_churn', cards.revenueChurn],
    ] as const;

    const metricKeys = metricEntries.map(([metricKey]) => metricKey);

    await this.metricSnapshotsRepo.delete({
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      periodType: periodType as FinanceMetricSnapshot['periodType'],
      periodStart,
      periodEnd,
      metricKey: In(
        metricKeys as unknown as FinanceMetricSnapshot['metricKey'][],
      ),
    });

    await this.reportSnapshotsRepo.delete({
      tenantId: ctx.tenantId,
      workspaceId: ctx.workspaceId,
      periodType: periodType as FinanceReportSnapshot['periodType'],
      periodStart,
      periodEnd,
      reportType: 'executive' as FinanceReportSnapshot['reportType'],
    });

    const metricSnapshots = metricEntries
      .filter(([, value]) => value !== null)
      .map(([metricKey, value]) =>
        this.metricSnapshotsRepo.create({
          tenantId: ctx.tenantId,
          workspaceId: ctx.workspaceId,
          metricKey: metricKey as FinanceMetricSnapshot['metricKey'],
          periodType: periodType as FinanceMetricSnapshot['periodType'],
          periodStart,
          periodEnd,
          value: String(value),
          currency: overview.currency,
          source: 'monthly_snapshot',
          metadata: {
            generatedBy: ctx.userId,
            status: overview.status,
            ...(metricKey === FinanceMetricKey.BreakEvenPoint
              ? { basis: overview.breakEvenBasis }
              : {}),
          },
          calculatedAt,
        }),
      );

    const savedMetrics = await this.metricSnapshotsRepo.save(metricSnapshots);

    const reportSnapshot = await this.reportSnapshotsRepo.save(
      this.reportSnapshotsRepo.create({
        tenantId: ctx.tenantId,
        workspaceId: ctx.workspaceId,
        reportType: 'executive' as FinanceReportSnapshot['reportType'],
        periodType: periodType as FinanceReportSnapshot['periodType'],
        periodStart,
        periodEnd,
        payload: overview,
        calculatedAt,
      }),
    );

    return {
      status: 'ok',
      module: 'agency-finance',
      snapshot: {
        periodType,
        periodStart,
        periodEnd,
        calculatedAt,
        metrics: savedMetrics.length,
        reportSnapshotId: reportSnapshot.id,
      },
      overview,
    };
  }

  private toNumber(value: string | number | null | undefined): number {
    if (value === null || value === undefined || value === '') return 0;

    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : 0;
    }

    const normalized = String(value)
      .trim()
      .replace(/[^\d,.-]/g, '')
      .replace(/\.(?=\d{3}(?:\D|$))/g, '')
      .replace(',', '.');
    const parsed = Number(normalized);

    if (Number.isNaN(parsed)) return 0;

    return parsed;
  }

  /**
   * IDs a Finance customer may use for this client: the client itself, the
   * contact_id column and the legacy metadata.contactId (still the only link
   * on clients created before the column was populated).
   */
  private clientCustomerIds(client: AgencyClient): string[] {
    const legacy = (client.metadata as Record<string, unknown> | null)
      ?.contactId;
    const ids = [
      client.id,
      client.contactId,
      typeof legacy === 'string' ? legacy.trim() : null,
    ].filter((id): id is string => Boolean(id));
    return [...new Set(ids)];
  }

  private readClientMonthlyFee(client: AgencyClient | null): number {
    const billing = (client?.metadata as Record<string, any> | null)?.billing;
    if (!billing || typeof billing !== 'object') return 0;
    if (billing.active === false) return 0;

    const value = this.toNumber(
      billing.monthlyFee ?? billing.monthlyValue ?? billing.amount,
    );

    return value > 0 ? value : 0;
  }

  private roundMoney(value: number): number {
    return Math.round(value * 100) / 100;
  }

  private roundRate(value: number): number {
    return Math.round(value * 10000) / 10000;
  }
}

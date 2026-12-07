export enum FinanceAccountType {
  Asset = 'asset',
  Liability = 'liability',
  Equity = 'equity',
  Revenue = 'revenue',
  Expense = 'expense',
  CostOfGoodsSold = 'cost_of_goods_sold',
}

export enum FinanceAccountStatus {
  Active = 'active',
  Inactive = 'inactive',
  Archived = 'archived',
}

export enum FinanceJournalType {
  Sales = 'sales',
  Purchase = 'purchase',
  Bank = 'bank',
  Cash = 'cash',
  CreditCard = 'credit_card',
  Miscellaneous = 'miscellaneous',
}

export enum FinanceCategoryType {
  Revenue = 'revenue',
  Expense = 'expense',
  Cost = 'cost',
  Tax = 'tax',
  Transfer = 'transfer',
}

export enum FinanceCostBehavior {
  Fixed = 'fixed',
  Variable = 'variable',
  Mixed = 'mixed',
}

export enum FinanceCostCenterType {
  Client = 'client',
  Project = 'project',
  Team = 'team',
  Department = 'department',
  Internal = 'internal',
  Commercial = 'commercial',
  Administrative = 'administrative',
  Other = 'other',
}

export enum FinanceBankAccountType {
  Checking = 'checking',
  Savings = 'savings',
  Cash = 'cash',
  CreditCard = 'credit_card',
  PaymentProvider = 'payment_provider',
  Other = 'other',
}

export enum FinancePeriodStatus {
  Open = 'open',
  Closed = 'closed',
  Locked = 'locked',
}

export enum FinanceMetricPeriodType {
  Daily = 'daily',
  Weekly = 'weekly',
  Monthly = 'monthly',
  Quarterly = 'quarterly',
  Yearly = 'yearly',
  Custom = 'custom',
}

export enum FinanceMetricKey {
  Mrr = 'mrr',
  RevenueIssued = 'revenue_issued',
  RevenueReceived = 'revenue_received',
  OpenReceivables = 'open_receivables',
  OverdueReceivables = 'overdue_receivables',
  DefaultRate = 'default_rate',
  AverageTicket = 'average_ticket',
  FixedCosts = 'fixed_costs',
  VariableCosts = 'variable_costs',
  GrossMargin = 'gross_margin',
  NetMargin = 'net_margin',
  BreakEvenPoint = 'break_even_point',
  ActiveContracts = 'active_contracts',
  CustomerChurn = 'customer_churn',
  RevenueChurn = 'revenue_churn',
}

export enum FinanceReportType {
  Executive = 'executive',
  Revenue = 'revenue',
  Receivables = 'receivables',
  Expenses = 'expenses',
  ProfitAndLoss = 'profit_and_loss',
  Retention = 'retention',
  Profitability = 'profitability',
}

export enum FinanceProfitabilityHealth {
  Healthy = 'healthy',
  Attention = 'attention',
  Risk = 'risk',
  Deficit = 'deficit',
}

export enum FinanceInvoiceStatus {
  Draft = 'draft',
  Issued = 'issued',
  PartiallyPaid = 'partially_paid',
  Paid = 'paid',
  Overdue = 'overdue',
  Cancelled = 'cancelled',
  Void = 'void',
}

export enum FinanceBillStatus {
  Draft = 'draft',
  Open = 'open',
  PartiallyPaid = 'partially_paid',
  Paid = 'paid',
  Overdue = 'overdue',
  Cancelled = 'cancelled',
}

export enum FinancePaymentDirection {
  Customer = 'customer',
  Vendor = 'vendor',
}

export enum FinancePaymentStatus {
  Draft = 'draft',
  Pending = 'pending',
  Completed = 'completed',
  Failed = 'failed',
  Cancelled = 'cancelled',
  Refunded = 'refunded',
}

export enum FinancePaymentMethod {
  Manual = 'manual',
  BankTransfer = 'bank_transfer',
  Pix = 'pix',
  Cash = 'cash',
  CreditCard = 'credit_card',
  DebitCard = 'debit_card',
  Stripe = 'stripe',
  MercadoPago = 'mercado_pago',
  Asaas = 'asaas',
  CobreFacil = 'cobre_facil',
  Other = 'other',
}

export enum FinanceBankTransferStatus {
  Completed = 'completed',
  Reversed = 'reversed',
}

export enum FinanceAllocationTargetType {
  Invoice = 'invoice',
  Bill = 'bill',
}

export enum FinanceRecurringProfileStatus {
  Draft = 'draft',
  Active = 'active',
  Paused = 'paused',
  Cancelled = 'cancelled',
  Completed = 'completed',
}

export enum FinanceRecurringInterval {
  Weekly = 'weekly',
  Monthly = 'monthly',
  Quarterly = 'quarterly',
  Semiannual = 'semiannual',
  Yearly = 'yearly',
}

/**
 * Lifecycle of a payable (bill) recurrence profile. Mirrors the invoice
 * recurring-profile lifecycle but is a dedicated type so the two never share a
 * Postgres enum and can evolve independently.
 */
export enum FinanceBillRecurrenceStatus {
  Draft = 'draft',
  Active = 'active',
  Paused = 'paused',
  Cancelled = 'cancelled',
  Completed = 'completed',
}

/**
 * Base cadence of a payable recurrence. Combined with `intervalCount`
 * ("a cada X períodos"), so a fortnightly ("quinzenal") schedule is
 * `Biweekly` (or `Weekly` with intervalCount=2).
 */
export enum FinanceBillRecurrenceFrequency {
  Weekly = 'weekly',
  Biweekly = 'biweekly',
  Monthly = 'monthly',
  Quarterly = 'quarterly',
  Semiannual = 'semiannual',
  Yearly = 'yearly',
}

export enum FinanceDocumentType {
  Invoice = 'invoice',
  Bill = 'bill',
  Payment = 'payment',
  Receipt = 'receipt',
  JournalEntry = 'journal_entry',
  FiscalDocument = 'fiscal_document',
}

export enum FinanceFiscalDocumentModel {
  Nfe = 'nfe',
  Nfce = 'nfce',
  Nfse = 'nfse',
  Invoice = 'invoice',
  Receipt = 'receipt',
}

export enum FinanceBrazilTaxRegime {
  None = 'none',
  /** F0.5-A (FIS-MEI): MEI (SIMEI) apart from Simples ME/EPP (opSimpNac 2 × 3). */
  Mei = 'mei',
  SimplesNacional = 'simples_nacional',
  SimplesNacionalExcess = 'simples_nacional_excess',
  NormalLucroPresumido = 'normal_lucro_presumido',
  NormalLucroReal = 'normal_lucro_real',
}

export enum FinanceServiceCityOrigin {
  Provider = 'provider',
  Customer = 'customer',
}

export enum FinanceIbsCbsOperationType {
  NotApplicable = '0',
  SupplyWithLaterPayment = '1',
  ReceiptAfterSupply = '2',
  SupplyAlreadyPaid = '3',
  ReceiptBeforeSupply = '4',
  SupplyAndReceiptSimultaneous = '5',
}

export enum FinancePaymentProviderType {
  Stripe = 'stripe',
  MercadoPago = 'mercado_pago',
  Asaas = 'asaas',
  CobreFacil = 'cobre_facil',
  Manual = 'manual',
  Pix = 'pix',
  Other = 'other',
}

export enum FinancePaymentProviderStatus {
  Draft = 'draft',
  Connected = 'connected',
  Disconnected = 'disconnected',
  Error = 'error',
}

export enum FinancePaymentProviderEnvironment {
  Sandbox = 'sandbox',
  Production = 'production',
}

export enum FinanceJournalEntryStatus {
  Draft = 'draft',
  Posted = 'posted',
  Cancelled = 'cancelled',
}

export enum FinanceJournalEntryLineType {
  Debit = 'debit',
  Credit = 'credit',
}

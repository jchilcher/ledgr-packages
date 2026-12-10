import {
  RecurringFrequency,
  RecurringTransaction,
  Account,
  Transaction,
  Category,
  RecurringItem,
  ForecastGranularity,
  ExtendedForecastOptions,
  EnhancedBalanceProjection,
  EnhancedCashFlowForecast,
  EnhancedProjectedTransaction,
  CategoryTrendProjection,
  SpendingModel,
} from '../types';
import { addMonthsClamped } from '../utils';
import {
  forecastAllCategoriesLongTerm,
  selectGranularity,
  calculateConfidenceDecay,
  LongTermCategoryForecast,
} from './enhanced-forecast-engine';
import {
  addRecurringInterval,
  calculateSpendingBaseline,
  SpendingBaseline,
} from './spending-baseline-engine';
import type { RecurringAmountFn } from './bill-estimate-engine';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Below this, estimated (non-recurring) flow is flagged as unreliable. */
const HIGH_UNCERTAINTY_THRESHOLD = 0.4;

export interface ProjectedTransaction {
  date: Date;
  description: string;
  amount: number;
  categoryId: string | null;
  source: 'recurring';
}

export interface CashFlowWarning {
  type: 'negative_balance' | 'low_balance';
  date: Date;
  balance: number;
  message: string;
}

export interface BalanceProjection {
  date: Date;
  balance: number;
  transactions: ProjectedTransaction[];
}

export interface CashFlowForecast {
  accountId: string;
  startingBalance: number;
  projections: BalanceProjection[];
  warnings: CashFlowWarning[];
}

/**
 * Calculate the next occurrence date based on frequency.
 * Uses UTC arithmetic to preserve the original time component, and clamps
 * month-based frequencies to the end of the month (Jan 31 -> Feb 28/29).
 */
export function calculateNextOccurrence(currentDate: Date, frequency: RecurringFrequency): Date {
  return addRecurringInterval(currentDate, frequency, 1);
}

/**
 * Occurrence dates of a schedule within [startDate, endDate].
 * Offsets are computed from the anchor (not iteratively), so month-end
 * schedules don't drift (31st -> 28th -> 28th ...).
 */
function scheduleOccurrences(
  anchor: Date,
  frequency: RecurringFrequency,
  startDate: Date,
  endDate: Date,
  scheduleEnd?: Date | null
): Date[] {
  const dates: Date[] = [];
  const first = new Date(anchor);
  if (isNaN(first.getTime())) return dates;
  const last = scheduleEnd ? new Date(scheduleEnd) : null;
  for (let n = 0; n < 100000; n++) {
    const occ = addRecurringInterval(first, frequency, n);
    if (occ > endDate) break;
    if (last && occ > last) break;
    if (occ >= startDate) dates.push(occ);
  }
  return dates;
}

/**
 * Project all recurring transactions within a date range
 */
export function projectRecurringTransactions(
  recurringTransactions: RecurringTransaction[],
  startDate: Date,
  endDate: Date
): ProjectedTransaction[] {
  const projectedTransactions: ProjectedTransaction[] = [];

  for (const recurring of recurringTransactions) {
    for (const date of scheduleOccurrences(
      recurring.nextOccurrence, recurring.frequency, startDate, endDate, recurring.endDate
    )) {
      projectedTransactions.push({
        date,
        description: recurring.description,
        amount: recurring.amount,
        categoryId: recurring.categoryId || null,
        source: 'recurring',
      });
    }
  }

  // Sort by date
  projectedTransactions.sort((a, b) => a.date.getTime() - b.date.getTime());

  return projectedTransactions;
}

/**
 * Forecast account balance over time with recurring transactions
 */
export function forecastCashFlow(
  account: Account,
  recurringTransactions: RecurringTransaction[],
  startDate: Date,
  endDate: Date,
  lowBalanceThreshold: number = 50000
): CashFlowForecast {
  const startingBalance = account.balance;
  const projectedTransactions = projectRecurringTransactions(
    recurringTransactions.filter(r => r.accountId === account.id),
    startDate,
    endDate
  );

  // Group transactions by date
  const transactionsByDate = new Map<string, ProjectedTransaction[]>();
  for (const tx of projectedTransactions) {
    const dateKey = tx.date.toISOString().split('T')[0];
    if (!transactionsByDate.has(dateKey)) {
      transactionsByDate.set(dateKey, []);
    }
    transactionsByDate.get(dateKey)!.push(tx);
  }

  // Create balance projections
  const projections: BalanceProjection[] = [];
  const warnings: CashFlowWarning[] = [];
  let currentBalance = startingBalance;

  // Sort dates
  const sortedDates = Array.from(transactionsByDate.keys()).sort();

  for (const dateKey of sortedDates) {
    const transactions = transactionsByDate.get(dateKey)!;
    const date = new Date(dateKey);

    // Apply all transactions for this date
    for (const tx of transactions) {
      currentBalance += tx.amount;
    }

    projections.push({
      date,
      balance: currentBalance,
      transactions,
    });

    // Check for warnings (skip for credit accounts — negative balances are normal)
    if (account.type !== 'credit') {
      if (currentBalance < 0) {
        warnings.push({
          type: 'negative_balance',
          date,
          balance: currentBalance,
          message: `Balance will be negative ($${(currentBalance / 100).toFixed(2)}) on ${date.toLocaleDateString()}`,
        });
      } else if (currentBalance < lowBalanceThreshold) {
        warnings.push({
          type: 'low_balance',
          date,
          balance: currentBalance,
          message: `Low balance ($${(currentBalance / 100).toFixed(2)}) on ${date.toLocaleDateString()}`,
        });
      }
    }
  }

  return {
    accountId: account.id,
    startingBalance,
    projections,
    warnings,
  };
}

// ==================== Enhanced Cash Flow Forecasting ====================

export interface EnhancedCashFlowDependencies {
  getAccountById: (id: string) => Account | null;
  getRecurringTransactionsByAccount: (accountId: string) => RecurringTransaction[];
  getTransactions: () => Transaction[];
  getCategories: () => Category[];
  getRecurringItems: () => RecurringItem[];
  /** Per-occurrence amounts for variable bills (seasonal/usage-based); default: item.amount */
  getRecurringAmountFn?: () => RecurringAmountFn | undefined;
  /** Extra expected flows (e.g. stock-plan deposits) for the forecast accounts */
  getForecastExtras?: (accountIds: string[], start: Date, end: Date) => ForecastExtras | undefined;
}

export interface ForecastExtras {
  /** Expected flows that aren't recurring items (projected separately) */
  flows?: EnhancedProjectedTransaction[];
  /** Past transactions those flows stand for, kept out of the spending baseline */
  excludeTransactionIds?: Set<string>;
  /** Recurring items those flows replace, left out to avoid counting twice */
  excludeRecurringItemIds?: Set<string>;
}

/**
 * Project recurring items (unified model) within a date range
 */
export function projectRecurringItems(
  recurringItems: RecurringItem[],
  startDate: Date,
  endDate: Date,
  amountFor?: RecurringAmountFn
): EnhancedProjectedTransaction[] {
  const projectedTransactions: EnhancedProjectedTransaction[] = [];

  for (const item of recurringItems) {
    if (!item.isActive) continue;

    for (const date of scheduleOccurrences(
      item.nextOccurrence, item.frequency, startDate, endDate, item.endDate
    )) {
      projectedTransactions.push({
        date,
        description: item.description,
        amount: amountFor ? amountFor(item, date) : item.amount,
        categoryId: item.categoryId || null,
        source: 'recurring',
        confidence: 1.0,
      });
    }
  }

  projectedTransactions.sort((a, b) => a.date.getTime() - b.date.getTime());
  return projectedTransactions;
}

/**
 * Merge recurring transactions with category trend projections
 * Aggregates by the appropriate granularity
 */
export function mergeRecurringAndTrends(
  recurringTransactions: EnhancedProjectedTransaction[],
  categoryForecasts: LongTermCategoryForecast[],
  _granularity: ForecastGranularity
): EnhancedProjectedTransaction[] {
  const merged: EnhancedProjectedTransaction[] = [...recurringTransactions];

  // Add trend projections as transactions
  for (const forecast of categoryForecasts) {
    for (const projection of forecast.projections) {
      if (projection.projectedAmount > 0) {
        merged.push({
          date: projection.date,
          description: `${forecast.categoryName} (projected)`,
          amount: -projection.projectedAmount, // Expenses are negative
          categoryId: projection.categoryId,
          source: 'trend',
          confidence: projection.confidence,
        });
      }
    }
  }

  // Sort by date
  merged.sort((a, b) => a.date.getTime() - b.date.getTime());

  return merged;
}

/**
 * Aggregate transactions by granularity (group daily into weekly/monthly)
 */
function aggregateByGranularity(
  projections: EnhancedBalanceProjection[],
  granularity: ForecastGranularity
): EnhancedBalanceProjection[] {
  if (granularity === 'daily') {
    return projections;
  }

  const aggregated: EnhancedBalanceProjection[] = [];
  let currentGroup: EnhancedBalanceProjection | null = null;
  let currentPeriodKey = '';

  for (const proj of projections) {
    const periodKey = getPeriodKey(proj.date, granularity);

    if (periodKey !== currentPeriodKey) {
      if (currentGroup) {
        aggregated.push(currentGroup);
      }

      currentPeriodKey = periodKey;
      currentGroup = {
        date: getPeriodStartDate(proj.date, granularity),
        balance: proj.balance,
        balanceLower: proj.balanceLower,
        balanceUpper: proj.balanceUpper,
        confidence: proj.confidence,
        recurringTotal: 0,
        trendTotal: 0,
        transactions: [],
        categoryTrends: [],
      };
    }

    if (currentGroup) {
      currentGroup.balance = proj.balance;
      currentGroup.balanceLower = proj.balanceLower;
      currentGroup.balanceUpper = proj.balanceUpper;
      currentGroup.confidence = Math.min(currentGroup.confidence, proj.confidence);
      currentGroup.recurringTotal += proj.recurringTotal;
      currentGroup.trendTotal += proj.trendTotal;
      currentGroup.transactions.push(...proj.transactions);
      if (proj.categoryTrends) {
        currentGroup.categoryTrends = currentGroup.categoryTrends || [];
        currentGroup.categoryTrends.push(...proj.categoryTrends);
      }
    }
  }

  if (currentGroup) {
    aggregated.push(currentGroup);
  }

  return aggregated;
}

function getPeriodKey(date: Date, granularity: ForecastGranularity): string {
  if (granularity === 'weekly') {
    const weekStart = new Date(date);
    weekStart.setDate(weekStart.getDate() - weekStart.getDay());
    return weekStart.toISOString().split('T')[0];
  } else {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
  }
}

function getPeriodStartDate(date: Date, granularity: ForecastGranularity): Date {
  if (granularity === 'weekly') {
    const weekStart = new Date(date);
    weekStart.setDate(weekStart.getDate() - weekStart.getDay());
    weekStart.setHours(0, 0, 0, 0);
    return weekStart;
  } else {
    return new Date(date.getFullYear(), date.getMonth(), 1);
  }
}

/**
 * Project the historical variable baseline (non-recurring spending and
 * income) forward as periodic entries.
 *
 * One entry per category per period, where the period follows the forecast
 * granularity (daily / weekly / monthly). Each entry covers the days since
 * the previous point, so the projected total equals dailyRate * forecastDays.
 */
export function projectBaselineFlows(
  baseline: SpendingBaseline,
  categoryNames: Map<string, string>,
  startDate: Date,
  forecastDays: number,
  granularity: ForecastGranularity
): EnhancedProjectedTransaction[] {
  const result: EnhancedProjectedTransaction[] = [];
  if (baseline.categories.length === 0 || forecastDays <= 0) return result;

  const endDate = new Date(startDate);
  endDate.setDate(endDate.getDate() + forecastDays);

  const windowLabel = baseline.effectiveDays >= 28
    ? `avg. of last ${Math.round(baseline.effectiveDays / 30)} mo`
    : `avg. of last ${baseline.effectiveDays} days`;

  let prev = new Date(startDate);
  for (let period = 1; prev < endDate; period++) {
    let next = new Date(startDate);
    if (granularity === 'daily') next.setDate(next.getDate() + period);
    else if (granularity === 'weekly') next.setDate(next.getDate() + 7 * period);
    else next = addMonthsClamped(startDate, period);
    if (next > endDate) next = new Date(endDate);

    const days = Math.round((next.getTime() - prev.getTime()) / DAY_MS);
    const monthsInFuture = (next.getTime() - startDate.getTime()) / (30 * DAY_MS);
    const confidence = calculateConfidenceDecay(monthsInFuture, baseline.baseConfidence);

    for (const cat of baseline.categories) {
      const amount = cat.dailyAmount * days;
      if (amount <= 0) continue;
      const name = cat.categoryId
        ? categoryNames.get(cat.categoryId) ?? 'Other'
        : cat.direction === 'income' ? 'Other income' : 'Uncategorized spending';
      result.push({
        date: new Date(next),
        description: `${name} (${windowLabel})`,
        amount: cat.direction === 'income' ? amount : -amount,
        categoryId: cat.categoryId,
        source: 'trend',
        confidence,
      });
    }
    prev = next;
  }
  return result;
}

function resolveSpendingModel(options: ExtendedForecastOptions): SpendingModel {
  if (options.spendingModel) return options.spendingModel;
  return options.includeCategoryTrends ? 'trends' : 'recurring';
}

/**
 * Cash flow forecast for one or more accounts (combined balance).
 *
 * Recurring items are scoped to the given accounts (items without an account
 * are counted once), and history-based models only look at those accounts'
 * transactions, so a single-account forecast isn't charged for spending that
 * happens on a different card.
 */
export function forecastCashFlowForAccounts(
  accounts: Account[],
  recurringItems: RecurringItem[],
  transactions: Transaction[],
  categories: Category[],
  options: ExtendedForecastOptions,
  lowBalanceThreshold: number = 50000,
  amountFor?: RecurringAmountFn,
  extras?: ForecastExtras
): EnhancedCashFlowForecast {
  const { forecastDays, granularity: requestedGranularity } = options;
  const spendingModel = resolveSpendingModel(options);
  const usesVariableFlow = spendingModel !== 'recurring';

  const accountIds = new Set(accounts.map(a => a.id));
  const startingBalance = accounts.reduce((sum, a) => sum + (a.balance || 0), 0);
  // Negative balances are normal for credit-only views
  const checkBalanceWarnings = accounts.some(a => a.type !== 'credit');

  const startDate = new Date();
  startDate.setHours(0, 0, 0, 0);
  const endDate = new Date(startDate);
  endDate.setDate(endDate.getDate() + forecastDays);

  const granularity = requestedGranularity || selectGranularity(forecastDays);

  const scopedRecurring = recurringItems.filter(
    item => (item.accountId == null || accountIds.has(item.accountId)) && !extras?.excludeRecurringItemIds?.has(item.id)
  );
  const recurringTxs = projectRecurringItems(scopedRecurring, startDate, endDate, amountFor);
  const extraTxs = (extras?.flows ?? []).filter(f => f.date >= startDate && f.date <= endDate);

  let variableTxs: EnhancedProjectedTransaction[] = [];
  let baseline: SpendingBaseline | null = null;

  // A single account's balance is moved by its transfers too (savings sweeps,
  // card payoffs); in combined views they net out / are counted on the card.
  const includeTransfers = spendingModel === 'historical' && accounts.length === 1;

  if (spendingModel === 'trends') {
    const scopedTransactions = transactions.filter(
      t => accountIds.has(t.accountId) && !t.isInternalTransfer && !t.isHidden
    );
    const categoryForecasts = forecastAllCategoriesLongTerm(
      scopedTransactions,
      categories,
      scopedRecurring,
      { ...options, granularity }
    );
    variableTxs = mergeRecurringAndTrends([], categoryForecasts, granularity);
  } else if (spendingModel === 'historical') {
    const scopedTransactions = transactions.filter(t => accountIds.has(t.accountId));
    baseline = calculateSpendingBaseline(scopedTransactions, scopedRecurring, {
      lookbackDays: options.lookbackDays,
      includeInternalTransfers: includeTransfers,
      categoryTypes: Object.fromEntries(categories.map(c => [c.id, c.type])),
      amountFor,
      excludeTransactionIds: extras?.excludeTransactionIds,
    });
    const categoryNames = new Map(categories.map(c => [c.id, c.name]));
    variableTxs = projectBaselineFlows(baseline, categoryNames, startDate, forecastDays, granularity);
  }

  const allTransactions = [...recurringTxs, ...extraTxs, ...variableTxs].sort(
    (a, b) => a.date.getTime() - b.date.getTime()
  );

  // Group transactions by date
  const transactionsByDate = new Map<string, EnhancedProjectedTransaction[]>();
  for (const tx of allTransactions) {
    const dateKey = tx.date.toISOString().split('T')[0];
    let bucket = transactionsByDate.get(dateKey);
    if (!bucket) {
      bucket = [];
      transactionsByDate.set(dateKey, bucket);
    }
    bucket.push(tx);
  }

  const projections: EnhancedBalanceProjection[] = [];
  const warnings: EnhancedCashFlowForecast['warnings'] = [];

  let currentBalance = startingBalance;
  let currentBalanceLower = startingBalance;
  let currentBalanceUpper = startingBalance;

  let totalRecurringIncome = 0;
  let totalRecurringExpenses = 0;
  let totalTrendExpenses = 0;
  let totalVariableIncome = 0;
  // Confidence is averaged over days that carry estimated (non-recurring) flow;
  // days with only scheduled items would otherwise inflate it.
  let totalConfidence = 0;
  let confidenceDays = 0;
  let uncertaintyWarned = false;
  let lowestBalance = startingBalance;
  let lowestBalanceDate: Date | null = null;

  for (let d = 0; d <= forecastDays; d++) {
    const date = new Date(startDate);
    date.setDate(date.getDate() + d);
    const dateKey = date.toISOString().split('T')[0];

    const dayTransactions = transactionsByDate.get(dateKey) || [];

    let dayRecurringTotal = 0;
    let dayTrendTotal = 0;
    const dayConfidences: number[] = [];
    const categoryTrends: CategoryTrendProjection[] = [];

    for (const tx of dayTransactions) {
      currentBalance += tx.amount;

      if (tx.source === 'recurring') {
        if (tx.amount > 0) totalRecurringIncome += tx.amount;
        else totalRecurringExpenses += -tx.amount;
        dayRecurringTotal += tx.amount;
        currentBalanceLower += tx.amount;
        currentBalanceUpper += tx.amount;
      } else {
        if (tx.amount > 0) totalVariableIncome += tx.amount;
        else totalTrendExpenses += -tx.amount;
        dayTrendTotal += tx.amount;

        const confidence = tx.confidence ?? 0.5;
        const errorMargin = Math.abs(tx.amount) * (1 - confidence) * 0.3;
        currentBalanceLower += tx.amount - errorMargin;
        currentBalanceUpper += tx.amount + errorMargin;
        dayConfidences.push(confidence);

        if (tx.categoryId && tx.amount < 0) {
          categoryTrends.push({
            date,
            categoryId: tx.categoryId,
            projectedAmount: -tx.amount,
            confidence,
            confidenceLower: Math.max(0, -tx.amount - errorMargin),
            confidenceUpper: -tx.amount + errorMargin,
            source: 'trend',
          });
        }
      }
    }

    const dayConfidence = dayConfidences.length > 0
      ? dayConfidences.reduce((a, b) => a + b, 0) / dayConfidences.length
      : 1.0;
    if (dayConfidences.length > 0) {
      totalConfidence += dayConfidence;
      confidenceDays++;
    }

    if (currentBalance < lowestBalance) {
      lowestBalance = currentBalance;
      lowestBalanceDate = new Date(date);
    }

    projections.push({
      date: new Date(date),
      balance: currentBalance,
      balanceLower: currentBalanceLower,
      balanceUpper: currentBalanceUpper,
      confidence: dayConfidence,
      recurringTotal: dayRecurringTotal,
      trendTotal: dayTrendTotal,
      transactions: dayTransactions,
      categoryTrends: categoryTrends.length > 0 ? categoryTrends : undefined,
    });

    if (checkBalanceWarnings) {
      if (currentBalance < 0) {
        warnings.push({
          type: 'negative_balance',
          date: new Date(date),
          balance: currentBalance,
          message: `Balance will be negative ($${(currentBalance / 100).toFixed(2)}) on ${date.toLocaleDateString()}`,
        });
      } else if (currentBalance < lowBalanceThreshold) {
        warnings.push({
          type: 'low_balance',
          date: new Date(date),
          balance: currentBalance,
          message: `Low balance ($${(currentBalance / 100).toFixed(2)}) on ${date.toLocaleDateString()}`,
        });
      }
    }

    // Raised once, at the point the estimate becomes unreliable
    if (usesVariableFlow && !uncertaintyWarned && dayConfidences.length > 0 && dayConfidence < HIGH_UNCERTAINTY_THRESHOLD) {
      uncertaintyWarned = true;
      warnings.push({
        type: 'high_uncertainty',
        date: new Date(date),
        balance: currentBalance,
        message: `Forecast confidence drops below ${HIGH_UNCERTAINTY_THRESHOLD * 100}% from ${date.toLocaleDateString()} onward`,
      });
    }
  }

  const finalProjections = aggregateByGranularity(projections, granularity);
  const avgConfidence = confidenceDays > 0 ? totalConfidence / confidenceDays : 1.0;
  const endingProjection = finalProjections[finalProjections.length - 1];

  return {
    accountId: accounts.length === 1 ? accounts[0].id : 'all',
    accountIds: accounts.map(a => a.id),
    startingBalance,
    forecastDays,
    granularity,
    includedCategoryTrends: usesVariableFlow,
    spendingModel,
    projections: finalProjections,
    warnings,
    summary: {
      endingBalance: endingProjection?.balance ?? startingBalance,
      endingBalanceLower: endingProjection?.balanceLower ?? startingBalance,
      endingBalanceUpper: endingProjection?.balanceUpper ?? startingBalance,
      totalRecurringIncome,
      totalRecurringExpenses,
      totalTrendExpenses,
      totalVariableIncome,
      averageConfidence: avgConfidence,
      lowestBalance,
      lowestBalanceDate,
    },
    baseline: baseline
      ? {
          lookbackDays: baseline.lookbackDays,
          effectiveDays: baseline.effectiveDays,
          actualIncome: baseline.actualIncome,
          actualExpenses: baseline.actualExpenses,
          expectedRecurringIncome: baseline.expectedRecurringIncome,
          expectedRecurringExpenses: baseline.expectedRecurringExpenses,
          variableIncomeDaily: baseline.variableIncomeDaily,
          variableExpenseDaily: baseline.variableExpenseDaily,
          hasSufficientHistory: baseline.hasSufficientHistory,
          includesTransfers: includeTransfers,
        }
      : undefined,
  };
}

/**
 * Enhanced cash flow forecast for a single account.
 * Kept for API compatibility; see forecastCashFlowForAccounts.
 */
export function forecastCashFlowEnhanced(
  account: Account,
  recurringItems: RecurringItem[],
  transactions: Transaction[],
  categories: Category[],
  options: ExtendedForecastOptions,
  lowBalanceThreshold: number = 50000
): EnhancedCashFlowForecast {
  return forecastCashFlowForAccounts(
    [account], recurringItems, transactions, categories, options, lowBalanceThreshold
  );
}

// Legacy class-based API for backward compatibility with desktop app
export class CashFlowEngine {
  private getAccountById: (id: string) => Account | null;
  private getRecurringTransactionsByAccount: (accountId: string) => RecurringTransaction[];

  constructor(dataSource: {
    getAccountById: (id: string) => Account | null;
    getRecurringTransactionsByAccount: (accountId: string) => RecurringTransaction[];
  }) {
    this.getAccountById = dataSource.getAccountById;
    this.getRecurringTransactionsByAccount = dataSource.getRecurringTransactionsByAccount;
  }

  calculateNextOccurrence(currentDate: Date, frequency: RecurringFrequency): Date {
    return calculateNextOccurrence(currentDate, frequency);
  }

  projectRecurringTransactions(
    accountId: string,
    startDate: Date,
    endDate: Date
  ): ProjectedTransaction[] {
    const recurringTxs = this.getRecurringTransactionsByAccount(accountId);
    return projectRecurringTransactions(recurringTxs, startDate, endDate);
  }

  forecastCashFlow(accountId: string, startDate: Date, endDate: Date): CashFlowForecast {
    const account = this.getAccountById(accountId);
    if (!account) {
      throw new Error(`Account ${accountId} not found`);
    }

    const recurringTxs = this.getRecurringTransactionsByAccount(accountId);
    return forecastCashFlow(account, recurringTxs, startDate, endDate);
  }
}

/**
 * Enhanced CashFlowEngine with category trend support
 */
export class EnhancedCashFlowEngine {
  constructor(private deps: EnhancedCashFlowDependencies) {}

  calculateNextOccurrence(currentDate: Date, frequency: RecurringFrequency): Date {
    return calculateNextOccurrence(currentDate, frequency);
  }

  projectRecurringItems(
    accountId: string,
    startDate: Date,
    endDate: Date
  ): EnhancedProjectedTransaction[] {
    const items = this.deps.getRecurringItems().filter(
      item => item.accountId === accountId || item.accountId === null
    );
    return projectRecurringItems(items, startDate, endDate);
  }

  forecastCashFlow(accountId: string, startDate: Date, endDate: Date): CashFlowForecast {
    const account = this.deps.getAccountById(accountId);
    if (!account) {
      throw new Error(`Account ${accountId} not found`);
    }

    const recurringTxs = this.deps.getRecurringTransactionsByAccount(accountId);
    return forecastCashFlow(account, recurringTxs, startDate, endDate);
  }

  /**
   * @param accountId A single account id, or an array of ids to forecast
   *   their combined balance.
   */
  forecastCashFlowEnhanced(
    accountId: string | string[],
    options: ExtendedForecastOptions,
    lowBalanceThreshold?: number
  ): EnhancedCashFlowForecast {
    const ids = Array.isArray(accountId) ? accountId : [accountId];
    if (ids.length === 0) {
      throw new Error('At least one account is required');
    }
    const accounts = ids.map(id => {
      const account = this.deps.getAccountById(id);
      if (!account) {
        throw new Error(`Account ${id} not found`);
      }
      return account;
    });

    return forecastCashFlowForAccounts(
      accounts,
      this.deps.getRecurringItems(),
      this.deps.getTransactions(),
      this.deps.getCategories(),
      options,
      lowBalanceThreshold,
      this.deps.getRecurringAmountFn?.(),
      this.deps.getForecastExtras?.(ids, new Date(), new Date(Date.now() + (options.forecastDays + 1) * 86400000))
    );
  }

  selectGranularity(forecastDays: number): ForecastGranularity {
    return selectGranularity(forecastDays);
  }
}

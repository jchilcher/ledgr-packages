/**
 * Spending Baseline Engine
 *
 * Measures what actually happened in the user's accounts over a recent
 * look-back window (e.g. the last 30 / 90 / 180 days) and separates it into:
 *
 *   - flow that is already explained by active recurring items, and
 *   - "variable" flow: everything else (groceries, dining, gas, shopping,
 *     uncategorized card swipes, side income, ...).
 *
 * The variable portion is returned as a daily rate that cash-flow forecasts
 * can project forward on top of recurring items, so the forecast reflects
 * real spending habits instead of only scheduled bills and paychecks.
 *
 * Design notes:
 *   - Subtraction of recurring flow is done at the aggregate level per
 *     direction (income / expense). That keeps the projected total equal to
 *     max(actual, recurring) even when a bill's transactions are filed under a
 *     different category than its recurring item (or are uncategorized).
 *     Category-level residuals are only used to apportion that total.
 *   - Recurring flow is subtracted at its average rate for daily..monthly
 *     items, so bills that post a few days late don't leak into "variable"
 *     at window edges. Quarterly/yearly items use their schedule.
 *   - Expenses use the mean over the window: every dollar spent counts.
 *   - Variable income uses a conservative typical ~30-day slice (lower of
 *     median and best-month-dropped mean) over at least ~90
 *     days, so a one-off windfall (tax refund, selling a couch) does not make
 *     the forecast optimistic, even with a one-month look-back.
 *   - Refunds in expense categories reduce spending instead of counting as income.
 *   - Today's (partial) transactions are excluded from the window.
 */

import { RecurringItem, Transaction, RecurringFrequency } from '../types';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOOKBACK_DAYS = 90;
const DEFAULT_MIN_HISTORY_DAYS = 14;
const SLICE_DAYS = 30;

export type BaselineDirection = 'income' | 'expense';

export interface SpendingBaselineOptions {
  /** Days of history to measure. Default 90. */
  lookbackDays?: number;
  /** Reference "today". Default: now. */
  asOf?: Date;
  /**
   * Lower bound for the effective window when history is short, so a few
   * days of data are not extrapolated wildly. Default 14.
   */
  minHistoryDays?: number;
  /**
   * Category id -> type. Positive amounts in 'expense' categories are treated
   * as refunds (reducing that category's spending) rather than income.
   */
  categoryTypes?: Record<string, 'income' | 'expense' | string>;
  /**
   * Count internal transfers as real flow. Use when forecasting a single
   * account: money moved to savings or used to pay a card still leaves it.
   * Default false (for combined views, transfers between accounts net out and
   * card spending is already counted on the card).
   */
  includeInternalTransfers?: boolean;
  /**
   * Per-occurrence amount for variable bills, so a seasonal bill's expected
   * cost in a past window matches what it really was. Default: item.amount.
   */
  amountFor?: (item: RecurringItem, date: Date) => number;
  /**
   * Transactions projected some other way (e.g. stock-plan deposits), left
   * out so they aren't also counted as everyday income or spending.
   */
  excludeTransactionIds?: Set<string>;
}

export interface BaselineCategory {
  /** null = uncategorized */
  categoryId: string | null;
  direction: BaselineDirection;
  /** Actual flow observed in the window (positive magnitude, cents). */
  actualTotal: number;
  /** Flow expected from recurring items in the window (positive magnitude). */
  recurringTotal: number;
  /** Projected variable flow per day (positive magnitude, cents). */
  dailyAmount: number;
}

export interface SpendingBaseline {
  lookbackDays: number;
  /** Days actually measured (shorter than lookbackDays when history is short). */
  effectiveDays: number;
  windowStart: Date;
  windowEnd: Date;
  /** Totals within the window (positive magnitudes, cents). */
  actualIncome: number;
  actualExpenses: number;
  expectedRecurringIncome: number;
  expectedRecurringExpenses: number;
  /** Projected variable flow per day (positive magnitudes, cents). */
  variableIncomeDaily: number;
  variableExpenseDaily: number;
  categories: BaselineCategory[];
  /** Coefficient of variation of variable spending across ~30-day slices (0 = steady). */
  variability: number;
  /** 0..1 confidence in the baseline itself (before decay over the horizon). */
  baseConfidence: number;
  /** False when less than ~4 weeks of history were available. */
  hasSufficientHistory: boolean;
}

/** Days in the month containing (year, month) — month is 0-based, UTC. */
function daysInUTCMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/**
 * Add `n` recurring intervals to an anchor date (n may be negative).
 *
 * Month-based frequencies clamp to the end of the month instead of
 * overflowing (Jan 31 + 1 month = Feb 28/29, not Mar 3), and because the
 * offset is always computed from the original anchor, a bill due on the 31st
 * stays on the last day of each month rather than drifting earlier.
 */
export function addRecurringInterval(anchor: Date, frequency: RecurringFrequency, n: number): Date {
  const result = new Date(anchor.getTime());
  switch (frequency) {
    case 'daily':
      result.setUTCDate(result.getUTCDate() + n);
      return result;
    case 'weekly':
      result.setUTCDate(result.getUTCDate() + 7 * n);
      return result;
    case 'biweekly':
      result.setUTCDate(result.getUTCDate() + 14 * n);
      return result;
    case 'monthly':
    case 'quarterly':
    case 'yearly': {
      const months = frequency === 'monthly' ? n : frequency === 'quarterly' ? 3 * n : 12 * n;
      const day = anchor.getUTCDate();
      const totalMonths = anchor.getUTCFullYear() * 12 + anchor.getUTCMonth() + months;
      const year = Math.floor(totalMonths / 12);
      const month = totalMonths - year * 12;
      result.setUTCDate(1);
      result.setUTCFullYear(year, month, Math.min(day, daysInUTCMonth(year, month)));
      return result;
    }
    default:
      return result;
  }
}

/**
 * Dates on which a recurring item would have occurred in [start, end).
 * Walks backwards from nextOccurrence (the app's authoritative schedule anchor).
 */
export function recurringOccurrencesInWindow(item: RecurringItem, start: Date, end: Date): Date[] {
  const anchor = new Date(item.nextOccurrence);
  if (isNaN(anchor.getTime())) return [];
  const itemStart = item.startDate ? new Date(item.startDate) : null;
  const itemEnd = item.endDate ? new Date(item.endDate) : null;

  const dates: Date[] = [];
  // Hard cap guards against pathological data (e.g. daily item anchored years ahead).
  for (let k = 0; k < 5000; k++) {
    const occ = addRecurringInterval(anchor, item.frequency, -k);
    if (occ < start) break;
    if (itemStart && occ < itemStart) break;
    if (occ >= end) continue;
    if (itemEnd && occ > itemEnd) continue;
    dates.push(occ);
  }
  return dates;
}

function startOfLocalDay(d: Date): Date {
  const r = new Date(d);
  r.setHours(0, 0, 0, 0);
  return r;
}

/**
 * Conservative "typical month" for irregular income: the lower of the median
 * and the mean with the best month dropped. With few slices a plain median can
 * land on a single good month; with fewer than 3 slices, use the worst one.
 */
function typicalIncomeRate(rates: number[]): number {
  if (rates.length === 0) return 0;
  if (rates.length < 3) return Math.min(...rates);
  const sorted = [...rates].sort((a, b) => a - b);
  const trimmed = sorted.slice(0, -1);
  const trimmedMean = trimmed.reduce((a, b) => a + b, 0) / trimmed.length;
  return Math.min(median(sorted), trimmedMean);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const UNCATEGORIZED_KEY = '\u0000uncategorized';
const MIN_INCOME_WINDOW_DAYS = 90;
/** Bills typically post a few days after their scheduled date. */
const POSTING_LAG_DAYS = 5;
const AVG_MONTH_DAYS = 365.25 / 12;
const RESIDUAL_NOISE_RATIO = 0.03;

const RATE_PERIOD_DAYS: Partial<Record<RecurringFrequency, number>> = {
  daily: 1,
  weekly: 7,
  biweekly: 14,
  monthly: AVG_MONTH_DAYS,
};

interface ScopedTx {
  date: Date;
  /** Signed: >0 inflow, <0 outflow (refunds in expense categories stay positive here). */
  amount: number;
  categoryId: string | null;
  direction: BaselineDirection;
  description: string;
}

function normalizeTokens(s: string): Set<string> {
  return new Set(
    s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(t => t.length >= 4 && !/^\d+$/.test(t))
  );
}

/** Does the history contain payments that look like this recurring item? */
function hasPaymentEvidence(item: RecurringItem, txs: ScopedTx[]): boolean {
  const target = Math.abs(item.amount);
  const tolerance = Math.max(500, target * 0.1);
  const tokens = normalizeTokens(item.description);
  return txs.some(tx => {
    if (Math.sign(tx.amount) !== Math.sign(item.amount)) return false;
    if (Math.abs(Math.abs(tx.amount) - target) <= tolerance) return true;
    for (const t of normalizeTokens(tx.description)) if (tokens.has(t)) return true;
    return false;
  });
}

interface WindowMeasure {
  days: number;
  start: Date;
  sliceDays: number;
  slices: Array<{ actualIncome: number; actualExpenses: number; recIncome: number; recExpenses: number }>;
  /** key -> per-slice actual (positive magnitude in the entry's direction; may go negative from refunds) */
  categoryActual: Map<string, { categoryId: string | null; direction: BaselineDirection; perSlice: number[] }>;
  /** key -> expected recurring total in window */
  categoryRecurring: Map<string, number>;
}

const catKey = (direction: BaselineDirection, categoryId: string | null) =>
  `${direction}:${categoryId ?? UNCATEGORIZED_KEY}`;

/**
 * Actual vs. recurring-explained flow over [end - days, end), split into ~30-day slices.
 *
 * Expected recurring flow is rate-based for frequent schedules (a monthly bill
 * over 90 days = 2.96 payments), which is robust to payments posting a few days
 * after their scheduled date. Quarterly/yearly items use their actual schedule
 * (with a posting-lag allowance) because a rate would smear one big payment.
 */
function measureWindow(
  txs: ScopedTx[],
  items: RecurringItem[],
  evidence: Map<string, boolean>,
  end: Date,
  days: number,
  amountFor?: (item: RecurringItem, date: Date) => number
): WindowMeasure {
  const start = new Date(end.getTime() - days * DAY_MS);
  const sliceCount = Math.max(1, Math.round(days / SLICE_DAYS));
  const sliceDays = days / sliceCount;
  const sliceMs = sliceDays * DAY_MS;
  const sliceOf = (t: number) =>
    Math.min(sliceCount - 1, Math.max(0, Math.floor((t - start.getTime()) / sliceMs)));

  const slices = Array.from({ length: sliceCount }, () => ({
    actualIncome: 0, actualExpenses: 0, recIncome: 0, recExpenses: 0,
  }));
  const categoryActual: WindowMeasure['categoryActual'] = new Map();
  const categoryRecurring = new Map<string, number>();

  for (const tx of txs) {
    if (tx.date < start || tx.date >= end) continue;
    const s = sliceOf(tx.date.getTime());
    // Expense-direction magnitude: spending is positive, refunds negative
    const magnitude = tx.direction === 'income' ? tx.amount : -tx.amount;
    if (tx.direction === 'income') slices[s].actualIncome += magnitude;
    else slices[s].actualExpenses += magnitude;
    const key = catKey(tx.direction, tx.categoryId);
    let entry = categoryActual.get(key);
    if (!entry) {
      entry = { categoryId: tx.categoryId, direction: tx.direction, perSlice: new Array(sliceCount).fill(0) };
      categoryActual.set(key, entry);
    }
    entry.perSlice[s] += magnitude;
  }

  for (const item of items) {
    const direction: BaselineDirection = item.amount > 0 ? 'income' : 'expense';
    const amt = Math.abs(item.amount);
    const itemEnd = item.endDate ? new Date(item.endDate).getTime() : Infinity;
    // Respect startDate only when the history shows no sign of this bill:
    // users often add recurring items long after they started paying them.
    const itemStartRaw = item.startDate ? new Date(item.startDate).getTime() : -Infinity;
    const itemStart = evidence.get(item.id) ? -Infinity : itemStartRaw;
    let total = 0;

    const period = RATE_PERIOD_DAYS[item.frequency];
    if (period) {
      for (let i = 0; i < sliceCount; i++) {
        const sStart = start.getTime() + i * sliceMs;
        const sEnd = sStart + sliceMs;
        const overlap = Math.max(0, Math.min(sEnd, itemEnd) - Math.max(sStart, itemStart)) / DAY_MS;
        const sliceAmt = amountFor ? Math.abs(amountFor(item, new Date((sStart + sEnd) / 2))) : amt;
        const expected = (sliceAmt * overlap) / period;
        if (direction === 'income') slices[i].recIncome += expected;
        else slices[i].recExpenses += expected;
        total += expected;
      }
    } else {
      const lagMs = POSTING_LAG_DAYS * DAY_MS;
      const occurrences = recurringOccurrencesInWindow(
        { ...item, startDate: itemStart === -Infinity ? (null as unknown as Date) : item.startDate },
        new Date(start.getTime() - lagMs),
        new Date(end.getTime() - lagMs)
      );
      for (const occ of occurrences) {
        const s = sliceOf(occ.getTime() + lagMs);
        const occAmt = amountFor ? Math.abs(amountFor(item, occ)) : amt;
        if (direction === 'income') slices[s].recIncome += occAmt;
        else slices[s].recExpenses += occAmt;
        total += occAmt;
      }
    }
    const key = catKey(direction, item.categoryId ?? null);
    categoryRecurring.set(key, (categoryRecurring.get(key) ?? 0) + total);
  }

  return { days, start, sliceDays, slices, categoryActual, categoryRecurring };
}

/**
 * Calculate the variable (non-recurring) spending/income baseline.
 *
 * @param transactions Transactions already scoped to the accounts being
 *   forecast. Internal transfers and hidden transactions are ignored here as
 *   a safety net.
 * @param recurringItems Recurring items scoped to the same accounts. Only
 *   active items are subtracted, matching what the forecast projects.
 */
export function calculateSpendingBaseline(
  transactions: Transaction[],
  recurringItems: RecurringItem[],
  options: SpendingBaselineOptions = {}
): SpendingBaseline {
  const lookbackDays = Math.max(1, Math.round(options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS));
  const minHistoryDays = Math.min(lookbackDays, options.minHistoryDays ?? DEFAULT_MIN_HISTORY_DAYS);
  const windowEnd = startOfLocalDay(options.asOf ?? new Date());
  const categoryTypes = options.categoryTypes ?? {};

  // Scope + classify once
  const txs: ScopedTx[] = [];
  let earliest: Date | null = null;
  for (const tx of transactions) {
    if (tx.isHidden || !tx.amount) continue;
    if (tx.isInternalTransfer && !options.includeInternalTransfers) continue;
    if (options.excludeTransactionIds?.has(tx.id)) continue;
    const date = new Date(tx.date);
    if (isNaN(date.getTime()) || date >= windowEnd) continue;
    if (!earliest || date < earliest) earliest = date;
    const categoryId = tx.categoryId ?? null;
    // A positive amount in an expense category is a refund: it reduces spending
    const direction: BaselineDirection =
      tx.amount < 0 || (categoryId && categoryTypes[categoryId] === 'expense') ? 'expense' : 'income';
    txs.push({ date, amount: tx.amount, categoryId, direction, description: tx.description ?? '' });
  }

  const historyDays = earliest
    ? Math.ceil((windowEnd.getTime() - startOfLocalDay(earliest).getTime()) / DAY_MS)
    : 0;
  const effectiveDays = Math.max(minHistoryDays, Math.min(lookbackDays, historyDays));
  // Income always looks back at least ~3 months (history permitting), so a
  // single deposit in a short window isn't treated as monthly income.
  const incomeDays = Math.max(effectiveDays, Math.min(MIN_INCOME_WINDOW_DAYS, historyDays));

  const activeItems = recurringItems.filter(i => i.isActive && i.amount !== 0);
  const evidenceStart = new Date(windowEnd.getTime() - Math.max(effectiveDays, incomeDays) * DAY_MS);
  const recentTxs = txs.filter(t => t.date >= evidenceStart);
  const evidence = new Map(activeItems.map(i => [i.id, hasPaymentEvidence(i, recentTxs)]));

  const expenseWindow = measureWindow(txs, activeItems, evidence, windowEnd, effectiveDays, options.amountFor);
  const incomeWindow = incomeDays === effectiveDays
    ? expenseWindow
    : measureWindow(txs, activeItems, evidence, windowEnd, incomeDays, options.amountFor);

  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

  // ---- Expenses: mean over the selected window (every dollar spent counts)
  const actualExpenses = sum(expenseWindow.slices.map(s => s.actualExpenses));
  const expectedRecurringExpenses = sum(expenseWindow.slices.map(s => s.recExpenses));
  const variableExpenseDaily = Math.max(0, actualExpenses - expectedRecurringExpenses) / effectiveDays;

  // ---- Income: conservative typical ~30-day slice (one-off windfalls drop out)
  const incomeRates = incomeWindow.slices.map(s => (s.actualIncome - s.recIncome) / incomeWindow.sliceDays);
  const variableIncomeDaily = Math.max(0, typicalIncomeRate(incomeRates));
  const actualIncome = sum(expenseWindow.slices.map(s => s.actualIncome));
  const expectedRecurringIncome = sum(expenseWindow.slices.map(s => s.recIncome));

  // ---- Variability of variable spending across slices
  const sliceDays = expenseWindow.sliceDays;
  const expenseSliceRates = expenseWindow.slices.map(s => Math.max(0, s.actualExpenses - s.recExpenses) / sliceDays);
  let variability = 0;
  if (expenseSliceRates.length >= 2) {
    const mean = sum(expenseSliceRates) / expenseSliceRates.length;
    if (mean > 0) {
      const variance = sum(expenseSliceRates.map(v => (v - mean) ** 2)) / expenseSliceRates.length;
      variability = Math.sqrt(variance) / mean;
    }
  }

  const hasSufficientHistory = historyDays >= 28;
  const baseConfidence = hasSufficientHistory
    ? Math.min(0.9, Math.max(0.5, 0.9 - variability * 0.4))
    : 0.5;

  // ---- Apportion totals across categories (display + per-category projection)
  const categories: BaselineCategory[] = [];
  const apportion = (
    window: WindowMeasure,
    direction: BaselineDirection,
    total: number,
    weightOf: (perSlice: number[], recurring: number) => number
  ) => {
    const entries = [...window.categoryActual.entries()].filter(([, e]) => e.direction === direction);
    const raw = entries.map(([key, e]) => {
      const rec = window.categoryRecurring.get(key) ?? 0;
      const w = weightOf(e.perSlice, rec);
      // A residual within ~3% of a category's recurring amount is rate rounding
      // (e.g. 3 rent payments vs 2.96 expected), not real variable spending.
      return w > 0 && w > rec * RESIDUAL_NOISE_RATIO ? w : 0;
    });
    // Fall back to unfiltered weights so the total is never dropped
    const weights = sum(raw) > 0 || total === 0
      ? raw
      : entries.map(([key, e]) => Math.max(0, weightOf(e.perSlice, window.categoryRecurring.get(key) ?? 0)));
    const weightSum = sum(weights);
    entries.forEach(([key, e], i) => {
      categories.push({
        categoryId: e.categoryId,
        direction,
        actualTotal: sum(e.perSlice),
        recurringTotal: window.categoryRecurring.get(key) ?? 0,
        dailyAmount: weightSum > 0 ? (weights[i] / weightSum) * total : 0,
      });
    });
  };
  apportion(expenseWindow, 'expense', variableExpenseDaily, (perSlice, rec) => sum(perSlice) - rec);
  apportion(incomeWindow, 'income', variableIncomeDaily, (perSlice, rec) =>
    typicalIncomeRate(perSlice) - rec / perSlice.length);

  return {
    lookbackDays,
    effectiveDays,
    windowStart: expenseWindow.start,
    windowEnd,
    actualIncome,
    actualExpenses,
    expectedRecurringIncome,
    expectedRecurringExpenses,
    variableIncomeDaily,
    variableExpenseDaily,
    categories: categories
      .filter(c => c.dailyAmount > 0)
      .sort((a, b) => b.dailyAmount - a.dailyAmount),
    variability,
    baseConfidence,
    hasSufficientHistory,
  };
}

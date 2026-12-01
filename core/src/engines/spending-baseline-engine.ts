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
 *     Category-level residuals are only used to apportion that total for
 *     display.
 *   - Expenses use the mean over the window: every dollar spent counts.
 *   - Variable income uses the median of ~30-day slices, so a one-off
 *     windfall (tax refund, selling a couch) does not make the forecast
 *     optimistic.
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

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const UNCATEGORIZED_KEY = '\u0000uncategorized';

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
  const maxWindowStart = new Date(windowEnd.getTime() - lookbackDays * DAY_MS);

  // Relevant transactions inside the max window
  const relevant: Array<{ date: Date; amount: number; categoryId: string | null }> = [];
  let earliest: Date | null = null;
  for (const tx of transactions) {
    if (tx.isInternalTransfer || tx.isHidden || !tx.amount) continue;
    const date = new Date(tx.date);
    if (isNaN(date.getTime()) || date >= windowEnd) continue;
    // Track earliest overall to detect short history, even outside the window
    if (!earliest || date < earliest) earliest = date;
    if (date < maxWindowStart) continue;
    relevant.push({ date, amount: tx.amount, categoryId: tx.categoryId ?? null });
  }

  // Effective window: shrink when the user simply doesn't have that much history
  const historyDays = earliest
    ? Math.ceil((windowEnd.getTime() - startOfLocalDay(earliest).getTime()) / DAY_MS)
    : 0;
  const effectiveDays = Math.max(minHistoryDays, Math.min(lookbackDays, historyDays));
  const windowStart = new Date(windowEnd.getTime() - effectiveDays * DAY_MS);

  const activeItems = recurringItems.filter(i => i.isActive && i.amount !== 0);

  // Slices for robustness / variability
  const sliceCount = Math.max(1, Math.round(effectiveDays / SLICE_DAYS));
  const sliceMs = (effectiveDays * DAY_MS) / sliceCount;
  const sliceIndex = (d: Date) =>
    Math.min(sliceCount - 1, Math.max(0, Math.floor((d.getTime() - windowStart.getTime()) / sliceMs)));
  const slices = Array.from({ length: sliceCount }, () => ({
    actualIncome: 0, actualExpenses: 0, recIncome: 0, recExpenses: 0,
  }));

  const byCategory = new Map<string, BaselineCategory>();
  const catEntry = (categoryId: string | null, direction: BaselineDirection) => {
    const key = `${direction}:${categoryId ?? UNCATEGORIZED_KEY}`;
    let e = byCategory.get(key);
    if (!e) {
      e = { categoryId, direction, actualTotal: 0, recurringTotal: 0, dailyAmount: 0 };
      byCategory.set(key, e);
    }
    return e;
  };

  let actualIncome = 0;
  let actualExpenses = 0;
  for (const tx of relevant) {
    if (tx.date < windowStart) continue;
    const s = slices[sliceIndex(tx.date)];
    if (tx.amount > 0) {
      actualIncome += tx.amount;
      s.actualIncome += tx.amount;
      catEntry(tx.categoryId, 'income').actualTotal += tx.amount;
    } else {
      const amt = -tx.amount;
      actualExpenses += amt;
      s.actualExpenses += amt;
      catEntry(tx.categoryId, 'expense').actualTotal += amt;
    }
  }

  let expectedRecurringIncome = 0;
  let expectedRecurringExpenses = 0;
  for (const item of activeItems) {
    const occurrences = recurringOccurrencesInWindow(item, windowStart, windowEnd);
    if (occurrences.length === 0) continue;
    const amt = Math.abs(item.amount);
    const direction: BaselineDirection = item.amount > 0 ? 'income' : 'expense';
    for (const occ of occurrences) {
      const s = slices[sliceIndex(occ)];
      if (direction === 'income') {
        expectedRecurringIncome += amt;
        s.recIncome += amt;
      } else {
        expectedRecurringExpenses += amt;
        s.recExpenses += amt;
      }
    }
    catEntry(item.categoryId ?? null, direction).recurringTotal += amt * occurrences.length;
  }

  // Aggregate variable rates
  const variableExpenseDaily = actualExpenses > 0
    ? Math.max(0, actualExpenses - expectedRecurringExpenses) / effectiveDays
    : 0;
  const sliceDays = effectiveDays / sliceCount;
  const incomeSliceRates = slices.map(s => (s.actualIncome - s.recIncome) / sliceDays);
  const variableIncomeDaily = Math.max(0, median(incomeSliceRates));

  // Variability of variable spending across slices
  const expenseSliceRates = slices.map(s => Math.max(0, s.actualExpenses - s.recExpenses) / sliceDays);
  let variability = 0;
  if (sliceCount >= 2) {
    const mean = expenseSliceRates.reduce((a, b) => a + b, 0) / sliceCount;
    if (mean > 0) {
      const variance = expenseSliceRates.reduce((acc, v) => acc + (v - mean) ** 2, 0) / sliceCount;
      variability = Math.sqrt(variance) / mean;
    }
  }

  const hasSufficientHistory = historyDays >= 28;
  const baseConfidence = hasSufficientHistory
    ? Math.min(0.9, Math.max(0.4, 0.9 - variability * 0.5))
    : 0.5;

  // Apportion aggregate variable flow across categories by positive residual
  const categories = Array.from(byCategory.values());
  for (const direction of ['income', 'expense'] as const) {
    const total = direction === 'income' ? variableIncomeDaily : variableExpenseDaily;
    const entries = categories.filter(c => c.direction === direction);
    const residuals = entries.map(c => Math.max(0, c.actualTotal - c.recurringTotal));
    const sum = residuals.reduce((a, b) => a + b, 0);
    entries.forEach((c, i) => {
      c.dailyAmount = sum > 0 ? (residuals[i] / sum) * total : 0;
    });
  }

  return {
    lookbackDays,
    effectiveDays,
    windowStart,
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

import type { RecurringItem, Transaction } from '../types';
import { merchantKey } from '../merchant';

/**
 * Income from an employee stock plan: RSU vests and ESPP purchases that are
 * sold at the brokerage and transferred to the bank.
 *
 * It isn't a paycheck: each deposit depends on the share price, the ESPP
 * discount, and how many grants are vesting at once. Grants vest over several
 * years and a new one is awarded each year, so the quarterly amount grows
 * while grants overlap and steps down when an old grant finishes. The user
 * decides when to sell and transfer, so dates follow their habit.
 *
 * Without the grant details, the best predictor is the deposits themselves:
 * the same month a year earlier, scaled by how the last 12 months compare
 * with the 12 before (which captures stacking, price moves and grant sizes),
 * with a range from how much each month moved year over year.
 */

/** Brokerage / stock-plan transfers into a bank account */
export const EQUITY_SOURCE_PATTERN =
  /\b(MSPBNA|E\s?\*?\s?TRADE|ETRADE|MORGAN STANLEY|STOCK PLAN|EQUITY ?AWARD|SHAREWORKS|CARTA|COMPUTERSHARE|NETBENEFITS|SCHWAB EQUITY|SCHWAB STOCK)\b/i;

/**
 * The pattern stock deposits are found with: the built-in broker names plus
 * any words the user added (e.g. "FIDELITY" or their plan's name). Words are
 * matched as whole words, case-insensitively.
 */
export function buildEquityPattern(extraWords: string[] = []): RegExp {
  const words = extraWords.map(w => w.trim()).filter(w => w.length >= 2)
    .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'));
  if (!words.length) return EQUITY_SOURCE_PATTERN;
  // Lookarounds instead of \b so words ending in punctuation still match
  return new RegExp(`${EQUITY_SOURCE_PATTERN.source}|(?<![A-Za-z0-9])(?:${words.join('|')})(?![A-Za-z0-9])`, 'i');
}

export interface EquityDeposit {
  id: string;
  accountId: string;
  date: Date;
  /** Positive cents */
  amount: number;
}

export interface EquityExpected {
  /** Typical day this deposit arrives (you start the transfer) */
  date: Date;
  /** Positive cents */
  expected: number;
  low: number;
  high: number;
  /** Amount in the same month a year ago, for comparison (learned estimates) */
  lastYear: number;
  /** rsu = from the imported vesting schedule; learned = from past deposits (ESPP, other) */
  kind?: 'rsu' | 'espp' | 'learned';
  /** Shares vesting / left after the tax sell-off (rsu only) */
  shares?: number;
  netShares?: number;
}

export interface EquityIncomeSummary {
  source: string;
  /** Every source counted (keys), largest first */
  sources: string[];
  accountId: string;
  deposits: EquityDeposit[];
  /** Received in the last 12 months / the 12 before (positive cents; null if not enough history) */
  last12: number;
  prior12: number | null;
  /** last12 / prior12, clamped (1 = flat) */
  growth: number;
  /** Next 12 months of expected deposits */
  upcoming: EquityExpected[];
  expectedNext12: number;
  lowNext12: number;
  highNext12: number;
  /** Typical year-over-year change of a month's deposit (0..1) */
  spread: number;
  /** How the forecast would have done predicting the last 12 months (error of the yearly total), if measurable */
  backtestTotalError: number | null;
}

const DAY_MS = 86_400_000;
const monthIndex = (d: Date) => d.getFullYear() * 12 + d.getMonth();

/** Stock-plan deposits: incoming transfers from a brokerage, imported-twice copies collapsed */
export function findEquityDeposits(
  transactions: Array<Pick<Transaction, 'id' | 'accountId' | 'date' | 'amount' | 'description' | 'isHidden'>>,
  pattern: RegExp = EQUITY_SOURCE_PATTERN,
  excludeSources: string[] = []
): { source: string; sources: string[]; deposits: EquityDeposit[] } | null {
  const excluded = new Set(excludeSources.map(s => s.toLowerCase()));
  const bySource = new Map<string, EquityDeposit[]>();
  const labels = new Map<string, string>();
  for (const t of transactions) {
    if (t.isHidden || t.amount <= 0 || !pattern.test(t.description)) continue;
    const key = equitySourceKey(t.description);
    if (excluded.has(key)) continue;
    if (!labels.has(key)) labels.set(key, merchantKey(t.description) || t.description.toUpperCase());
    const list = bySource.get(key) ?? [];
    list.push({ id: t.id, accountId: t.accountId, date: new Date(t.date), amount: t.amount });
    bySource.set(key, list);
  }
  // Every source with a real history counts (RSUs and an ESPP can arrive
  // from different brokers); the one with the most deposits names the card
  const found: Array<{ source: string; deposits: EquityDeposit[] }> = [];
  for (const [source, list] of bySource) {
    const sorted = list.sort((a, b) => a.date.getTime() - b.date.getTime());
    const deduped: EquityDeposit[] = [];
    for (const d of sorted) {
      const prev = deduped[deduped.length - 1];
      if (prev && prev.amount === d.amount && d.date.getTime() - prev.date.getTime() < 5 * DAY_MS) continue;
      deduped.push(d);
    }
    if (deduped.length >= 4) found.push({ source, deposits: deduped });
  }
  if (!found.length) return null;
  found.sort((a, b) => b.deposits.length - a.deposits.length);
  return {
    source: labels.get(found[0].source) ?? found[0].source,
    sources: found.map(f => f.source),
    deposits: found.flatMap(f => f.deposits).sort((a, b) => a.date.getTime() - b.date.getTime()),
  };
}

/** Key a stock-deposit source is grouped (and excluded) by */
export function equitySourceKey(description: string): string {
  return (merchantKey(description) || description.toUpperCase()).toLowerCase();
}

function sumBetween(deposits: EquityDeposit[], start: Date, end: Date): number {
  let s = 0;
  for (const d of deposits) if (d.date >= start && d.date < end) s += d.amount;
  return s;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function forecastFrom(deposits: EquityDeposit[], asOf: Date, months: number) {
  const today = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate());
  const yearAgo = new Date(today.getFullYear() - 1, today.getMonth(), today.getDate());
  const twoYearsAgo = new Date(today.getFullYear() - 2, today.getMonth(), today.getDate());
  const prior = deposits.filter(d => d.date < today);
  const last12 = sumBetween(prior, yearAgo, today);
  const firstDate = prior[0]?.date;
  const prior12 = firstDate && firstDate <= new Date(twoYearsAgo.getTime() + 31 * DAY_MS) ? sumBetween(prior, twoYearsAgo, yearAgo) : null;
  const growth = prior12 && prior12 > 0 ? clamp(last12 / prior12, 0.7, 1.3) : 1;

  // Month-by-month totals
  const byMonth = new Map<number, { total: number; days: number[] }>();
  for (const d of prior) {
    const m = monthIndex(d.date);
    const e = byMonth.get(m) ?? { total: 0, days: [] };
    e.total += d.amount;
    e.days.push(d.date.getDate());
    byMonth.set(m, e);
  }

  // Typical year-over-year change of a month that had deposits both years
  const changes: number[] = [];
  for (const [m, e] of byMonth) {
    const prev = byMonth.get(m - 12);
    if (prev && prev.total > 0) changes.push(Math.abs(e.total - prev.total) / prev.total);
  }
  changes.sort((a, b) => a - b);
  const spread = clamp(changes.length ? changes[Math.floor(changes.length / 2)] : 0.3, 0.15, 0.5);

  const upcoming: EquityExpected[] = [];
  const startMonth = monthIndex(today);
  for (let k = 0; k < months; k++) {
    const m = startMonth + k;
    const lastYear = byMonth.get(m - 12);
    if (!lastYear || lastYear.total <= 0) continue;
    const days = [...lastYear.days].sort((a, b) => a - b);
    const day = days[Math.floor(days.length / 2)];
    const year = Math.floor(m / 12);
    const month = m - year * 12;
    const date = new Date(year, month, Math.min(day, new Date(year, month + 1, 0).getDate()));
    // This month's deposit may already be in (you transferred early)
    const already = byMonth.get(m)?.total ?? 0;
    const expected = Math.max(0, Math.round(lastYear.total * growth) - already);
    if (expected <= 0 || date < today) continue;
    upcoming.push({
      date,
      expected,
      low: Math.round(expected * (1 - spread)),
      high: Math.round(expected * (1 + spread)),
      lastYear: lastYear.total,
    });
  }
  return { last12, prior12, growth, spread, upcoming };
}

export function summarizeEquityIncome(
  transactions: Array<Pick<Transaction, 'id' | 'accountId' | 'date' | 'amount' | 'description' | 'isHidden'>>,
  options: { asOf?: Date; months?: number; pattern?: RegExp; excludeSources?: string[] } = {}
): EquityIncomeSummary | null {
  const found = findEquityDeposits(transactions, options.pattern, options.excludeSources);
  if (!found) return null;
  const asOf = options.asOf ?? new Date();
  const months = options.months ?? 12;
  const f = forecastFrom(found.deposits, asOf, months);

  // Honesty check: forecast the last 12 months from the data before them
  let backtestTotalError: number | null = null;
  const yearAgo = new Date(asOf.getFullYear() - 1, asOf.getMonth(), asOf.getDate());
  const before = found.deposits.filter(d => d.date < yearAgo);
  if (before.length >= 4 && before[0].date <= new Date(yearAgo.getFullYear() - 1, yearAgo.getMonth() + 1, yearAgo.getDate())) {
    const past = forecastFrom(before, yearAgo, 12);
    const predicted = past.upcoming.reduce((s, u) => s + u.expected, 0);
    const actual = sumBetween(found.deposits, yearAgo, asOf);
    if (actual > 0) backtestTotalError = Math.abs(predicted - actual) / actual;
  }

  const counts = new Map<string, number>();
  for (const d of found.deposits) counts.set(d.accountId, (counts.get(d.accountId) ?? 0) + 1);
  const accountId = [...counts].sort((a, b) => b[1] - a[1])[0][0];

  return {
    source: found.source,
    sources: found.sources,
    accountId,
    deposits: found.deposits,
    last12: f.last12,
    prior12: f.prior12,
    growth: f.growth,
    upcoming: f.upcoming,
    expectedNext12: f.upcoming.reduce((s, u) => s + u.expected, 0),
    lowNext12: f.upcoming.reduce((s, u) => s + u.low, 0),
    highNext12: f.upcoming.reduce((s, u) => s + u.high, 0),
    spread: f.spread,
    backtestTotalError,
  };
}

// ---------------------------------------------------------------------------
// ESPP purchases
// ---------------------------------------------------------------------------

/** Default ESPP discount (the most common plan design; each plan sets its own, up to 15%) */
export const ESPP_DISCOUNT = 0.15;

/** ESPP plan terms; every plan sets its own */
export interface EsppTerms {
  /** Discount off the purchase price, 0..0.15 (default 0.15) */
  discount: number;
  /** Price is the lower of the offering-start and purchase-date prices (default true) */
  lookback: boolean;
}

export const DEFAULT_ESPP_TERMS: EsppTerms = { discount: ESPP_DISCOUNT, lookback: true };

/** What each contributed dollar is worth when sold right after purchase, before tax (at least) */
export function esppReturnMultiple(discount: number): number {
  const d = Math.min(0.5, Math.max(0, discount));
  return 1 / (1 - d);
}

/** ESPP purchases are the largest stock-plan deposits; vests and small transfers fall below this share of the largest */
const ESPP_SIZE_SHARE = 0.6;

export interface EsppProjection {
  /** Months of the year purchases happen (0 = January) */
  purchaseMonths: number[];
  /** Past purchase deposits, newest last */
  purchases: EquityDeposit[];
  upcoming: EquityExpected[];
  /** contribution = from what you entered; recent = from your latest purchases */
  basis: 'contribution' | 'recent';
  /** Contributions per purchase period (positive cents): entered, or inferred */
  contributionPerPeriod: number;
  /** Share of each purchase sold to cover taxes, learned (0..1) */
  taxShare: number;
}

/**
 * Split stock-plan deposits into ESPP purchases (large deposits in the same
 * months each year, e.g. May and November) and everything else.
 */
export function splitEsppDeposits(deposits: EquityDeposit[], asOf: Date = new Date()): { purchases: EquityDeposit[]; other: EquityDeposit[]; purchaseMonths: number[] } {
  const recent = deposits.filter(d => d.date.getTime() >= asOf.getTime() - 2 * 365 * DAY_MS && d.date <= asOf);
  if (!recent.length) return { purchases: [], other: deposits, purchaseMonths: [] };
  const biggest = Math.max(...recent.map(d => d.amount));
  const yearsByMonth = new Map<number, Set<number>>();
  for (const d of recent) {
    if (d.amount < biggest * ESPP_SIZE_SHARE) continue;
    const s = yearsByMonth.get(d.date.getMonth()) ?? new Set<number>();
    s.add(d.date.getFullYear());
    yearsByMonth.set(d.date.getMonth(), s);
  }
  // A purchase month repeats across years
  const purchaseMonths = [...yearsByMonth].filter(([, years]) => years.size >= 2).map(([m]) => m).sort((a, b) => a - b);
  if (purchaseMonths.length === 0) return { purchases: [], other: deposits, purchaseMonths: [] };
  const isPurchase = (d: EquityDeposit) => purchaseMonths.includes(d.date.getMonth()) && d.amount >= biggest * ESPP_SIZE_SHARE;
  return { purchases: deposits.filter(isPurchase), other: deposits.filter(d => !isPurchase(d)), purchaseMonths };
}

/**
 * Next ESPP purchases. You buy at 85% of the lower of two prices, so each
 * purchase returns at least contributions / 0.85 before taxes, more if the
 * stock rose during the period. Contributions follow your current pay, so the
 * estimate starts from your contributions (or your latest purchases), never
 * from the same month a year earlier.
 *
 * @param contributionPerPeriod contributions per purchase period in cents, if known
 */
export function projectEsppPurchases(
  deposits: EquityDeposit[],
  options: { asOf?: Date; contributionPerPeriod?: number | null; months?: number; terms?: Partial<EsppTerms> } = {}
): EsppProjection | null {
  const terms = { ...DEFAULT_ESPP_TERMS, ...(options.terms ?? {}) };
  const asOf = options.asOf ?? new Date();
  const { purchases, purchaseMonths } = splitEsppDeposits(deposits, asOf);
  const past = purchases.filter(p => p.date <= asOf).sort((a, b) => a.date.getTime() - b.date.getTime());
  if (past.length < 2 || purchaseMonths.length === 0) return null;

  const floorMultiple = esppReturnMultiple(terms.discount);
  const lastTwo = past.slice(-2).map(p => p.amount);
  const entered = options.contributionPerPeriod && options.contributionPerPeriod > 0 ? options.contributionPerPeriod : null;

  // Tax share: with contributions known, the lowest recent payout vs the
  // pre-tax floor shows what the tax sale takes (a flat-price period)
  let taxShare = 0;
  if (entered) {
    const ratios = past.slice(-3).map(p => p.amount / (entered * floorMultiple));
    taxShare = clamp(1 - Math.min(...ratios), 0, 0.45);
  }
  const contributionPerPeriod = entered ?? Math.round(Math.min(...lastTwo) / floorMultiple);
  const expectedPerPurchase = entered
    ? Math.round(entered * floorMultiple * (1 - taxShare))
    : Math.min(...lastTwo);

  const dayOf = (month: number) => {
    const days = past.filter(p => p.date.getMonth() === month).map(p => p.date.getDate()).sort((a, b) => a - b);
    return days.length ? days[Math.floor(days.length / 2)] : 20;
  };
  const upcoming: EquityExpected[] = [];
  const months = options.months ?? 12;
  for (let k = 0; k < months; k++) {
    const m = asOf.getMonth() + k;
    const year = asOf.getFullYear() + Math.floor(m / 12);
    const month = m % 12;
    if (!purchaseMonths.includes(month)) continue;
    const date = new Date(year, month, Math.min(dayOf(month), new Date(year, month + 1, 0).getDate()));
    if (date < new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate())) continue;
    // Already received this month's purchase
    if (past.some(p => p.date.getFullYear() === year && p.date.getMonth() === month)) continue;
    upcoming.push({
      date,
      expected: expectedPerPurchase,
      // Sold right away, the discount is locked in. With a lookback a rising
      // price adds to it; without one the payout is close to the floor.
      low: Math.round(expectedPerPurchase * 0.95),
      high: terms.lookback
        ? Math.round(Math.max(expectedPerPurchase * 1.3, Math.max(...lastTwo) * 1.1))
        : Math.round(expectedPerPurchase * 1.08),
      lastYear: 0,
      kind: 'espp',
    });
  }
  return { purchaseMonths, purchases: past, upcoming, basis: entered ? 'contribution' : 'recent', contributionPerPeriod, taxShare };
}

/**
 * Recurring items that stand in for stock-plan deposits (e.g. "Bonus Q1"
 * set to last year's amount): named like it, or yearly/quarterly income
 * whose amount matches a past deposit.
 */
export function findEquityStandInItems(
  items: Array<Pick<RecurringItem, 'id' | 'description' | 'amount' | 'frequency' | 'isActive'>>,
  deposits: EquityDeposit[],
  pattern: RegExp = EQUITY_SOURCE_PATTERN
): string[] {
  return items
    .filter(i => i.isActive && i.amount > 0)
    .filter(i =>
      pattern.test(i.description) ||
      /\b(bonus|stocks?|rsu|espp|vest(ing)?|equity|shares?)\b/i.test(i.description) && ['yearly', 'quarterly'].includes(i.frequency) ||
      (['yearly', 'quarterly'].includes(i.frequency) && deposits.some(d => Math.abs(d.amount - i.amount) <= Math.max(100, i.amount * 0.02)))
    )
    .map(i => i.id);
}

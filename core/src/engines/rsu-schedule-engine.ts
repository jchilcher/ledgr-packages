/**
 * Restricted stock (RSU) deposits projected from a brokerage vesting schedule.
 *
 * Each vest releases shares; the brokerage sells some to cover taxes ("sell
 * to cover") and the rest are sold and transferred by the user a few days
 * later. Future vests in the export show no shares withheld yet, so each
 * grant's withheld fraction is taken from its most recent paid vest (shares
 * are withheld whole, rounded up, so the statutory rate underestimates it).
 *
 * The share counts are exact; the dollars depend on the share price at each
 * vest, so the range widens for vests further out.
 */

export interface RsuGrant {
  grantNumber: string;
  symbol: string;
  grantDate: Date;
  granted: number;
  vested: number;
  unvested: number;
}

export interface RsuVest {
  grantNumber: string;
  date: Date;
  shares: number;
  /** Shares sold to cover taxes (0 until the vest happens) */
  sharesWithheld: number;
  /** Price per share at release (paid vests only) */
  releasePrice: number | null;
  paid: boolean;
}

export interface RsuSchedule {
  grants: RsuGrant[];
  vests: RsuVest[];
  /** Price per share implied by the export (est. market value / unvested shares), dollars */
  exportPrice: number | null;
  /** Share of each vest sold for taxes, if the user set it (otherwise learned from paid vests) */
  withholdingRate?: number | null;
}

/** One grant entered by hand: how many shares, and how they vest */
export interface ManualGrantInput {
  symbol: string;
  grantDate: Date;
  /** Shares in the grant */
  totalShares: number;
  /** Shares already vested (default 0) */
  vestedShares?: number;
  /** First vest date */
  firstVest: Date;
  /** Months between vests: 1, 3, 6 or 12 */
  everyMonths: number;
  /** Number of vests in total */
  vestCount: number;
}

/**
 * Build a schedule from grants entered by hand, for brokers without a
 * supported export: shares split evenly across the vests (any remainder on
 * the last), vests before today counted as already paid.
 */
export function buildManualRsuSchedule(
  grants: ManualGrantInput[],
  options: { withholdingRate?: number | null; asOf?: Date } = {}
): RsuSchedule {
  const asOf = options.asOf ?? new Date();
  const today = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate());
  const out: RsuSchedule = { grants: [], vests: [], exportPrice: null, withholdingRate: options.withholdingRate ?? null };
  grants.forEach((g, i) => {
    const count = Math.max(1, Math.round(g.vestCount));
    const total = Math.max(0, Math.round(g.totalShares));
    const step = Math.max(1, Math.round(g.everyMonths));
    const per = Math.floor(total / count);
    const grantNumber = `manual-${i + 1}`;
    let vested = 0;
    for (let k = 0; k < count; k++) {
      const shares = k === count - 1 ? total - per * (count - 1) : per;
      const date = new Date(g.firstVest.getFullYear(), g.firstVest.getMonth() + k * step, g.firstVest.getDate());
      const paid = date < today;
      if (paid) vested += shares;
      out.vests.push({ grantNumber, date, shares, sharesWithheld: 0, releasePrice: null, paid });
    }
    out.grants.push({ grantNumber, symbol: g.symbol.toUpperCase(), grantDate: g.grantDate, granted: total, vested, unvested: total - vested });
  });
  return out;
}

export interface RsuProjectedDeposit {
  vestDate: Date;
  /** Expected arrival: vest date + your usual transfer lag */
  date: Date;
  shares: number;
  /** Estimated shares left after the tax sell-off */
  netShares: number;
  /** Positive cents */
  expected: number;
  low: number;
  high: number;
  grants: string[];
}

const DAY_MS = 86_400_000;

/** Withheld fraction per grant from its latest paid vest; overall recent ratio as fallback */
export function withholdingFractions(schedule: RsuSchedule): { byGrant: Map<string, number>; overall: number } {
  const paid = schedule.vests.filter(v => v.paid && v.shares > 0).sort((a, b) => b.date.getTime() - a.date.getTime());
  const byGrant = new Map<string, number>();
  for (const v of paid) {
    if (!byGrant.has(v.grantNumber) && v.sharesWithheld > 0) byGrant.set(v.grantNumber, v.sharesWithheld / v.shares);
  }
  const recent = paid.filter(v => v.sharesWithheld > 0).slice(0, 6);
  const set = schedule.withholdingRate;
  if (set != null && set >= 0 && set < 1) return { byGrant: new Map(), overall: set };
  const overall = recent.length
    ? recent.reduce((s, v) => s + v.sharesWithheld, 0) / recent.reduce((s, v) => s + v.shares, 0)
    : 0.35;
  return { byGrant, overall };
}

/** Days between a vest and the transfer that followed it (median), default 7 */
export function transferLagDays(vestDates: Date[], depositDates: Date[]): number {
  const lags: number[] = [];
  for (const v of vestDates) {
    const d = depositDates.find(x => x >= v && x.getTime() - v.getTime() <= 14 * DAY_MS);
    if (d) lags.push(Math.round((d.getTime() - v.getTime()) / DAY_MS));
  }
  if (!lags.length) return 7;
  lags.sort((a, b) => a - b);
  return lags[Math.floor(lags.length / 2)];
}

/** Price uncertainty for a vest `yearsAhead` away (fraction of price) */
export function priceBand(yearsAhead: number): number {
  return Math.min(0.5, 0.12 + 0.25 * Math.sqrt(Math.max(0, yearsAhead)));
}

/**
 * Expected deposits from vests after `asOf`, summed per vest date.
 * @param price current share price in dollars
 */
export function projectRsuDeposits(
  schedule: RsuSchedule,
  price: number,
  options: { asOf?: Date; lagDays?: number } = {}
): RsuProjectedDeposit[] {
  const asOf = options.asOf ?? new Date();
  const lag = options.lagDays ?? 7;
  const { byGrant, overall } = withholdingFractions(schedule);
  const byDate = new Map<number, RsuProjectedDeposit>();
  for (const v of schedule.vests) {
    if (v.paid || v.shares <= 0 || v.date < new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate())) continue;
    const frac = byGrant.get(v.grantNumber) ?? overall;
    const net = v.shares - Math.round(v.shares * frac);
    const key = v.date.getTime();
    const e = byDate.get(key) ?? {
      vestDate: v.date,
      date: new Date(v.date.getFullYear(), v.date.getMonth(), v.date.getDate() + lag),
      shares: 0, netShares: 0, expected: 0, low: 0, high: 0, grants: [],
    };
    e.shares += v.shares;
    e.netShares += net;
    e.grants.push(v.grantNumber);
    byDate.set(key, e);
  }
  const out = [...byDate.values()].sort((a, b) => a.vestDate.getTime() - b.vestDate.getTime());
  for (const e of out) {
    const value = e.netShares * price * 100;
    const band = priceBand((e.vestDate.getTime() - asOf.getTime()) / (365 * DAY_MS));
    e.expected = Math.round(value);
    e.low = Math.round(value * (1 - band));
    e.high = Math.round(value * (1 + band));
  }
  return out;
}

/**
 * How the projection would have done on past vests: estimate each paid vest's
 * deposit with the withheld fraction known before it and the actual release
 * price, and compare with the transfer that followed.
 */
export function backtestRsu(
  schedule: RsuSchedule,
  deposits: Array<{ date: Date; amount: number }>,
  since: Date
): Array<{ vestDate: Date; estimated: number; actual: number; error: number }> {
  const paidDates = [...new Set(schedule.vests.filter(v => v.paid && v.date >= since).map(v => v.date.getTime()))].sort();
  const out: Array<{ vestDate: Date; estimated: number; actual: number; error: number }> = [];
  for (const t of paidDates) {
    const vestDate = new Date(t);
    // Only what was known before this vest
    const prior: RsuSchedule = { ...schedule, vests: schedule.vests.filter(v => v.date < vestDate) };
    const { byGrant, overall } = withholdingFractions(prior);
    let estimated = 0;
    for (const v of schedule.vests.filter(x => x.date.getTime() === t)) {
      if (!v.releasePrice) continue;
      const net = v.shares - Math.round(v.shares * (byGrant.get(v.grantNumber) ?? overall));
      estimated += net * v.releasePrice * 100;
    }
    const dep = deposits.find(d => d.date >= vestDate && d.date.getTime() - t <= 14 * DAY_MS);
    if (!dep || estimated <= 0) continue;
    out.push({ vestDate, estimated: Math.round(estimated), actual: dep.amount, error: (estimated - dep.amount) / dep.amount });
  }
  return out;
}

/** Shares still to vest per calendar year from known grants (the "cliff" as grants finish) */
export function unvestedSharesByYear(schedule: RsuSchedule, asOf: Date = new Date()): Array<{ year: number; shares: number }> {
  const byYear = new Map<number, number>();
  for (const v of schedule.vests) {
    if (v.paid || v.date < asOf) continue;
    byYear.set(v.date.getFullYear(), (byYear.get(v.date.getFullYear()) ?? 0) + v.shares);
  }
  return [...byYear].sort((a, b) => a[0] - b[0]).map(([year, shares]) => ({ year, shares }));
}

/**
 * A grant like recent ones, if the usual yearly grant hasn't arrived yet.
 * Shown separately and never counted: grant size depends on performance.
 */
export function possibleNextGrant(
  schedule: RsuSchedule,
  asOf: Date = new Date()
): { expectedGrantDate: Date; shares: number; vestsPerYear: number; firstVest: Date } | null {
  const recent = schedule.grants
    .filter(g => g.grantDate.getTime() > asOf.getTime() - 4 * 365 * DAY_MS)
    .sort((a, b) => a.grantDate.getTime() - b.grantDate.getTime());
  if (recent.length < 2) return null;
  const years = new Set(recent.map(g => g.grantDate.getFullYear()));
  const last = recent[recent.length - 1];
  // Yearly cadence: consecutive years
  if (!years.has(last.grantDate.getFullYear() - 1)) return null;
  const next = new Date(last.grantDate.getFullYear() + 1, last.grantDate.getMonth(), last.grantDate.getDate());
  if (next.getTime() < asOf.getTime() - 60 * DAY_MS) return null; // overdue: don't assume
  const sizes = recent.slice(-3).map(g => g.granted).sort((a, b) => a - b);
  const shares = sizes[Math.floor(sizes.length / 2)];
  // Vest dates follow the last grant's pattern, one year later
  const lastVests = schedule.vests.filter(v => v.grantNumber === last.grantNumber).sort((a, b) => a.date.getTime() - b.date.getTime());
  const firstVest = lastVests[0]
    ? new Date(lastVests[0].date.getFullYear() + 1, lastVests[0].date.getMonth(), lastVests[0].date.getDate())
    : new Date(next.getFullYear(), next.getMonth() + 3, 1);
  const perYear = lastVests.filter(v => v.date.getFullYear() === lastVests[0]?.date.getFullYear() + 1).length || 4;
  return { expectedGrantDate: next, shares, vestsPerYear: perYear, firstVest };
}

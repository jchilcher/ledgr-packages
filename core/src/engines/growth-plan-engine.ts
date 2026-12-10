/**
 * Growth planning: where the next dollar should go, and the path to
 * financial independence. Options and math, not investment advice: anything
 * the app can't know is reported as "unknown" rather than guessed.
 */

export type StepStatus = 'done' | 'todo' | 'unknown' | 'not-applicable';

export interface GrowthProfile {
  /** Employer 401(k) match, as % of pay matched (e.g. 4 = matches up to 4%); null = unknown, 0 = no match */
  employerMatchPct: number | null;
  /** Your 401(k) contribution, % of pay; null = unknown */
  contributionPct: number | null;
  /** High-deductible health plan with HSA eligibility; null = unknown */
  hsaEligible: boolean | null;
  /** Retirement + investment balances (cents); null = not entered */
  investedBalance: number | null;
  /** Assumed yearly return after inflation, e.g. 0.05 */
  realReturn: number;
}

export interface Debt {
  name: string;
  /** Positive cents owed */
  balance: number;
  /** Annual rate, e.g. 0.055 */
  rate: number | null;
}

export interface NextDollarInput {
  profile: GrowthProfile;
  /** Average monthly income minus spending, including transfers to people (cents; may be negative) */
  monthlySurplus: number;
  /** Cash in savings (cents) */
  emergencyFund: number;
  /** Essential spending per month (cents) */
  monthlyEssentials: number;
  debts: Debt[];
  /** Interest charged on cards in the last 6 months (cents) */
  cardInterestLast6: number;
  esppFound: boolean;
  /** Your plan's ESPP discount (default 0.15) */
  esppDiscount?: number;
  /** High-yield savings rate assumption, e.g. 0.04 */
  highYieldRate: number;
}

export interface NextDollarStep {
  id: string;
  title: string;
  status: StepStatus;
  detail: string;
}

const money = (c: number) => `$${Math.round(c / 100).toLocaleString('en-US')}`;

/**
 * The usual order for an extra dollar: starter cushion, free money, expensive
 * debt, a full safety net, guaranteed returns, tax-advantaged accounts, then
 * investing vs. paying down cheap debt.
 */
export function planNextDollar(input: NextDollarInput): NextDollarStep[] {
  const steps: NextDollarStep[] = [];
  const p = input.profile;
  const essentials = Math.max(1, input.monthlyEssentials);
  const monthsSaved = input.emergencyFund / essentials;
  const starter = Math.min(100000, essentials); // one month or $1,000

  steps.push({
    id: 'starter-fund',
    title: 'Starter emergency fund',
    status: input.emergencyFund >= starter ? 'done' : 'todo',
    detail: input.emergencyFund >= starter
      ? `You have ${money(input.emergencyFund)} saved, enough to cover a surprise bill.`
      : `Build ${money(starter - input.emergencyFund)} more so a surprise bill doesn't land on a card.`,
  });

  steps.push({
    id: 'employer-match',
    title: '401(k) up to the employer match',
    status: p.employerMatchPct == null || p.contributionPct == null ? 'unknown'
      : p.employerMatchPct === 0 ? 'not-applicable'
        : p.contributionPct >= p.employerMatchPct ? 'done' : 'todo',
    detail: p.employerMatchPct == null || p.contributionPct == null
      ? 'Tell Ledgr your employer match and your contribution: a match is an instant 50–100% return.'
      : p.employerMatchPct === 0 ? 'No employer match.'
        : p.contributionPct >= p.employerMatchPct
          ? `You contribute ${p.contributionPct}%, enough to get the full ${p.employerMatchPct}% match.`
          : `Raise your contribution from ${p.contributionPct}% to ${p.employerMatchPct}% to get the full match; anything less leaves free money behind.`,
  });

  const expensive = input.debts.filter(d => d.balance > 0 && d.rate != null && d.rate >= 0.08);
  steps.push({
    id: 'expensive-debt',
    title: 'Pay off high-interest debt (8%+)',
    status: expensive.length === 0 && input.cardInterestLast6 === 0 ? 'done' : 'todo',
    detail: expensive.length
      ? `${expensive.map(d => `${d.name} at ${(d.rate! * 100).toFixed(1)}%`).join(', ')}: paying these off beats almost any investment.`
      : input.cardInterestLast6 > 0
        ? `You paid ${money(input.cardInterestLast6)} in card interest in the last 6 months. Paying cards in full each month stops it.`
        : 'No high-interest debt. Keep cards paid in full.',
  });

  const fullTarget = essentials * 3;
  steps.push({
    id: 'emergency-fund',
    title: 'Emergency fund: 3–6 months of essentials',
    status: monthsSaved >= 3 ? 'done' : 'todo',
    detail: monthsSaved >= 3
      ? `Savings covers ${monthsSaved.toFixed(1)} months of essentials.`
      : `Savings covers ${monthsSaved.toFixed(1)} months. ${money(fullTarget - input.emergencyFund)} more reaches 3 months (${money(fullTarget)}). Keep it in a high-yield account (around ${(input.highYieldRate * 100).toFixed(1)}%).`,
  });

  const esppDiscount = input.esppDiscount ?? 0.15;
  if (input.esppFound && esppDiscount > 0) {
    const gainPct = ((1 / (1 - esppDiscount) - 1) * 100).toFixed(1);
    steps.push({
      id: 'espp',
      title: `ESPP: about ${gainPct}% on contributions`,
      status: monthsSaved >= 1 ? 'todo' : 'unknown',
      detail: monthsSaved >= 1
        ? `Contributions are held until each purchase, then bought at a ${Math.round(esppDiscount * 100)}% discount; selling right away locks that in. With a starter fund in place, raising it (up to your plan's limit) is the best guaranteed return you have.`
        : 'Worth raising once a starter fund is in place: contributions are locked until each purchase date.',
    });
  }

  steps.push({
    id: 'hsa',
    title: 'Health Savings Account (if eligible)',
    status: p.hsaEligible == null ? 'unknown' : p.hsaEligible ? 'todo' : 'not-applicable',
    detail: p.hsaEligible == null
      ? 'Tell Ledgr whether your health plan is HSA-eligible (a high-deductible plan): HSAs are tax-free going in, growing and coming out for health costs.'
      : p.hsaEligible ? 'Fund your HSA: it is the most tax-advantaged account available. Limits change yearly; see irs.gov.'
        : 'Your health plan is not HSA-eligible.',
  });

  steps.push({
    id: 'retirement',
    title: 'Retirement accounts (401(k) beyond the match, IRA)',
    status: 'todo',
    detail: 'Tax-advantaged retirement saving is the core of long-term growth. Contribution limits and Roth eligibility depend on income and change yearly; see irs.gov.',
  });

  const cheap = input.debts.filter(d => d.balance > 0 && d.rate != null && d.rate < 0.08);
  if (cheap.length) {
    steps.push({
      id: 'cheap-debt',
      title: 'Invest vs. pay down low-rate debt',
      status: 'not-applicable',
      detail: cheap.map(d => d.rate! <= input.highYieldRate
        ? `${d.name} (${(d.rate! * 100).toFixed(2)}%) costs less than savings earns: no need to pay it early.`
        : `${d.name} (${(d.rate! * 100).toFixed(2)}%): paying extra is a guaranteed ${(d.rate! * 100).toFixed(2)}% return; investing has historically returned more over long periods, with risk. A personal choice.`).join(' '),
    });
  }

  return steps;
}

export interface FreedomInput {
  /** Average spending per year (cents) */
  annualSpending: number;
  /** Average income minus spending per year, including transfers to people (cents) */
  annualSaving: number;
  annualIncome: number;
  investedBalance: number | null;
  realReturn: number;
  /** Safe withdrawal rate, default 0.04 (the "25x" rule) */
  withdrawalRate?: number;
}

export interface FreedomResult {
  /** Invested assets needed to live off returns (cents) */
  fiNumber: number;
  savingsRate: number;
  /** null until invested balances are entered */
  investedBalance: number | null;
  progress: number | null;
  /** Years until invested >= fiNumber at the current saving rate (null = unknown or never) */
  yearsToFreedom: number | null;
  /** How extra saving per month changes it */
  levers: Array<{ extraPerMonth: number; yearsToFreedom: number | null }>;
}

/** Years until balance reaches target, saving `annual` per year at `r` real return */
export function yearsToTarget(balance: number, annual: number, target: number, r: number): number | null {
  if (balance >= target) return 0;
  let b = balance;
  for (let year = 1; year <= 80; year++) {
    b = b * (1 + r) + annual;
    if (b >= target) return year;
  }
  return null;
}

export function calculateFreedom(input: FreedomInput): FreedomResult {
  const rate = input.withdrawalRate ?? 0.04;
  const fiNumber = Math.round(input.annualSpending / rate);
  const savingsRate = input.annualIncome > 0 ? input.annualSaving / input.annualIncome : 0;
  const known = input.investedBalance != null;
  const years = (extra: number) =>
    known ? yearsToTarget(input.investedBalance!, Math.max(0, input.annualSaving + extra * 12), fiNumber, input.realReturn) : null;
  return {
    fiNumber,
    savingsRate,
    investedBalance: input.investedBalance,
    progress: known ? Math.min(1, input.investedBalance! / Math.max(1, fiNumber)) : null,
    yearsToFreedom: years(0),
    levers: [50000, 100000, 200000].map(extra => ({ extraPerMonth: extra, yearsToFreedom: years(extra) })),
  };
}

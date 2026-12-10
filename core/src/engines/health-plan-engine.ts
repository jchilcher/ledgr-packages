/**
 * FSA vs HSA, which is really a choice between two health plans: a
 * high-deductible plan with an HSA, or a traditional plan with an FSA. Each
 * plan's yearly cost is compared in an expected year and a bad year.
 * Every number is the user's own (premiums, deductible, tax rates); limits
 * are yearly IRS figures the user can change.
 */

/** IRS limits by year (cents). Employers may set lower ones. */
export const HEALTH_ACCOUNT_LIMITS: Record<number, { hsaSelf: number; hsaFamily: number; fsa: number; fsaCarryover: number }> = {
  2026: { hsaSelf: 440000, hsaFamily: 875000, fsa: 340000, fsaCarryover: 68000 },
  2027: { hsaSelf: 450000, hsaFamily: 900000, fsa: 350000, fsaCarryover: 70000 },
};

export function healthAccountLimits(year: number) {
  const years = Object.keys(HEALTH_ACCOUNT_LIMITS).map(Number).sort((a, b) => a - b);
  const use = years.filter(y => y <= year).pop() ?? years[0];
  return { year: use, ...HEALTH_ACCOUNT_LIMITS[use] };
}

export interface HealthPlan {
  name: string;
  /** hdhp = HSA-eligible high-deductible plan; traditional = pairs with an FSA */
  kind: 'hdhp' | 'traditional';
  /** Your share of premiums per year (cents) */
  premiumPerYear: number;
  deductible: number;
  /** Share you pay after the deductible, 0..1 (e.g. 0.2) */
  coinsurance: number;
  outOfPocketMax: number;
  /** Employer HSA deposit per year (hdhp only, cents) */
  employerHsa: number;
}

export interface HealthCompareInput {
  plans: HealthPlan[];
  /** Expected eligible medical costs for the year, at full price (cents) */
  expectedCosts: number;
  /** Federal income tax bracket, 0..1 */
  federalRate: number;
  /** State income tax rate, 0..1 */
  stateRate: number;
  /** Your state taxes HSA contributions (e.g. California, New Jersey) */
  stateTaxesHsa: boolean;
  /** Contributions come out of paychecks (also saves 7.65% payroll tax) */
  payrollDeduction: boolean;
  hsaLimit: number;
  fsaLimit: number;
}

export interface HealthYear {
  premiums: number;
  outOfPocket: number;
  /** HSA or FSA amount put in */
  contribution: number;
  taxSavings: number;
  employerHsa: number;
  /** premiums + out of pocket − tax savings − employer HSA */
  net: number;
}

export interface HealthPlanResult {
  plan: HealthPlan;
  account: 'HSA' | 'FSA';
  expected: HealthYear;
  bad: HealthYear;
}

export interface HealthComparison {
  results: HealthPlanResult[];
  /** Cheapest in an expected year */
  bestExpected: string | null;
  /** Cheapest in a bad year */
  bestBad: string | null;
  /** With two plans: the yearly costs where they cost the same (cents), if they cross */
  breakEvenCosts: number | null;
  /** Combined rate saved on each dollar put in the account */
  hsaRate: number;
  fsaRate: number;
}

export const PAYROLL_TAX_RATE = 0.0765;

/** What you pay for `costs` of care under this plan (before premiums) */
export function outOfPocket(plan: HealthPlan, costs: number): number {
  const c = Math.max(0, costs);
  const paid = c <= plan.deductible ? c : plan.deductible + (c - plan.deductible) * plan.coinsurance;
  return Math.round(Math.min(plan.outOfPocketMax, paid));
}

function year(plan: HealthPlan, input: HealthCompareInput, costs: number, fsaElection: number, rates: { hsa: number; fsa: number }): HealthYear {
  const oop = outOfPocket(plan, costs);
  let contribution: number;
  let taxSavings: number;
  let employerHsa = 0;
  if (plan.kind === 'hdhp') {
    employerHsa = Math.min(plan.employerHsa, input.hsaLimit);
    // You put in what you'd spend (up to the limit less the employer's share);
    // anything left stays yours for later years
    contribution = Math.max(0, Math.min(input.hsaLimit - employerHsa, oop - employerHsa));
    taxSavings = Math.round(contribution * rates.hsa);
  } else {
    // An FSA election is set before the year; it can only be spent on costs
    contribution = Math.min(fsaElection, input.fsaLimit);
    taxSavings = Math.round(Math.min(contribution, oop) * rates.fsa);
  }
  return {
    premiums: plan.premiumPerYear,
    outOfPocket: oop,
    contribution,
    taxSavings,
    employerHsa,
    net: Math.round(plan.premiumPerYear + oop - taxSavings - employerHsa),
  };
}

export function compareHealthPlans(input: HealthCompareInput): HealthComparison {
  const payroll = input.payrollDeduction ? PAYROLL_TAX_RATE : 0;
  const rates = {
    hsa: input.federalRate + (input.stateTaxesHsa ? 0 : input.stateRate) + payroll,
    fsa: input.federalRate + input.stateRate + payroll,
  };
  const evaluate = (costs: number, badYear: boolean) => input.plans.map(plan => {
    // FSA election: what you expect to spend, never more (unused money is mostly lost)
    const election = Math.min(input.fsaLimit, outOfPocket(plan, input.expectedCosts));
    return year(plan, input, badYear ? Number.MAX_SAFE_INTEGER / 4 : costs, election, rates);
  });
  const expected = evaluate(input.expectedCosts, false);
  const bad = evaluate(0, true);
  const results: HealthPlanResult[] = input.plans.map((plan, i) => ({
    plan,
    account: plan.kind === 'hdhp' ? 'HSA' : 'FSA',
    expected: expected[i],
    bad: bad[i],
  }));
  const cheapest = (pick: (r: HealthPlanResult) => number) =>
    results.length ? results.reduce((a, b) => (pick(b) < pick(a) ? b : a)).plan.name : null;

  // Where two plans cost the same, scanning yearly costs in $100 steps
  let breakEvenCosts: number | null = null;
  if (input.plans.length === 2) {
    const maxOop = Math.max(...input.plans.map(p => p.outOfPocketMax / Math.max(0.01, p.coinsurance) + p.deductible));
    const diffAt = (costs: number) => {
      const [a, b] = input.plans.map(plan => year(plan, { ...input, expectedCosts: costs }, costs, Math.min(input.fsaLimit, outOfPocket(plan, costs)), rates).net);
      return a - b;
    };
    let prev = diffAt(0);
    for (let c = 10000; c <= Math.min(maxOop, 50_000_00); c += 10000) {
      const d = diffAt(c);
      if (Math.sign(d) !== Math.sign(prev) && d !== 0) { breakEvenCosts = c; break; }
      prev = d;
    }
  }

  return {
    results,
    bestExpected: cheapest(r => r.expected.net),
    bestBad: cheapest(r => r.bad.net),
    breakEvenCosts,
    hsaRate: rates.hsa,
    fsaRate: rates.fsa,
  };
}

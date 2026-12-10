import {
  BLS_CE_2025, BENCHMARK_LABELS, benchmarkKeyForCategory, householdSizeKey,
  type BenchmarkKey,
} from '../benchmarks/bls-ce-2025';

/**
 * "Ways to get ahead": suggestions ranked by what they're worth per year,
 * computed only from the user's own data and the bundled public benchmarks.
 */

export interface CategorySpend {
  categoryId: string;
  name: string;
  /** Average per month, positive cents */
  monthly: number;
}

export interface HouseholdComparison {
  key: BenchmarkKey;
  label: string;
  /** Your average per month (positive cents) */
  yours: number;
  /** Average for households your size, per month (positive cents) */
  typical: number;
  /** Your categories counted here */
  categories: Array<{ categoryId: string; name: string; monthly: number }>;
}

export function compareToHouseholds(spending: CategorySpend[], householdSize: number): HouseholdComparison[] {
  const size = householdSizeKey(householdSize);
  const byKey = new Map<BenchmarkKey, HouseholdComparison>();
  for (const c of spending) {
    const key = benchmarkKeyForCategory(c.name);
    if (!key || c.monthly <= 0) continue;
    const row = byKey.get(key) ?? {
      key,
      label: BENCHMARK_LABELS[key],
      yours: 0,
      typical: Math.round((BLS_CE_2025.categories[key][size] * 100) / 12),
      categories: [],
    };
    row.yours += c.monthly;
    row.categories.push({ categoryId: c.categoryId, name: c.name, monthly: c.monthly });
    byKey.set(key, row);
  }
  return [...byKey.values()].sort((a, b) => (b.yours - b.typical) - (a.yours - a.typical));
}

export type OpportunityAction =
  | { type: 'budget'; categoryId: string; categoryName: string; monthly: number }
  | { type: 'review' }
  | { type: 'subscriptions' }
  | { type: 'plan' }
  | { type: 'none' };

export interface Opportunity {
  id: string;
  title: string;
  detail: string;
  /** Estimated gain per year (positive cents), or null when it's about visibility */
  annualImpact: number | null;
  action: OpportunityAction;
}

export interface OpportunityInput {
  months: number;
  /** Average per month, positive cents */
  monthlyIncome: number;
  monthlySpending: number;
  comparison: HouseholdComparison[];
  householdSize: number;
  pets?: number | null;
  /** Savings accounts (not checking/credit) */
  savings: Array<{ name: string; balance: number; interestLast12: number }>;
  /** Assumed high-yield savings rate, e.g. 0.04 */
  highYieldRate: number;
  /** ESPP purchases per year and paychecks per year, if an ESPP was found */
  espp: { paychecksPerYear: number; discount: number } | null;
  uncategorizedMonthly: number;
  subscriptionsMonthly: number;
  /** Categories that are spending money but not consumption (Transfer, Savings...), excluded from totals */
  excludedMonthly: number;
  /** Fixed-price bills whose price went up */
  priceIncreases?: Array<{ name: string; previous: number; current: number; since: Date; perYear: number }>;
  /** Insurance / internet / phone bills worth comparing yearly (annual cost, cents) */
  shopAround?: Array<{ name: string; annualCost: number }>;
  /** Card interest charged in the last 6 months (cents) */
  cardInterestLast6?: number;
}

const DISCRETIONARY: BenchmarkKey[] = ['foodAway', 'foodHome', 'apparel', 'entertainment', 'personalCare'];
const money = (cents: number) => `$${Math.round(cents / 100).toLocaleString('en-US')}`;
const round50 = (cents: number) => Math.round(cents / 5000) * 5000;

export function findOpportunities(input: OpportunityInput): Opportunity[] {
  const out: Opportunity[] = [];
  const size = input.householdSize;
  const sizeText = `${size}-person households`;

  // 1. Spending more than comes in
  const gap = input.monthlySpending - input.monthlyIncome;
  if (input.monthlyIncome > 0 && gap > 2500) {
    out.push({
      id: 'spending-gap',
      title: "You're spending more than you bring in",
      detail: `Over the last ${input.months} months you spent about ${money(input.monthlySpending)} a month and brought in about ${money(input.monthlyIncome)} (pay and stock), so about ${money(gap)} a month came out of savings.` +
        (input.excludedMonthly > 0 ? ` That doesn't count ${money(input.excludedMonthly)} a month filed as transfers.` : ''),
      annualImpact: gap * 12,
      action: { type: 'plan' },
    });
  } else if (input.monthlyIncome > 0) {
    // Not overspending, but how much is actually being kept?
    const kept = input.monthlyIncome - input.monthlySpending;
    const rate = kept / input.monthlyIncome;
    const afterTransfers = kept - input.excludedMonthly;
    if (rate < 0.1) {
      out.push({
        id: 'savings-rate',
        title: `You're keeping about ${Math.max(0, Math.round(rate * 100))}% of what comes in`,
        detail: `Over the last ${input.months} months about ${money(input.monthlyIncome)} a month came in and ${money(input.monthlySpending)} went out` +
          (input.excludedMonthly > 0
            ? `, plus ${money(input.excludedMonthly)} a month filed as transfers (payments to people, moves to other accounts). Counting those, ${afterTransfers >= 0 ? `about ${money(afterTransfers)} a month was left` : `about ${money(-afterTransfers)} a month more went out than came in`}.`
            : '.') +
          ' Saving 10–20% is a common target; the suggestions below show where it could come from.',
        annualImpact: null,
        action: { type: 'plan' },
      });
    }
  }

  // 2. Discretionary categories well above similar households
  for (const row of input.comparison) {
    if (!DISCRETIONARY.includes(row.key)) continue;
    const over = row.yours - row.typical;
    if (row.yours < row.typical * 1.25 || over < 5000) continue;
    // A realistic first step: a third less, but not below a bit above typical
    const target = round50(Math.max(row.typical * 1.25, row.yours * (2 / 3)));
    const saving = (row.yours - target) * 12;
    if (saving <= 0) continue;
    const main = [...row.categories].sort((a, b) => b.monthly - a.monthly)[0];
    out.push({
      id: `category-${row.key}`,
      title: `${row.label}: ${money(row.yours)} a month vs about ${money(row.typical)} for ${sizeText}`,
      detail: `A budget of ${money(target)} a month (${Math.round((1 - target / row.yours) * 100)}% less) would free up about ${money(saving)} a year.` +
        (row.key === 'foodHome' ? ' Grocery runs often include household items, so part of the gap may not be food.' : ''),
      annualImpact: saving,
      action: { type: 'budget', categoryId: main.categoryId, categoryName: main.name, monthly: target },
    });
  }

  // 3. Savings earning almost nothing
  for (const s of input.savings) {
    if (s.balance < 100000) continue;
    const earnedRate = s.interestLast12 / s.balance;
    if (earnedRate >= 0.01) continue;
    const potential = Math.round(s.balance * input.highYieldRate) - s.interestLast12;
    if (potential < 5000) continue;
    out.push({
      id: `hysa-${s.name}`,
      title: `Your ${s.name} earns almost nothing`,
      detail: `${money(s.balance)} earned ${money(s.interestLast12)} in the last 12 months (about ${(earnedRate * 100).toFixed(2)}%). In a high-yield savings account paying around ${(input.highYieldRate * 100).toFixed(1)}%, it would earn about ${money(potential)} a year. Rates change, so compare current offers. FDIC-insured accounts keep it just as safe.`,
      annualImpact: potential,
      action: { type: 'none' },
    });
  }

  // 4. ESPP: a guaranteed return on every extra dollar contributed
  if (input.espp && input.espp.discount > 0) {
    const extraPerPaycheck = 10000;
    const multiple = 1 / (1 - input.espp.discount);
    const gain = Math.round(extraPerPaycheck * input.espp.paychecksPerYear * (multiple - 1));
    out.push({
      id: 'espp',
      title: `Your ESPP pays about ${((multiple - 1) * 100).toFixed(1)}% on what you put in`,
      detail: `You buy at a ${Math.round(input.espp.discount * 100)}% discount, so if you sell right away each dollar contributed comes back as about $${multiple.toFixed(2)} before tax. If you're below your plan's limit and the cash flow allows, every extra $100 a paycheck adds about ${money(gain)} a year.`,
      annualImpact: gain,
      action: { type: 'none' },
    });
  }

  // 5. Bills that went up, and bills worth shopping around once a year
  for (const inc of input.priceIncreases ?? []) {
    out.push({
      id: `price-${inc.name}`,
      title: `${inc.name} went up ${Math.round((inc.current / inc.previous - 1) * 100)}%`,
      detail: `From ${money(inc.previous)} to ${money(inc.current)} since ${inc.since.toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}: ${money(inc.perYear)} a year more. Worth checking for a cheaper plan, or whether you still use it.`,
      annualImpact: null,
      action: { type: 'none' },
    });
  }
  for (const bill of input.shopAround ?? []) {
    if (bill.annualCost < 30000) continue;
    out.push({
      id: `shop-${bill.name}`,
      title: `Compare ${bill.name} once a year (${money(bill.annualCost)} a year)`,
      detail: 'Prices for insurance, internet and phone plans creep up for existing customers. Getting two or three quotes each year often saves 10–20%.',
      annualImpact: Math.round(bill.annualCost * 0.1),
      action: { type: 'none' },
    });
  }

  // 6. Rewards on spending you already do (only if cards are paid in full)
  const everyday = input.comparison.filter(r => r.key === 'foodAway' || r.key === 'foodHome').reduce((s, r) => s + r.yours, 0);
  if (input.cardInterestLast6 === 0 && everyday >= 50000) {
    const perYear = Math.round(everyday * 12 * 0.03);
    out.push({
      id: 'rewards',
      title: 'Earn rewards on groceries and eating out',
      detail: `You spend about ${money(everyday)} a month on food. A card paying around 3% back in those categories would return about ${money(perYear)} a year, but only if it's paid in full every month (any interest wipes it out).`,
      annualImpact: perYear,
      action: { type: 'none' },
    });
  }

  // 7. Visibility: spending you can't see, subscriptions
  if (input.uncategorizedMonthly >= 10000) {
    out.push({
      id: 'uncategorized',
      title: `${money(input.uncategorizedMonthly)} a month isn't categorized`,
      detail: "Spending without a category can't be compared or budgeted. Reviewing it by merchant takes a few minutes.",
      annualImpact: null,
      action: { type: 'review' },
    });
  }
  if (input.subscriptionsMonthly >= 5000) {
    out.push({
      id: 'subscriptions',
      title: `${money(input.subscriptionsMonthly)} a month on subscriptions`,
      detail: 'Worth a quick look for ones you no longer use. Each $10 a month you cancel is $120 a year.',
      annualImpact: null,
      action: { type: 'subscriptions' },
    });
  }

  // 8. Safety net
  const essentials = input.comparison
    .filter(r => ['shelter', 'utilities', 'foodHome', 'healthcare', 'transportation'].includes(r.key))
    .reduce((s, r) => s + r.yours, 0);
  const saved = input.savings.reduce((s, a) => s + a.balance, 0);
  if (essentials > 0) {
    const monthsCovered = saved / essentials;
    if (monthsCovered < 3) {
      out.push({
        id: 'emergency-fund',
        title: `Savings would cover about ${monthsCovered.toFixed(1)} months of essentials`,
        detail: `Essentials (housing, utilities, groceries, healthcare, transportation) run about ${money(essentials)} a month. Three to six months, ${money(essentials * 3)}–${money(essentials * 6)}, is the usual safety net.`,
        annualImpact: null,
        action: { type: 'none' },
      });
    }
  }

  // The big picture first, then money (largest first), then visibility items
  const headline = (o: Opportunity) => (o.id === 'spending-gap' || o.id === 'savings-rate' ? 1 : 0);
  return out.sort((a, b) => headline(b) - headline(a) || (b.annualImpact ?? -1) - (a.annualImpact ?? -1));
}

import type { RecurringItem, BillPriority } from '../types';
import { projectRecurringItems } from './cashflow-engine';
import { nextOccurrenceOnOrAfter } from './recurring-maintenance-engine';
import { cleanMerchantName } from '../merchant';
import type { RecurringAmountFn } from './bill-estimate-engine';

/**
 * "How much can I spend until payday?"
 *
 * Safe to spend = what's left in your spending accounts after keeping enough
 * for every bill until the paycheck after next, plus your usual day-to-day
 * spending for the next pay period, plus a cushion. It covers everything that
 * isn't a scheduled bill (groceries, gas, fun) from now until payday.
 *
 * It is the lowest point your balance reaches over that window if you spent
 * nothing extra, minus the cushion — so spending it never pushes a future
 * bill into the red.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HORIZON_DAYS = 30;
const MAX_HORIZON_DAYS = 45;

export interface SpendingPlanAccount {
  id: string;
  name: string;
  balance: number;
}

export interface DuePayment {
  recurringItemId: string;
  description: string;
  /** Positive cents owed */
  amount: number;
  dueDate: Date;
}

export interface SpendingPlanInput {
  today?: Date;
  /** Accounts whose money counts as spendable (checking by default) */
  accounts: SpendingPlanAccount[];
  /** Active recurring items (income and bills) */
  recurringItems: RecurringItem[];
  /** Bill payments that are due or overdue and not yet paid */
  duePayments: DuePayment[];
  /** Usual non-bill spending per day, net of non-paycheck income (cents, >= 0) */
  everydaySpendingPerDay: number;
  /** Money to always keep (cents) */
  cushion: number;
  /** Category names, for default bill priorities */
  categoryNames?: Map<string, string>;
  /** Words to drop from display names (owner name etc.), see commonWords() */
  ignoreWords?: Set<string>;
  /** Per-occurrence amounts for variable bills; default item.amount */
  amountFor?: RecurringAmountFn;
  /** Items whose amount is an estimate (usage-based bills) */
  variableItemIds?: Set<string>;
  /**
   * Recurring items left out of the plan: income that isn't certain, like
   * stand-ins for stock-plan deposits. It's counted once it arrives.
   */
  excludeRecurringItemIds?: Set<string>;
}

export interface PlanFlow {
  date: Date;
  description: string;
  amount: number;
  recurringItemId?: string;
  priority?: BillPriority;
  /** The amount is an estimate (usage-based bill) */
  estimated?: boolean;
}

export interface Payday {
  date: Date;
  amount: number;
  description: string;
  recurringItemId: string;
}

export type PlanStatus = 'healthy' | 'tight' | 'shortfall';

export interface SpendingPlan {
  /** Spendable from now until payday without putting bills at risk (may be negative) */
  safeToSpend: number;
  /** safeToSpend spread over the days until payday */
  perDay: number | null;
  status: PlanStatus;
  /** Plain-language one-liner */
  headline: string;
  today: Date;
  nextPayday: Payday | null;
  daysUntilPayday: number;
  horizonEnd: Date;
  /** Your usual everyday spending between now and payday, for comparison */
  usualSpendingUntilPayday: number;
  breakdown: {
    accounts: SpendingPlanAccount[];
    startingBalance: number;
    /** Income expected up to the low point */
    income: PlanFlow[];
    /** Bills due up to the low point */
    bills: PlanFlow[];
    /** Bills already due and not paid */
    overdue: PlanFlow[];
    /** Usual spending kept aside for after payday, up to the low point */
    reservedEverydaySpending: number;
    cushion: number;
    lowPointDate: Date;
    lowPointBalance: number;
    /** First day the balance would drop below the cushion (null if it never does) */
    firstShortDate: Date | null;
  };
  /** Every bill and paycheck in the window (for the risk plan) */
  flows: PlanFlow[];
}

function startOfDay(d: Date): Date {
  const r = new Date(d);
  r.setHours(0, 0, 0, 0);
  return r;
}

function addDays(d: Date, n: number): Date {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

function dayIndex(d: Date, today: Date): number {
  return Math.round((startOfDay(d).getTime() - today.getTime()) / DAY_MS);
}

const MONTHLY_FACTOR: Record<string, number> = {
  daily: 30.4, weekly: 52 / 12, biweekly: 26 / 12, monthly: 1, quarterly: 1 / 3, yearly: 1 / 12,
};

/** The main paycheck: the largest regular (weekly..monthly) recurring income. */
export function findPaycheckItem(items: RecurringItem[]): RecurringItem | null {
  let best: RecurringItem | null = null;
  let bestMonthly = 0;
  for (const item of items) {
    if (!item.isActive || item.amount <= 0) continue;
    if (!['weekly', 'biweekly', 'monthly'].includes(item.frequency)) continue;
    const monthly = item.amount * (MONTHLY_FACTOR[item.frequency] ?? 1);
    if (monthly > bestMonthly) { bestMonthly = monthly; best = item; }
  }
  return best;
}

const ESSENTIAL_WORDS = /\b(mortgage|rent|mtg|loan|insurance|ins|electric|power|water|sewer|gas|utilit|city of|town of|county of|energy|phone|mobile|wireless|internet|childcare|daycare|tuition|student|medical|health|pharmacy|car payment|auto pay|tax)\b/i;
const ESSENTIAL_CATEGORIES = /mortgage|rent|housing|utilit|insurance|loan|debt|health|medical|education|childcare/i;
const OPTIONAL_CATEGORIES = /entertainment|subscription|streaming|hobbies|shopping|dining|games/i;

/**
 * Starting priority when the user hasn't ranked a bill: housing, utilities,
 * insurance and loans must be paid; subscriptions can be cut; the rest is
 * important.
 */
export function defaultBillPriority(item: Pick<RecurringItem, 'description' | 'itemType' | 'categoryId'>, categoryName?: string): BillPriority {
  if (categoryName && ESSENTIAL_CATEGORIES.test(categoryName)) return 'essential';
  if (ESSENTIAL_WORDS.test(item.description)) return 'essential';
  if (item.itemType === 'subscription') return 'optional';
  if (categoryName && OPTIONAL_CATEGORIES.test(categoryName)) return 'optional';
  return 'important';
}

export function effectivePriority(item: RecurringItem, categoryNames?: Map<string, string>): BillPriority {
  return item.priority ?? defaultBillPriority(item, item.categoryId ? categoryNames?.get(item.categoryId) : undefined);
}

export function calculateSpendingPlan(input: SpendingPlanInput): SpendingPlan {
  const today = startOfDay(input.today ?? new Date());
  const accountIds = new Set(input.accounts.map(a => a.id));
  const startingBalance = input.accounts.reduce((s, a) => s + a.balance, 0);
  const active = input.recurringItems.filter(i => i.isActive);
  const scoped = active.filter(i =>
    (i.accountId == null || accountIds.has(i.accountId)) && !input.excludeRecurringItemIds?.has(i.id));

  // Next paycheck, and the one after it (end of the window)
  const paycheck = findPaycheckItem(scoped);
  let nextPayday: Payday | null = null;
  let horizonEnd = addDays(today, DEFAULT_HORIZON_DAYS);
  if (paycheck) {
    const first = nextOccurrenceOnOrAfter(paycheck, addDays(today, 1));
    if (first) {
      nextPayday = {
        date: first,
        amount: paycheck.amount,
        description: cleanMerchantName(paycheck.description, input.ignoreWords),
        recurringItemId: paycheck.id,
      };
      const second = nextOccurrenceOnOrAfter(paycheck, addDays(first, 1));
      if (second) {
        const end = addDays(second, -1);
        const days = dayIndex(end, today);
        horizonEnd = days > MAX_HORIZON_DAYS ? addDays(today, MAX_HORIZON_DAYS)
          : days < DEFAULT_HORIZON_DAYS ? addDays(today, DEFAULT_HORIZON_DAYS) : end;
      }
    }
  }
  const horizonDays = dayIndex(horizonEnd, today);
  const daysUntilPayday = nextPayday ? Math.max(1, dayIndex(nextPayday.date, today)) : horizonDays;

  // Scheduled flows from tomorrow (today's are assumed to be in the balance or in duePayments)
  const itemById = new Map(scoped.map(i => [i.id, i]));
  const flows: PlanFlow[] = [];
  for (const item of scoped) {
    for (const p of projectRecurringItems([item], addDays(today, 1), addDays(horizonEnd, 1), input.amountFor)) {
      const idx = dayIndex(p.date, today);
      if (idx < 1 || idx > horizonDays) continue;
      flows.push({
        date: startOfDay(p.date),
        description: cleanMerchantName(item.description, input.ignoreWords),
        amount: p.amount,
        recurringItemId: item.id,
        priority: item.amount < 0 ? effectivePriority(item, input.categoryNames) : undefined,
        estimated: input.variableItemIds?.has(item.id) || undefined,
      });
    }
  }
  flows.sort((a, b) => a.date.getTime() - b.date.getTime());

  // Overdue / due-today bills not yet paid
  const overdue: PlanFlow[] = input.duePayments
    .filter(p => dayIndex(p.dueDate, today) <= 0)
    .map(p => {
      const item = itemById.get(p.recurringItemId) ?? active.find(i => i.id === p.recurringItemId);
      return {
        date: startOfDay(p.dueDate),
        description: cleanMerchantName(item?.description ?? p.description, input.ignoreWords),
        amount: -Math.abs(p.amount),
        recurringItemId: p.recurringItemId,
        priority: item ? effectivePriority(item, input.categoryNames) : 'important',
      };
    });
  const overdueTotal = overdue.reduce((s, f) => s - f.amount, 0);

  // Walk the window: balance if nothing extra is spent before payday, with
  // usual spending reserved from payday on.
  const daily = Math.max(0, input.everydaySpendingPerDay);
  const reserveFrom = nextPayday ? dayIndex(nextPayday.date, today) : horizonDays + 1;
  let balance = startingBalance - overdueTotal;
  let low = balance;
  let firstShortIdx: number | null = balance < input.cushion ? 0 : null;
  let lowIdx = 0;
  let fi = 0;
  let reserved = 0;
  let reservedAtLow = 0;
  for (let d = 1; d <= horizonDays; d++) {
    while (fi < flows.length && dayIndex(flows[fi].date, today) === d) {
      balance += flows[fi].amount;
      fi++;
    }
    if (d >= reserveFrom) { balance -= daily; reserved += daily; }
    if (balance < low) { low = balance; lowIdx = d; reservedAtLow = reserved; }
    if (firstShortIdx === null && balance < input.cushion) firstShortIdx = d;
  }

  const safeToSpend = Math.round(low - input.cushion);
  const usualSpendingUntilPayday = Math.round(daily * daysUntilPayday);
  const lowPointDate = addDays(today, lowIdx);
  const upToLow = flows.filter(f => dayIndex(f.date, today) <= lowIdx);

  let status: PlanStatus;
  if (safeToSpend < 0) status = 'shortfall';
  else if (safeToSpend < usualSpendingUntilPayday) status = 'tight';
  else status = 'healthy';

  const money = (c: number) => `$${Math.round(Math.abs(c) / 100).toLocaleString('en-US')}`;
  const paydayText = nextPayday
    ? nextPayday.date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
    : 'the next 30 days';
  let headline: string;
  if (status === 'shortfall') {
    headline = `You're ${money(safeToSpend)} short of covering your bills before ${lowPointDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}.`;
  } else if (status === 'tight') {
    headline = `${money(safeToSpend)} to spend until ${paydayText}. That's less than you usually spend (${money(usualSpendingUntilPayday)}), so go easy.`;
  } else {
    headline = `${money(safeToSpend)} to spend until ${paydayText}, after bills.`;
  }

  return {
    safeToSpend,
    perDay: nextPayday ? Math.round(safeToSpend / daysUntilPayday) : null,
    status,
    headline,
    today,
    nextPayday,
    daysUntilPayday,
    horizonEnd,
    usualSpendingUntilPayday,
    breakdown: {
      accounts: input.accounts,
      startingBalance,
      income: upToLow.filter(f => f.amount > 0),
      bills: upToLow.filter(f => f.amount < 0),
      overdue,
      reservedEverydaySpending: Math.round(reservedAtLow),
      cushion: input.cushion,
      lowPointDate,
      lowPointBalance: Math.round(low),
      firstShortDate: firstShortIdx === null ? null : addDays(today, firstShortIdx),
    },
    flows: [...overdue, ...flows],
  };
}

// ---------------------------------------------------------------------------
// Risk plan: which bills to pay first when money runs short
// ---------------------------------------------------------------------------

export const PRIORITY_ORDER: BillPriority[] = ['essential', 'important', 'flexible', 'optional'];

export const PRIORITY_LABELS: Record<BillPriority, string> = {
  essential: 'Must pay',
  important: 'Important',
  flexible: 'Can wait',
  optional: 'Can cut',
};

export type RiskAction = 'pay' | 'delay' | 'cut' | 'at-risk';

export interface RiskPlanItem {
  recurringItemId?: string;
  description: string;
  amount: number; // positive cents
  dueDate: Date;
  priority: BillPriority;
  action: RiskAction;
  /** e.g. "Pay on Dec 16", "Delay until after Dec 11 payday" */
  advice: string;
}

export interface RiskPlan {
  shortfall: number; // positive cents short before any changes
  items: RiskPlanItem[];
  /** Money freed by delaying/cutting */
  freed: number;
  /** Still short after delaying and cutting everything allowed */
  remainingShortfall: number;
  /** Max everyday spending per day until payday that keeps must-pay bills covered */
  everydayLimitPerDay: number | null;
  steps: string[];
}

/**
 * Pay bills in priority order. Bills that don't fit are delayed (can wait),
 * cut (can cut), or flagged at risk (must pay / important) with a call-ahead tip.
 */
export function buildRiskPlan(plan: SpendingPlan, cushion: number): RiskPlan {
  const today = plan.today;
  const horizonDays = dayIndex(plan.horizonEnd, today);
  const bills = plan.flows.filter(f => f.amount < 0);
  const income = plan.flows.filter(f => f.amount > 0);
  const paydayIdx = plan.nextPayday ? dayIndex(plan.nextPayday.date, today) : horizonDays + 1;
  const daily = Math.max(0, plan.usualSpendingUntilPayday / Math.max(1, plan.daysUntilPayday));
  const fmtDate = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

  // Lowest balance across the window with these bills paid (and extra spent up front)
  const lowest = (included: PlanFlow[], extraBefore = 0): number => {
    const events = [...income, ...included].sort((a, b) => a.date.getTime() - b.date.getTime());
    let bal = plan.breakdown.startingBalance - extraBefore;
    let low = bal;
    let ei = 0;
    for (let d = 0; d <= horizonDays; d++) {
      while (ei < events.length && Math.max(0, dayIndex(events[ei].date, today)) === d) {
        bal += events[ei].amount;
        ei++;
      }
      if (d >= paydayIdx) bal -= daily;
      if (bal < low) low = bal;
    }
    return low;
  };
  const feasible = (included: PlanFlow[], extraBefore = 0) => lowest(included, extraBefore) >= cushion;

  const rank = (p?: BillPriority) => PRIORITY_ORDER.indexOf(p ?? 'important');
  const ordered = [...bills].sort((a, b) => rank(a.priority) - rank(b.priority) || a.date.getTime() - b.date.getTime());
  const afterPayday = plan.nextPayday ? addDays(plan.nextPayday.date, 1) : null;
  const canDelay = (bill: PlanFlow) => !!afterPayday && bill.date < afterPayday;

  type Decision = { bill: PlanFlow; action: RiskAction; effective: PlanFlow | null };
  const decisions: Decision[] = [];
  const kept = () => decisions.filter(d => d.effective).map(d => d.effective as PlanFlow);

  // Pass 1: pay in priority order while it fits
  for (const bill of ordered) {
    const priority = bill.priority ?? 'important';
    if (feasible([...kept(), bill])) { decisions.push({ bill, action: 'pay', effective: bill }); continue; }
    if (priority === 'optional') { decisions.push({ bill, action: 'cut', effective: null }); continue; }
    if (priority === 'flexible' && canDelay(bill)) {
      const moved = { ...bill, date: afterPayday! };
      if (feasible([...kept(), moved])) { decisions.push({ bill, action: 'delay', effective: moved }); continue; }
    }
    decisions.push({ bill, action: 'at-risk', effective: null });
  }

  // Pass 2: a must-pay/important bill is short, so free money from lower priorities
  const urgentShort = decisions.some(d => d.action === 'at-risk' && rank(d.bill.priority) <= 1);
  if (urgentShort) {
    for (const d of decisions) {
      if (d.action !== 'pay') continue;
      const p = d.bill.priority ?? 'important';
      if (p === 'optional') { d.action = 'cut'; d.effective = null; }
      else if (p === 'flexible' && canDelay(d.bill)) { d.action = 'delay'; d.effective = { ...d.bill, date: afterPayday! }; }
    }
    for (const d of decisions) {
      if (d.action === 'at-risk' && feasible([...kept(), d.bill])) { d.action = 'pay'; d.effective = d.bill; }
    }
  }

  const fmtAdvice = (d: Decision): string => {
    const p = d.bill.priority ?? 'important';
    switch (d.action) {
      case 'pay': return dayIndex(d.bill.date, today) <= 0 ? 'Pay now' : `Pay on ${fmtDate(d.bill.date)}`;
      case 'cut': return 'Pause or cancel this until things are back on track';
      case 'delay': return `Delay until after your ${fmtDate(plan.nextPayday!.date)} paycheck`;
      default:
        return p === 'essential' || p === 'important'
          ? 'Not covered yet: call the company before the due date to ask for a short extension or payment plan'
          : 'Not covered: delay or skip this one';
    }
  };

  const items: RiskPlanItem[] = decisions.map(d => ({
    recurringItemId: d.bill.recurringItemId,
    description: d.bill.description,
    amount: -d.bill.amount,
    dueDate: d.bill.date,
    priority: d.bill.priority ?? 'important',
    action: d.action,
    advice: fmtAdvice(d),
  }));
  const freed = items.filter(i => i.action === 'cut' || i.action === 'delay').reduce((s, i) => s + i.amount, 0);

  // How much everyday spending fits before payday with the kept bills
  let limit: number | null = null;
  const keptBills = kept();
  if (plan.nextPayday && feasible(keptBills)) {
    let lo = 0;
    let hi = Math.max(0, plan.breakdown.startingBalance);
    for (let i = 0; i < 30; i++) {
      const mid = (lo + hi) / 2;
      if (feasible(keptBills, mid)) lo = mid; else hi = mid;
    }
    limit = Math.floor(lo / Math.max(1, plan.daysUntilPayday));
  }

  const atRisk = items.filter(i => i.action === 'at-risk');
  // Money still missing to also cover the at-risk bills
  const atRiskFlows = decisions.filter(d => d.action === 'at-risk').map(d => d.bill);
  const remainingShortfall = atRiskFlows.length ? Math.max(0, Math.round(cushion - lowest([...keptBills, ...atRiskFlows]))) : 0;
  items.sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime());

  const steps: string[] = [];
  const money = (c: number) => `$${Math.round(c / 100).toLocaleString('en-US')}`;
  if (limit !== null && limit > 0) steps.push(`Keep everyday spending under ${money(limit)}/day until payday`);
  const cuts = items.filter(i => i.action === 'cut');
  if (cuts.length) steps.push(`Pause ${cuts.map(c => c.description).join(', ')} (${money(cuts.reduce((s, c) => s + c.amount, 0))})`);
  const delays = items.filter(i => i.action === 'delay');
  if (delays.length) steps.push(`Delay ${delays.map(c => c.description).join(', ')} until after payday`);
  if (atRisk.length) steps.push(`Call ahead about ${atRisk.map(c => c.description).join(', ')}: you're ${money(remainingShortfall)} short of covering ${atRisk.length === 1 ? 'it' : 'them'}`);
  if (limit === 0 && atRisk.length) steps.unshift('Hold off on any non-essential spending until payday');

  return {
    shortfall: Math.max(0, -plan.safeToSpend),
    items,
    freed,
    remainingShortfall,
    everydayLimitPerDay: limit,
    steps,
  };
}

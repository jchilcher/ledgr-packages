import { summarizeEquityIncome, findEquityStandInItems, splitEsppDeposits, projectEsppPurchases } from '../engines/equity-income-engine';
import { forecastCashFlowForAccounts } from '../engines/cashflow-engine';
import { calculateSpendingPlan } from '../engines/spending-plan-engine';
import type { Account, RecurringItem } from '../types';

let seq = 0;
const at = (y: number, m: number, d: number) => new Date(y, m, d);
const deposit = (y: number, m: number, d: number, cents: number, desc = `MSPBNA ACH TRNSFR ${y}${m}${d} 1234567 000000000`) =>
  ({ id: `e${++seq}`, accountId: 'chk', date: at(y, m, d), amount: cents, description: desc, isHidden: false });

// Quarterly vests plus two ESPP sales a year; this year ~10% higher than last
const history = [
  deposit(2024, 2, 10, 400000), deposit(2024, 4, 21, 1000000), deposit(2024, 5, 10, 420000),
  deposit(2024, 8, 9, 600000), deposit(2024, 10, 20, 1000000), deposit(2024, 11, 6, 550000),
  deposit(2025, 2, 11, 440000), deposit(2025, 4, 21, 1100000), deposit(2025, 5, 11, 460000),
  deposit(2025, 8, 9, 660000), deposit(2025, 10, 21, 1100000), deposit(2025, 11, 5, 605000),
];

describe('stock-plan income', () => {
  it('learns the pattern and growth and projects each deposit with a range', () => {
    // Both 12-month windows are fully covered as of March 2026
    const s = summarizeEquityIncome(history, { asOf: at(2026, 2, 1) })!;
    expect(s.source).toBe('MSPBNA ACH TRNSFR');
    expect(s.last12).toBe(4365000);
    expect(s.prior12).toBe(3970000);
    expect(s.growth).toBeCloseTo(4365000 / 3970000, 4);
    expect(s.upcoming.map(u => u.date.getMonth())).toEqual([2, 4, 5, 8, 10, 11]);
    const march = s.upcoming[0];
    expect(march.expected).toBe(Math.round(440000 * s.growth));
    expect(march.low).toBeLessThan(march.expected);
    expect(march.high).toBeGreaterThan(march.expected);
    expect(s.expectedNext12).toBe(s.upcoming.reduce((a, u) => a + u.expected, 0));
    // predicting this year from last year (growth unknown then) was off by the 10% raise
    expect(s.backtestTotalError).toBeCloseTo(1 - 3970000 / 4365000, 3);
  });

  it('does not guess a growth rate without a full prior year', () => {
    const s = summarizeEquityIncome(history, { asOf: at(2025, 11, 9) })!;
    expect(s.prior12).toBeNull();
    expect(s.growth).toBe(1);
  });

  it('collapses the same transfer imported twice', () => {
    const twice = [...history, { ...history[history.length - 1], id: 'dup', description: 'MSPBNA     ACH TRNSFR 2025115 1234567 000000000' }];
    expect(summarizeEquityIncome(twice, { asOf: at(2025, 11, 9) })!.deposits).toHaveLength(history.length);
  });

  it('recognises fixed items that stand in for the deposits', () => {
    const items = [
      { id: 'b1', description: 'Bonus Q1', amount: 440000, frequency: 'yearly' as const, isActive: true },
      { id: 's2', description: 'Stocks Q2', amount: 1100000, frequency: 'yearly' as const, isActive: true },
      { id: 'pay', description: 'Payroll', amount: 250000, frequency: 'biweekly' as const, isActive: true },
    ];
    expect(findEquityStandInItems(items, history)).toEqual(['b1', 's2']);
  });

  it('projects stock deposits in the forecast without counting stand-ins twice', () => {
    const today = new Date();
    const y = today.getFullYear();
    const m = today.getMonth();
    const recent = [0, 3, 6, 9, 12, 15, 18, 21].map(k => deposit(y - 2 + Math.floor((m + k) / 12), (m + k) % 12, 10, 500000));
    const account = { id: 'chk', name: 'Checking', type: 'checking', balance: 100000 } as Account;
    const standIn: RecurringItem = {
      id: 'bonus', description: 'Bonus Q1', amount: 500000, frequency: 'yearly', startDate: at(y - 1, m, 10),
      nextOccurrence: new Date(y, m + 1, 10), accountId: 'chk', itemType: 'cashflow', enableReminders: false,
      autopay: false, isActive: true, createdAt: at(y - 1, 0, 1),
    };
    const s = summarizeEquityIncome(recent)!;
    const flows = s.upcoming.map(u => ({ date: u.date, description: 'Expected stock deposit', amount: u.expected, categoryId: null, source: 'trend' as const, confidence: 0.5 }));
    const fc = forecastCashFlowForAccounts([account], [standIn], recent.map(r => ({ ...r, categoryId: null, isRecurring: false, importSource: 'file' as const, createdAt: r.date })), [],
      { forecastDays: 120, granularity: 'daily', spendingModel: 'recurring' }, 0, undefined,
      { flows, excludeRecurringItemIds: new Set(['bonus']), excludeTransactionIds: new Set(recent.map(r => r.id)) });
    const deposits = fc.projections.flatMap(p => p.transactions).filter(t => t.amount > 0);
    expect(deposits.every(t => t.description === 'Expected stock deposit')).toBe(true);
    expect(deposits.length).toBeGreaterThan(0);

    // Safe to spend never counts it
    const plan = calculateSpendingPlan({
      today, accounts: [{ id: 'chk', name: 'Checking', balance: 100000 }], recurringItems: [standIn],
      duePayments: [], everydaySpendingPerDay: 0, cushion: 0, excludeRecurringItemIds: new Set(['bonus']),
    });
    expect(plan.flows.some(f => f.recurringItemId === 'bonus')).toBe(false);
  });
});

describe('ESPP purchases', () => {
  // Quarterly RSU vests (smaller) plus ESPP purchases in May and November (largest)
  const deps = [
    deposit(2025, 2, 8, 420000), deposit(2025, 4, 21, 1100000), deposit(2025, 5, 8, 410000), deposit(2025, 8, 8, 650000),
    deposit(2025, 10, 21, 1030000), deposit(2025, 11, 7, 600000),
    deposit(2026, 2, 6, 420000), deposit(2026, 4, 22, 1200000), deposit(2026, 5, 8, 410000), deposit(2026, 8, 8, 480000),
    deposit(2026, 10, 20, 1080000), deposit(2026, 11, 7, 460000),
  ];
  const asOf = at(2026, 11, 9);

  it('tells purchases apart from vests by size and recurring month', () => {
    const split = splitEsppDeposits(deps, asOf);
    expect(split.purchaseMonths).toEqual([4, 10]);
    expect(split.purchases.map(p => p.amount)).toEqual([1100000, 1030000, 1200000, 1080000]);
  });

  it('estimates from the latest purchases, not the same month last year', () => {
    const p = projectEsppPurchases(deps, { asOf })!;
    expect(p.basis).toBe('recent');
    // last two purchases: 12,000 (May) and 10,800 (Nov); the lower one is the baseline
    expect(p.upcoming.map(u => [u.date.getMonth(), u.expected])).toEqual([[4, 1080000], [10, 1080000]]);
    expect(p.upcoming[0].expected).not.toBe(1200000); // not last May's amount
    expect(p.contributionPerPeriod).toBe(Math.round(1080000 * 0.85));
  });

  it('uses the entered contribution: at least contributions / 0.85, less the learned tax sale', () => {
    // $8,000 contributed per period; purchases returned 1.35x, 1.29x, 1.50x, 1.35x of contributions
    const p = projectEsppPurchases(deps, { asOf, contributionPerPeriod: 800000 })!;
    expect(p.basis).toBe('contribution');
    const floor = 800000 / 0.85;
    // lowest recent payout vs the floor: no tax share when payouts beat the floor
    expect(p.taxShare).toBe(0);
    expect(p.upcoming[0].expected).toBe(Math.round(floor));
    expect(p.upcoming[0].low).toBeLessThan(p.upcoming[0].expected);
    expect(p.upcoming[0].high).toBeGreaterThan(p.upcoming[0].expected);
  });

  it('learns the tax sale when payouts fall short of the floor', () => {
    const p = projectEsppPurchases(deps, { asOf, contributionPerPeriod: 1000000 })!;
    // floor 11,765; lowest recent payout 10,300 -> ~12% sold for taxes
    expect(p.taxShare).toBeCloseTo(1 - 1030000 / (1000000 / 0.85), 3);
    expect(p.upcoming[0].expected).toBe(Math.round((1000000 / 0.85) * (1 - p.taxShare)));
  });
});

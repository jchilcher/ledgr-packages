import { planDuplicateRepair } from '../engines/duplicate-engine';
import { buildBillHistory, buildBillEstimator, makeRecurringAmountFn } from '../engines/bill-estimate-engine';
import { projectRecurringItems } from '../engines/cashflow-engine';
import { calculateSpendingPlan } from '../engines/spending-plan-engine';
import { cleanMerchantName, merchantKey } from '../merchant';
import { planRecurringMaintenance } from '../engines/recurring-maintenance-engine';
import type { RecurringItem } from '../types';

let seq = 0;
const at = (y: number, m: number, d: number) => new Date(y, m, d);

describe('planDuplicateRepair', () => {
  const imported = (when: Date) => ({ createdAt: when });
  const feb = new Date(2026, 1, 8, 10);
  const aug = new Date(2026, 7, 1, 9);
  const row = (description: string, amount: number, createdAt: Date, extra: Record<string, unknown> = {}) => ({
    id: `r${++seq}`, accountId: 'chk', date: at(2025, 0, 21), description, amount, ...imported(createdAt), ...extra,
  });

  it('finds a statement imported twice with different spacing and keeps the copy you edited', () => {
    const a = row('APX SUREPAY-S1 250121 XXXXX0000', -15000, feb);
    const b = row('APX              SUREPAY-S1 250121       XXXXX0000', -15000, aug, { categorySource: 'manual', categoryId: 'util' });
    const plan = planDuplicateRepair([a, b]);
    expect(plan.summary.rowsToRemove).toBe(1);
    expect(plan.merges).toEqual([{ keepId: b.id, removeId: a.id }]);
    expect(plan.summary.extraSpending).toBe(15000);
  });

  it('keeps two identical purchases that arrived in one import', () => {
    const c1 = row('BLUE DOOR COFFEE', -650, feb);
    const c2 = row('BLUE DOOR COFFEE', -650, new Date(feb.getTime() + 2000));
    const c3 = row('BLUE  DOOR COFFEE', -650, aug); // one re-imported copy
    const plan = planDuplicateRepair([c1, c2, c3]);
    expect(plan.summary.rowsToRemove).toBe(1);
    expect(plan.groups[0].keepIds).toHaveLength(2);
  });

  it('carries a transfer flag and links over to the kept copy', () => {
    const flagged = row('SAVE AS YOU GO TRANSFER', -100, feb, { isInternalTransfer: true });
    const linked = row('SAVE  AS YOU GO TRANSFER', -100, aug);
    const plan = planDuplicateRepair([flagged, linked], { referenced: new Set([linked.id]) });
    expect(plan.merges).toEqual([{ keepId: linked.id, removeId: flagged.id }]);
    expect(plan.keeperUpdates).toEqual([{ id: linked.id, isInternalTransfer: true }]);
    // The unflagged twin was still counted as spending; after the merge it isn't
    expect(plan.summary.extraSpending).toBe(100);
  });
});

describe('merchant names with a phone number before the state', () => {
  it('keeps the merchant when a phone number sits where the city usually is', () => {
    const d = 'RECURRING PAYMENT AUTHORIZED ON 11/09 Google YouTubePrem 650-2530000 CA S000000000000000 CARD 0000';
    expect(merchantKey(d)).toBe('GOOGLE YOUTUBEPREM');
    expect(cleanMerchantName('PURCHASE AUTHORIZED ON 10/30 SAFEWAY #1000 SALEM MA S000000000000000 CARD 0000')).toBe('Safeway');
  });
});

describe('newer card export format and truncated names', () => {
  it('cleans "PURCHASE <merchant> <city> <state> CARD1234" lines', () => {
    expect(cleanMerchantName('PURCHASE BURGER KING SPRINGFIELD AZ CARD0000')).toBe('Burger King');
    expect(merchantKey('PURCHASE FRYS #1000 SPRINGFIELD AZ CARD0000')).toBe('FRYS');
  });

  it('matches a subscription whose bank name truncates words, even after a price change', () => {
    const item: RecurringItem = {
      id: 'yt', description: 'YouTube Premium', amount: -1515, frequency: 'monthly', startDate: at(2026, 0, 10),
      nextOccurrence: at(2026, 10, 10), itemType: 'subscription', enableReminders: true, autopay: true, isActive: true, createdAt: at(2026, 0, 1),
    };
    const charge = {
      id: 'g1', accountId: 'chk', date: at(2026, 10, 10), amount: -1732, isRecurring: false, importSource: 'file' as const, createdAt: at(2026, 10, 11),
      description: 'RECURRING PAYMENT AUTHORIZED ON 11/09 Google YouTubePrem 650-2530000 CA S000000000000000 CARD 0000',
    };
    const plan = planRecurringMaintenance({
      items: [item],
      payments: [{ id: 'p', recurringItemId: 'yt', dueDate: at(2026, 10, 10), amount: -1515, status: 'overdue', createdAt: at(2026, 10, 1) }],
      transactions: [charge],
      today: at(2026, 11, 9),
    });
    expect(plan.paymentMatches.map(m => m.transactionId)).toEqual(['g1']);
  });
});

describe('bill estimates', () => {
  // Electricity in a hot climate: low in winter, high in summer, a little higher each year
  const srp: Array<[number, number, number]> = [
    [2024, 6, 29000], [2024, 7, 33500], [2024, 8, 28900], [2024, 9, 23500], [2024, 10, 18900], [2024, 11, 13100],
    [2025, 0, 15600], [2025, 1, 15100], [2025, 2, 14100], [2025, 3, 15400], [2025, 4, 14800], [2025, 5, 22300],
    [2025, 6, 27400], [2025, 7, 30300], [2025, 8, 33100], [2025, 9, 24500], [2025, 10, 18500], [2025, 11, 15300],
    [2026, 0, 17400], [2026, 1, 15900], [2026, 2, 13900], [2026, 3, 17400], [2026, 4, 17000], [2026, 5, 22400],
    [2026, 6, 26300], [2026, 7, 30700], [2026, 8, 36200], [2026, 9, 27300], [2026, 10, 19800],
  ];
  const txs = (rows: Array<[number, number, number]>, desc: string, day = 20) =>
    rows.map(([y, m, a]) => ({ id: `t${++seq}`, date: at(y, m, day), amount: -a, description: desc, isHidden: false }));

  it('learns the season for usage-based bills', () => {
    const history = buildBillHistory({ description: 'Apx Surepay', amount: -27300 }, txs(srp, 'APX SUREPAY-S1 261120 XXXXX0000'));
    const est = buildBillEstimator(history, 'monthly')!;
    expect(est.kind).toBe('seasonal');
    const dec = est.amountOn(at(2026, 11, 20));
    const jul = est.amountOn(at(2027, 6, 20));
    expect(dec).toBeGreaterThan(15000);
    expect(dec).toBeLessThan(21000);     // last December was $170, not the $303 of October
    expect(jul).toBeGreaterThan(28000);  // summer is high again
    expect(est.backtestError!).toBeLessThan(0.1);
    expect(est.low).toBeLessThan(est.high);
  });

  it('collapses the same payment imported twice', () => {
    const once = txs(srp.slice(-3), 'APX SUREPAY-S1 XXXXX0000');
    const twice = [...once, ...once.map(t => ({ ...t, id: `t${++seq}`, description: 'APX     SUREPAY-S1 XXXXX0000' }))];
    expect(buildBillHistory({ description: 'Apx Surepay', amount: -1 }, twice)).toHaveLength(3);
  });

  it('treats steady bills as fixed and leaves yearly items alone', () => {
    const steady = txs([[2026, 6, 6914], [2026, 7, 6914], [2026, 8, 6914], [2026, 9, 6914]], 'COX COMM ATL');
    expect(buildBillEstimator(buildBillHistory({ description: 'Cox', amount: -6914 }, steady), 'monthly')!.kind).toBe('fixed');
    expect(buildBillEstimator(buildBillHistory({ description: 'Cox', amount: -6914 }, steady), 'yearly')).toBeNull();
  });

  it('uses linked payments for a renamed bill only when its name finds nothing', () => {
    const paid = txs([[2026, 8, 241300], [2026, 9, 241300], [2026, 10, 241300]], 'ACME MTG PYT', 16);
    const history = buildBillHistory({ description: 'House', amount: -241300 }, paid, { linkedTransactionIds: new Set(paid.map(p => p.id)) });
    expect(history).toHaveLength(3);
  });

  it('feeds per-month estimates into projections and safe to spend', () => {
    const est = buildBillEstimator(buildBillHistory({ description: 'Apx Surepay', amount: -27300 }, txs(srp, 'APX SUREPAY-S1')), 'monthly')!;
    const item: RecurringItem = {
      id: 'srp', description: 'Apx Surepay', amount: -27300, frequency: 'monthly', startDate: at(2024, 6, 20),
      nextOccurrence: at(2026, 11, 20), accountId: 'chk', itemType: 'bill', enableReminders: true, autopay: true,
      isActive: true, createdAt: at(2024, 6, 1),
    };
    const amountFor = makeRecurringAmountFn(new Map([['srp', est]]));
    const [dec, jan] = projectRecurringItems([item], at(2026, 11, 1), at(2027, 0, 31), amountFor);
    expect(-dec.amount).toBe(est.amountOn(at(2026, 11, 20)));
    expect(-jan.amount).toBe(est.amountOn(at(2027, 0, 20)));
    expect(-dec.amount).toBeLessThan(27300);

    const plan = calculateSpendingPlan({
      today: at(2026, 11, 1),
      accounts: [{ id: 'chk', name: 'Checking', balance: 100000 }],
      recurringItems: [item],
      duePayments: [],
      everydaySpendingPerDay: 0,
      cushion: 0,
      amountFor,
      variableItemIds: new Set(['srp']),
    });
    const bill = plan.flows.find(f => f.recurringItemId === 'srp')!;
    expect(bill.amount).toBe(dec.amount);
    expect(bill.estimated).toBe(true);
  });
});


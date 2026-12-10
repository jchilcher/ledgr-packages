import { merchantKey, cleanMerchantName, merchantNoiseWords } from '../merchant';
import { CategoryLearner, AUTO_APPLY_CONFIDENCE } from '../engines/category-learner';
import { planRecurringMaintenance, nextOccurrenceOnOrAfter } from '../engines/recurring-maintenance-engine';
import { calculateSpendingPlan, buildRiskPlan, defaultBillPriority, findPaycheckItem } from '../engines/spending-plan-engine';
import { extractPattern, matchesPattern } from '../engines/categorization-engine';
import type { RecurringItem, RecurringPayment, Transaction } from '../types';

const WF = (merchant: string, date = '10/30') =>
  `PURCHASE                                AUTHORIZED ON   ${date} ${merchant}        SALEM          MA  S000000000000000   CARD 0000`;

let seq = 0;
function tx(description: string, amount: number, date: Date, extra: Partial<Transaction> = {}): Transaction {
  return { id: `t${++seq}`, accountId: 'chk', date, description, amount, categoryId: null, isRecurring: false, importSource: 'file', createdAt: date, ...extra };
}

function item(extra: Partial<RecurringItem>): RecurringItem {
  return {
    id: `i${++seq}`, description: 'Bill', amount: -10000, frequency: 'monthly',
    startDate: new Date(2025, 0, 1), nextOccurrence: new Date(2026, 1, 16),
    accountId: 'chk', itemType: 'bill', enableReminders: true, autopay: false, isActive: true,
    createdAt: new Date(2025, 0, 1), ...extra,
  };
}

describe('merchant names', () => {
  it('strips bank boilerplate, ids, card numbers and location', () => {
    expect(merchantKey(WF('BURGER KING #1000'))).toBe('BURGER KING');
    expect(cleanMerchantName(WF('BURGER KING #1000'))).toBe('Burger King');
    expect(cleanMerchantName(WF('TST*LENNYS BURGER-'))).toBe('Lennys Burger');
    expect(cleanMerchantName('APX              SUREPAY-S1 261120       XXXXX0000 SMITH JOHN')).toBe('Apx Surepay');
  });

  it("drops the account holder's name that trails many merchants", () => {
    const txs = ['GUARD INS', 'APX SUREPAY', 'DEPT EDUCATION', 'ACME CORP PAYROLL', 'CITY OF SALEM'].map(m =>
      ({ description: `${m} PAYMENT 0001 SMITH JOHN` }));
    const noise = merchantNoiseWords(txs);
    expect(cleanMerchantName('GUARD INS PAYMENT 000000 0000000000-0000 SMITH JOHN', noise)).toBe('Guard Ins');
    expect(cleanMerchantName('CITY OF SALEM CHECKPYMT 261111 SMITH JOHN', noise)).toBe('City of Salem');
  });
});

describe('rules', () => {
  it('builds a rule from the merchant, not the boilerplate', () => {
    expect(extractPattern(WF('BURGER KING #1000'))).toBe('burger king');
  });

  it('matches across padded spaces', () => {
    expect(matchesPattern('APX              SUREPAY-S1 261120', 'apx surepay')).toBe(true);
  });
});

describe('CategoryLearner', () => {
  const history = [
    tx(WF('BURGER KING #1000'), -900, new Date(2026, 0, 1), { categoryId: 'dining' }),
    tx(WF('BURGER KING #1000'), -1100, new Date(2026, 0, 8), { categoryId: 'dining' }),
    tx(WF('BURGER KING #1111'), -700, new Date(2026, 0, 15), { categoryId: 'dining' }),
    tx(WF('SAFEWAY #1000'), -8000, new Date(2026, 0, 2), { categoryId: 'groceries' }),
    tx(WF('SAFEWAY #1000'), -6000, new Date(2026, 0, 9), { categoryId: 'groceries' }),
    tx(WF('WHATABURGER 22'), -1200, new Date(2026, 0, 3), { categoryId: 'dining' }),
    tx('ACME CORP PAYROLL 260206', 250000, new Date(2026, 0, 3), { categoryId: 'income' }),
    tx(WF('MYSTERY SHOP'), -500, new Date(2026, 0, 3), { categoryId: 'uncat' }),
  ];
  const learner = CategoryLearner.train(history, ['uncat']);

  it('auto-files merchants you have categorised before', () => {
    const p = learner.predict(WF('BURGER KING #99999', '11/02'), -1300)!;
    expect(p).toMatchObject({ categoryId: 'dining', source: 'merchant', evidence: 3 });
    expect(p.confidence).toBeGreaterThanOrEqual(AUTO_APPLY_CONFIDENCE);
    expect(p.reason).toContain('Burger King');
  });

  it('only suggests (never auto-files) from words alone', () => {
    const p = learner.predict(WF('BURGER BARN'), -1500)!;
    expect(p.categoryId).toBe('dining');
    expect(p.source).toBe('keywords');
    expect(p.confidence).toBeLessThan(AUTO_APPLY_CONFIDENCE);
  });

  it('keeps income and spending apart, and ignores the Uncategorized bucket', () => {
    expect(learner.predict('ACME CORP PAYROLL 261120', 250000)!.categoryId).toBe('income');
    expect(learner.predict(WF('MYSTERY SHOP'), -500)).toBeNull();
  });
});

describe('recurring maintenance', () => {
  const today = new Date(2026, 11, 1);

  it('rolls a stale next date forward on its own schedule', () => {
    const mortgage = item({ nextOccurrence: new Date(2026, 1, 16) });
    expect(nextOccurrenceOnOrAfter(mortgage, today)).toEqual(new Date(2026, 11, 16));
    const plan = planRecurringMaintenance({ items: [mortgage], payments: [], transactions: [], today });
    expect(plan.nextOccurrenceUpdates).toEqual([{ itemId: mortgage.id, nextOccurrence: new Date(2026, 11, 16) }]);
  });

  it('marks payments paid from matching transactions and updates a drifting amount', () => {
    const mortgage = item({ description: 'Mortgage', amount: -237800, categoryId: 'housing', nextOccurrence: new Date(2026, 11, 16) });
    const payments: RecurringPayment[] = [9, 10, 11].map(m => ({
      id: `p${m}`, recurringItemId: mortgage.id, dueDate: new Date(2026, m - 1, 16), amount: -237800, status: 'overdue', createdAt: today,
    }));
    const transactions = [9, 10, 11].map(m => tx('ACME MORTGAGE MTG PYT 091426 0000000000', -241300, new Date(2026, m - 1, 14)));
    const plan = planRecurringMaintenance({ items: [mortgage], payments, transactions, today });
    expect(plan.paymentMatches.map(m => m.paymentId).sort()).toEqual(['p10', 'p11', 'p9']);
    expect(plan.amountUpdates).toEqual([{ itemId: mortgage.id, amount: -241300, previous: -237800 }]);
    expect(plan.stalePaymentIds).toEqual([]);
  });

  it('retires long-overdue payments that never showed up, and flags duplicates', () => {
    const water = item({ description: 'CITY OF SALEM CHECKPYMT', nextOccurrence: new Date(2026, 11, 11), amount: -17400 });
    const water2 = item({ description: 'CITY OF SALEM CHECKPYMT 260108', nextOccurrence: new Date(2026, 11, 10), amount: -23410, accountId: null });
    const old: RecurringPayment = { id: 'old', recurringItemId: water.id, dueDate: new Date(2026, 5, 11), amount: -17400, status: 'overdue', createdAt: today };
    const plan = planRecurringMaintenance({ items: [water, water2], payments: [old], transactions: [], today });
    expect(plan.stalePaymentIds).toEqual(['old']);
    expect(plan.possibleDuplicates).toHaveLength(1);
  });

  it('does not flag separate yearly items on different dates as duplicates', () => {
    const q1 = item({ description: 'Bonus Q1', amount: 400000, frequency: 'yearly', itemType: 'cashflow', nextOccurrence: new Date(2027, 2, 11) });
    const q2 = item({ description: 'Bonus Q2', amount: 420000, frequency: 'yearly', itemType: 'cashflow', nextOccurrence: new Date(2027, 5, 11) });
    expect(planRecurringMaintenance({ items: [q1, q2], payments: [], transactions: [], today }).possibleDuplicates).toEqual([]);
  });
});

describe('spending plan (safe to spend until payday)', () => {
  const today = new Date(2026, 11, 1);
  const pay = item({ description: 'ACME PAYROLL', amount: 250000, frequency: 'biweekly', itemType: 'cashflow', nextOccurrence: new Date(2026, 11, 11) });
  const mortgage = item({ description: 'Mortgage', amount: -241300, nextOccurrence: new Date(2026, 11, 16) });
  const insurance = item({ description: 'Guard Insurance', amount: -10300, nextOccurrence: new Date(2026, 11, 2) });
  const netflix = item({ description: 'Netflix', amount: -1999, itemType: 'subscription', nextOccurrence: new Date(2026, 11, 5) });

  it('keeps enough for bills after payday that the paycheck alone cannot cover', () => {
    const plan = calculateSpendingPlan({
      today,
      accounts: [{ id: 'chk', name: 'Checking', balance: 154200 }],
      recurringItems: [pay, mortgage, insurance, netflix],
      duePayments: [],
      everydaySpendingPerDay: 5000,
      cushion: 10000,
    });
    expect(plan.nextPayday?.date).toEqual(new Date(2026, 11, 11));
    expect(plan.daysUntilPayday).toBe(10);
    // 154200 - 10300 - 1999 + 250000 - 241300 = 125800, minus usual spending for the
    // next pay period (Dec 11..24, 14 days x 5000) = 62800 on Dec 24, the day before the next paycheck
    // Window is at least 30 days so a bill due on the 1st is never missed
    expect(plan.horizonEnd).toEqual(new Date(2026, 11, 31));
    expect(plan.breakdown.lowPointDate).toEqual(new Date(2026, 11, 24));
    expect(plan.breakdown.lowPointBalance).toBe(62800);
    expect(plan.breakdown.reservedEverydaySpending).toBe(70000);
    expect(plan.safeToSpend).toBe(53800);
    expect(plan.usualSpendingUntilPayday).toBe(50000);
    expect(plan.status).toBe('healthy');
    expect(plan.perDay).toBe(5400);
  });

  it('goes into risk mode with a priority-ordered plan when bills do not fit', () => {
    const plan = calculateSpendingPlan({
      today,
      accounts: [{ id: 'chk', name: 'Checking', balance: 20000 }],
      recurringItems: [pay, mortgage, insurance, netflix],
      duePayments: [],
      everydaySpendingPerDay: 3000,
      cushion: 0,
    });
    expect(plan.status).toBe('shortfall');
    expect(plan.headline).toMatch(/short/);
    // the mortgage on Dec 16 is the first day the balance drops below the cushion
    expect(plan.breakdown.firstShortDate).toEqual(new Date(2026, 11, 16));
    const risk = buildRiskPlan(plan, 0);
    const byName = Object.fromEntries(risk.items.map(i => [i.description, i]));
    expect(byName['Guard Insurance'].action).toBe('pay');
    // The mortgage can't be fully covered, so the optional subscription is paused to help
    expect(byName['Netflix'].action).toBe('cut');
    expect(byName['Mortgage'].action).toBe('at-risk');
    expect(risk.remainingShortfall).toBeGreaterThan(0);
    expect(risk.remainingShortfall).toBeLessThan(241300);
    expect(risk.steps.join(' ')).toMatch(/Netflix/);
    expect(risk.steps.join(' ')).toMatch(/Mortgage/);
  });

  it('guesses sensible default priorities', () => {
    expect(defaultBillPriority({ description: 'ACME MORTGAGE', itemType: 'bill' })).toBe('essential');
    expect(defaultBillPriority({ description: 'APX SUREPAY', itemType: 'bill' }, 'Utilities')).toBe('essential');
    expect(defaultBillPriority({ description: 'Netflix', itemType: 'subscription' })).toBe('optional');
    expect(defaultBillPriority({ description: 'Gym', itemType: 'bill' })).toBe('important');
  });

  it('uses the largest regular income as the paycheck', () => {
    const bonus = item({ description: 'Bonus', amount: 600000, frequency: 'yearly', itemType: 'cashflow' });
    const side = item({ description: 'Side gig', amount: 30000, frequency: 'weekly', itemType: 'cashflow' });
    expect(findPaycheckItem([bonus, side, pay])?.id).toBe(pay.id);
  });
});

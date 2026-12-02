import { findTransferPairs } from '../engines/transfer-matching-engine';
import { generatePayments } from '../engines/recurring-payment-engine';
import { calculateSpendingVelocity } from '../engines/spending-velocity-engine';
import { addMonthsClamped } from '../utils';
import type { Transaction, RecurringItem, RecurringPayment, Category } from '../types';

let seq = 0;
function tx(accountId: string, date: Date, amount: number, description: string, extra: Partial<Transaction> = {}): Transaction {
  return {
    id: `tx-${++seq}`,
    accountId,
    date,
    description,
    amount,
    categoryId: null,
    isRecurring: false,
    importSource: 'file',
    createdAt: new Date(),
    ...extra,
  };
}

const accounts = [
  { id: 'chk', type: 'checking' as const },
  { id: 'card', type: 'credit' as const },
  { id: 'sav', type: 'savings' as const },
];

describe('addMonthsClamped', () => {
  it('clamps to the end of short months instead of overflowing', () => {
    expect(addMonthsClamped(new Date(2026, 0, 31), 1)).toEqual(new Date(2026, 1, 28));
    expect(addMonthsClamped(new Date(2028, 0, 31), 1)).toEqual(new Date(2028, 1, 29));
    expect(addMonthsClamped(new Date(2026, 10, 30), 3)).toEqual(new Date(2027, 1, 28));
  });

  it('lands on an explicit day of month', () => {
    expect(addMonthsClamped(new Date(2026, 1, 28), 1, 31)).toEqual(new Date(2026, 2, 31));
  });

  it('handles negative offsets across years', () => {
    expect(addMonthsClamped(new Date(2026, 2, 31), -13)).toEqual(new Date(2025, 1, 28));
  });
});

describe('findTransferPairs', () => {
  it('pairs a checking card payment with the card-side credit posted days earlier', () => {
    const out = tx('chk', new Date(2025, 8, 16), -83440, 'CHASE CREDIT CRD EPAY 240913');
    const inn = tx('card', new Date(2025, 8, 13), 83440, 'Payment Thank You-Mobile');
    const pairs = findTransferPairs([out, inn], accounts);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ confidence: 'high', reason: 'Credit card payment', daysApart: -3 });
    expect(pairs[0].outflow.id).toBe(out.id);
    expect(pairs[0].inflow.id).toBe(inn.id);
  });

  it('ignores same-account matches, distant dates, and hidden transactions', () => {
    const pairs = findTransferPairs([
      tx('chk', new Date(2026, 0, 1), -5000, 'Transfer out'),
      tx('chk', new Date(2026, 0, 1), 5000, 'Transfer in'),
      tx('chk', new Date(2026, 0, 10), -7000, 'Transfer to savings'),
      tx('sav', new Date(2026, 0, 20), 7000, 'Transfer from checking'),
      tx('chk', new Date(2026, 1, 1), -9000, 'Transfer to savings'),
      tx('sav', new Date(2026, 1, 1), 9000, 'Transfer from checking', { isHidden: true }),
    ], accounts);
    expect(pairs).toHaveLength(0);
  });

  it('uses each transaction once and prefers the closest date', () => {
    const out1 = tx('chk', new Date(2026, 0, 5), -100, 'SAVE AS YOU GO TRANSFER DEBIT');
    const out2 = tx('chk', new Date(2026, 0, 8), -100, 'SAVE AS YOU GO TRANSFER DEBIT');
    const in1 = tx('sav', new Date(2026, 0, 6), 100, 'SAVE AS YOU GO TRANSFER CREDIT');
    const in2 = tx('sav', new Date(2026, 0, 9), 100, 'SAVE AS YOU GO TRANSFER CREDIT');
    const pairs = findTransferPairs([out2, in2, out1, in1], accounts);
    expect(pairs).toHaveLength(2);
    const byOut = new Map(pairs.map(p => [p.outflow.id, p.inflow.id]));
    expect(byOut.get(out1.id)).toBe(in1.id);
    expect(byOut.get(out2.id)).toBe(in2.id);
  });

  it('marks coincidental matches without transfer wording as medium confidence', () => {
    const pairs = findTransferPairs([
      tx('chk', new Date(2026, 0, 5), -1619, 'NETFLIX.COM'),
      tx('card', new Date(2026, 0, 6), 1619, 'AMAZON MKTPL REFUND'),
    ], accounts);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].confidence).toBe('medium');
  });

  it('skips pairs already flagged on both sides unless asked', () => {
    const list = [
      tx('chk', new Date(2026, 0, 5), -2500, 'Transfer', { isInternalTransfer: true }),
      tx('sav', new Date(2026, 0, 5), 2500, 'Transfer', { isInternalTransfer: true }),
    ];
    expect(findTransferPairs(list, accounts)).toHaveLength(0);
    expect(findTransferPairs(list, accounts, { includeFlagged: true })).toHaveLength(1);
  });
});

describe('generatePayments', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(2026, 0, 20, 12));
  });
  afterEach(() => jest.useRealTimers());

  function run(item: Partial<RecurringItem>, existing: RecurringPayment[] = []) {
    const created: Array<Omit<RecurringPayment, 'id' | 'createdAt'>> = [];
    const updated: Array<[string, Partial<RecurringPayment>]> = [];
    const full: RecurringItem = {
      id: 'item-1', description: 'Rent', amount: -100000, frequency: 'monthly',
      startDate: new Date(2025, 9, 31), nextOccurrence: new Date(2026, 0, 31),
      itemType: 'bill', enableReminders: true, autopay: false, isActive: true, createdAt: new Date(),
      ...item,
    };
    generatePayments({
      getActiveRecurringItems: () => [full],
      getPaymentsForItem: () => existing,
      createPayment: p => { created.push(p); return { ...p, id: 'p', createdAt: new Date() } as RecurringPayment; },
      updatePayment: (id, u) => { updated.push([id, u]); },
    });
    return { created, updated };
  }

  it('creates a February payment for a bill due on the 31st', () => {
    jest.setSystemTime(new Date(2026, 0, 31, 12)); // generates through Feb 28
    const { created } = run({});
    // Old behaviour: Jan 31 -> setMonth overflow to Mar 3 -> clamped to Mar 31, skipping February
    expect(created.map(p => p.dueDate)).toEqual([new Date(2026, 0, 31), new Date(2026, 1, 28)]);
  });

  it('creates every weekly occurrence, not one per month', () => {
    const { created } = run({ frequency: 'weekly', nextOccurrence: new Date(2026, 0, 21), startDate: new Date(2026, 0, 7) });
    expect(created.map(p => (p.dueDate as Date).getDate())).toEqual([21, 28, 4, 11, 18]);
  });

  it('does not mark a payment due today as overdue', () => {
    const today: RecurringPayment = { id: 'due-today', recurringItemId: 'item-1', dueDate: new Date(2026, 0, 20), amount: -100000, status: 'pending', createdAt: new Date() };
    const past: RecurringPayment = { id: 'due-past', recurringItemId: 'item-1', dueDate: new Date(2026, 0, 19), amount: -100000, status: 'pending', createdAt: new Date() };
    const { updated } = run({}, [today, past]);
    expect(updated.map(([id]) => id)).toEqual(['due-past']);
  });
});

describe('calculateSpendingVelocity periods', () => {
  afterEach(() => jest.useRealTimers());

  it('ends a weekly period that starts in the previous month on the right Saturday', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(2026, 11, 1, 12)); // Tue Dec 1 2026; week starts Sun Nov 29
    const cat: Category = { id: 'food', name: 'Food', type: 'expense', isDefault: false };
    const report = calculateSpendingVelocity([], [{ id: 'g', categoryId: 'food', amount: 10000, period: 'weekly' }], [cat], 'weekly');
    expect(report.period.startDate).toEqual(new Date(2026, 10, 29));
    expect(report.period.endDate).toEqual(new Date(2026, 11, 5, 23, 59, 59, 999));
  });

  it('keeps the monthly period in the current month on the 31st', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(2026, 0, 31, 12));
    const report = calculateSpendingVelocity([], [], [], 'monthly');
    expect(report.period.endDate).toEqual(new Date(2026, 0, 31, 23, 59, 59, 999));
  });

  it('excludes transfers and hidden transactions from budget spending', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(2026, 0, 15, 12));
    const cat: Category = { id: 'food', name: 'Food', type: 'expense', isDefault: false };
    const report = calculateSpendingVelocity([
      tx('chk', new Date(2026, 0, 2), -1000, 'Groceries', { categoryId: 'food' }),
      tx('chk', new Date(2026, 0, 3), -5000, 'Moved', { categoryId: 'food', isInternalTransfer: true }),
      tx('chk', new Date(2026, 0, 4), -7000, 'Hidden', { categoryId: 'food', isHidden: true }),
    ], [{ id: 'g', categoryId: 'food', amount: 50000, period: 'monthly' }], [cat], 'monthly');
    expect(report.velocities[0].currentSpent).toBe(1000);
  });
});

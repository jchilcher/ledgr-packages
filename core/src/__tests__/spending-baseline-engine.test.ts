import {
  addRecurringInterval,
  calculateSpendingBaseline,
  recurringOccurrencesInWindow,
} from '../engines/spending-baseline-engine'
import { forecastCashFlowForAccounts } from '../engines/cashflow-engine'
import { Account, Category, RecurringItem, Transaction } from '../types'

const DAY = 24 * 60 * 60 * 1000
const AVG_MONTH = 365.25 / 12
const AS_OF = new Date(2026, 5, 15, 12) // Jun 15 2026, local noon

function daysAgo(n: number): Date {
  const d = new Date(AS_OF)
  d.setHours(12, 0, 0, 0)
  return new Date(d.getTime() - n * DAY)
}

let txId = 0
function tx(partial: Partial<Transaction> & { amount: number; date: Date }): Transaction {
  return {
    id: `t${++txId}`,
    accountId: 'acc1',
    description: 'tx',
    categoryId: null,
    isRecurring: false,
    importSource: 'csv',
    createdAt: new Date(),
    ...partial,
  } as Transaction
}

function recurring(partial: Partial<RecurringItem>): RecurringItem {
  return {
    id: 'r1',
    description: 'Rent',
    amount: -150000,
    frequency: 'monthly',
    startDate: new Date(2020, 0, 1),
    nextOccurrence: new Date(2026, 6, 1),
    accountId: 'acc1',
    categoryId: 'housing',
    itemType: 'bill',
    enableReminders: false,
    autopay: false,
    isActive: true,
    createdAt: new Date(),
    ...partial,
  } as RecurringItem
}

describe('addRecurringInterval', () => {
  it('clamps month-end dates instead of overflowing', () => {
    const jan31 = new Date(Date.UTC(2026, 0, 31))
    expect(addRecurringInterval(jan31, 'monthly', 1).toISOString().slice(0, 10)).toBe('2026-02-28')
    // Computed from anchor, so March is still the 31st (no drift)
    expect(addRecurringInterval(jan31, 'monthly', 2).toISOString().slice(0, 10)).toBe('2026-03-31')
    expect(addRecurringInterval(jan31, 'monthly', -2).toISOString().slice(0, 10)).toBe('2025-11-30')
  })

  it('handles leap years for yearly items', () => {
    const feb29 = new Date(Date.UTC(2024, 1, 29))
    expect(addRecurringInterval(feb29, 'yearly', 1).toISOString().slice(0, 10)).toBe('2025-02-28')
    expect(addRecurringInterval(feb29, 'yearly', 4).toISOString().slice(0, 10)).toBe('2028-02-29')
  })

  it('adds fixed day intervals', () => {
    const d = new Date(Date.UTC(2026, 0, 1))
    expect(addRecurringInterval(d, 'biweekly', 2).toISOString().slice(0, 10)).toBe('2026-01-29')
    expect(addRecurringInterval(d, 'weekly', -1).toISOString().slice(0, 10)).toBe('2025-12-25')
  })
})

describe('recurringOccurrencesInWindow', () => {
  it('walks back from nextOccurrence and respects startDate', () => {
    const item = recurring({ nextOccurrence: new Date(2026, 6, 1), startDate: new Date(2026, 4, 1) })
    const dates = recurringOccurrencesInWindow(item, daysAgo(90), daysAgo(0))
    // May 1 and Jun 1 are in window; Apr 1 is before startDate
    expect(dates.map(d => d.getMonth())).toEqual([5, 4])
  })
})

describe('calculateSpendingBaseline', () => {
  it('captures variable spending that is not covered by recurring items', () => {
    const transactions: Transaction[] = []
    // 3 months: rent paid monthly + $30/day of groceries/uncategorized spending
    for (let m = 0; m < 3; m++) {
      transactions.push(tx({ amount: -150000, date: daysAgo(15 + m * 30), categoryId: 'housing' }))
    }
    for (let d = 1; d <= 90; d++) {
      transactions.push(tx({ amount: -3000, date: daysAgo(d), categoryId: d % 2 ? 'groceries' : null }))
    }
    // Older history so the full window counts
    transactions.push(tx({ amount: -100, date: daysAgo(200) }))

    const rent = recurring({ nextOccurrence: new Date(2026, 6, 1) })
    const baseline = calculateSpendingBaseline(transactions, [rent], { lookbackDays: 90, asOf: AS_OF })

    expect(baseline.effectiveDays).toBe(90)
    expect(baseline.actualExpenses).toBe(3 * 150000 + 90 * 3000)
    // Recurring flow is subtracted at its average rate: 90 days of a monthly bill
    expect(baseline.expectedRecurringExpenses).toBeCloseTo((90 / AVG_MONTH) * 150000, 0)
    expect(baseline.variableExpenseDaily).toBeGreaterThan(2990)
    expect(baseline.variableExpenseDaily).toBeLessThan(3100)
    // Uncategorized spending is included
    const uncategorized = baseline.categories.find(c => c.categoryId === null && c.direction === 'expense')
    expect(uncategorized?.dailyAmount).toBeGreaterThan(1450)
    expect(uncategorized?.dailyAmount).toBeLessThan(1550)
    // Rent is fully explained by the recurring item
    expect(baseline.categories.find(c => c.categoryId === 'housing')).toBeUndefined()
  })

  it('does not double count when a bill is filed under a different category', () => {
    const transactions = [
      tx({ amount: -150000, date: daysAgo(10), categoryId: 'misc' }),
      tx({ amount: -100, date: daysAgo(40) }),
    ]
    const rent = recurring({ nextOccurrence: new Date(2026, 5, 5), categoryId: 'housing' })
    const baseline = calculateSpendingBaseline(transactions, [rent], { lookbackDays: 30, asOf: AS_OF })
    // Under $1/day of rounding from the average-rate subtraction
    expect(baseline.variableExpenseDaily).toBeLessThan(100)
  })

  it('does not leak bills that post a few days after their scheduled date', () => {
    // Rent scheduled for the 1st but posting on the 3rd: a 90-day window holds
    // 3 postings but only 2 scheduled dates.
    const transactions = [
      tx({ amount: -150000, date: new Date(2026, 2, 3, 12), description: 'Rent' }),
      tx({ amount: -150000, date: new Date(2026, 3, 3, 12), description: 'Rent' }),
      tx({ amount: -150000, date: new Date(2026, 4, 3, 12), description: 'Rent' }),
      tx({ amount: -150000, date: new Date(2026, 5, 3, 12), description: 'Rent' }),
      tx({ amount: -100, date: daysAgo(200) }),
    ]
    const rent = recurring({ nextOccurrence: new Date(2026, 6, 1) })
    const baseline = calculateSpendingBaseline(transactions, [rent], { lookbackDays: 90, asOf: AS_OF })
    expect(baseline.variableExpenseDaily).toBeLessThan(100)
  })

  it('ignores startDate when the history already shows the bill being paid', () => {
    const transactions = [
      tx({ amount: -150000, date: daysAgo(70), description: 'Maple Apartments Rent' }),
      tx({ amount: -150000, date: daysAgo(40), description: 'Maple Apartments Rent' }),
      tx({ amount: -150000, date: daysAgo(10), description: 'Maple Apartments Rent' }),
      tx({ amount: -100, date: daysAgo(200) }),
    ]
    // Item was only added to the app last week
    const rent = recurring({ startDate: daysAgo(7), nextOccurrence: new Date(2026, 6, 5) })
    const baseline = calculateSpendingBaseline(transactions, [rent], { lookbackDays: 90, asOf: AS_OF })
    expect(baseline.variableExpenseDaily).toBeLessThan(100)
  })

  it('does not let one good month of irregular income set the projection', () => {
    // Freelance: $0, $1,500, $800 across the last three months
    const transactions = [
      tx({ amount: 150000, date: daysAgo(50), categoryId: 'freelance' }),
      tx({ amount: 80000, date: daysAgo(20), categoryId: 'freelance' }),
      tx({ amount: -100, date: daysAgo(150) }),
    ]
    const baseline = calculateSpendingBaseline(transactions, [], { lookbackDays: 90, asOf: AS_OF })
    // Mean without the best month = $400/mo; median would have been $800/mo
    expect(baseline.variableIncomeDaily * 30).toBeCloseTo(40000, -2)
  })

  it('does not project a one-off deposit as income with a one-month look-back', () => {
    const transactions = [
      tx({ amount: 125000, date: daysAgo(10), description: 'Tax Refund' }),
      tx({ amount: -2000, date: daysAgo(150) }),
    ]
    const baseline = calculateSpendingBaseline(transactions, [], { lookbackDays: 30, asOf: AS_OF })
    expect(baseline.effectiveDays).toBe(30)
    expect(baseline.variableIncomeDaily).toBe(0)
  })

  it('treats refunds in expense categories as reduced spending, not income', () => {
    const transactions = [
      tx({ amount: -10000, date: daysAgo(20), categoryId: 'shopping' }),
      tx({ amount: 4000, date: daysAgo(15), categoryId: 'shopping' }),
      tx({ amount: -100, date: daysAgo(100) }),
    ]
    const baseline = calculateSpendingBaseline(transactions, [], {
      lookbackDays: 30, asOf: AS_OF, categoryTypes: { shopping: 'expense' },
    })
    expect(baseline.actualIncome).toBe(100 * 0)
    expect(baseline.actualExpenses).toBe(6000 + 0)
    expect(baseline.variableIncomeDaily).toBe(0)
  })

  it('uses the median for variable income so one-off windfalls are ignored', () => {
    const transactions = [
      tx({ amount: 250000, date: daysAgo(70) }), // tax refund
      tx({ amount: 10000, date: daysAgo(50) }),
      tx({ amount: 10000, date: daysAgo(20) }),
      tx({ amount: -100, date: daysAgo(120) }),
    ]
    const baseline = calculateSpendingBaseline(transactions, [], { lookbackDays: 90, asOf: AS_OF })
    expect(baseline.actualIncome).toBe(270000)
    expect(baseline.variableIncomeDaily * 30).toBeCloseTo(10000, -1)
  })

  it('ignores transfers, hidden and today\'s transactions', () => {
    const transactions = [
      tx({ amount: -50000, date: daysAgo(5), isInternalTransfer: true }),
      tx({ amount: -50000, date: daysAgo(5), isHidden: true }),
      tx({ amount: -50000, date: AS_OF }),
      tx({ amount: -3000, date: daysAgo(5) }),
      tx({ amount: -100, date: daysAgo(100) }),
    ]
    const baseline = calculateSpendingBaseline(transactions, [], { lookbackDays: 30, asOf: AS_OF })
    expect(baseline.actualExpenses).toBe(3000)
  })

  it('shrinks the window when history is short instead of diluting', () => {
    const transactions = Array.from({ length: 30 }, (_, i) => tx({ amount: -2000, date: daysAgo(i + 1) }))
    const baseline = calculateSpendingBaseline(transactions, [], { lookbackDays: 90, asOf: AS_OF })
    expect(baseline.effectiveDays).toBe(30)
    expect(baseline.variableExpenseDaily).toBeCloseTo(2000, 0)
  })
})

describe('forecastCashFlowForAccounts (historical model)', () => {
  beforeAll(() => {
    jest.useFakeTimers()
    jest.setSystemTime(AS_OF)
  })
  afterAll(() => {
    jest.useRealTimers()
  })

  const account = (id: string, balance: number): Account => ({
    id, name: id, type: 'checking', institution: 'x', balance, lastSynced: null, createdAt: new Date(),
  } as Account)
  const categories: Category[] = [
    { id: 'groceries', name: 'Groceries', type: 'expense', isDefault: true },
  ]

  it('is less optimistic than recurring-only by the actual variable spending', () => {
    const transactions = [
      ...Array.from({ length: 90 }, (_, i) => tx({ amount: -2000, date: daysAgo(i + 1), categoryId: 'groceries' })),
      tx({ amount: -100, date: daysAgo(200) }),
    ]
    const opts = { forecastDays: 30, lookbackDays: 90 }
    const recurringOnly = forecastCashFlowForAccounts(
      [account('acc1', 1000000)], [], transactions, categories, { ...opts, spendingModel: 'recurring' }
    )
    const historical = forecastCashFlowForAccounts(
      [account('acc1', 1000000)], [], transactions, categories, { ...opts, spendingModel: 'historical' }
    )
    expect(recurringOnly.summary.endingBalance).toBe(1000000)
    expect(historical.summary.endingBalance).toBeCloseTo(1000000 - 30 * 2000, -2)
    expect(historical.summary.totalTrendExpenses).toBeCloseTo(30 * 2000, -2)
    expect(historical.baseline?.variableExpenseDaily).toBeCloseTo(2000, 0)
  })

  it('counts account-less recurring items once across multiple accounts', () => {
    const paycheck = recurring({
      id: 'pay', description: 'Paycheck', amount: 200000, accountId: null, categoryId: null,
      nextOccurrence: new Date(2026, 5, 20), frequency: 'monthly',
    })
    const result = forecastCashFlowForAccounts(
      [account('acc1', 0), account('acc2', 0)], [paycheck], [], categories,
      { forecastDays: 30, spendingModel: 'recurring' }
    )
    expect(result.summary.totalRecurringIncome).toBe(200000)
    expect(result.startingBalance).toBe(0)
    expect(result.accountIds).toEqual(['acc1', 'acc2'])
  })

  it('counts transfers out of a single account, but not in combined views', () => {
    // $1,000/mo moved from checking to savings, flagged as internal transfers
    const transactions = [
      ...[85, 55, 25].map(n => tx({ accountId: 'acc1', amount: -100000, date: daysAgo(n), isInternalTransfer: true, description: 'Transfer to Savings' })),
      ...[85, 55, 25].map(n => tx({ accountId: 'sav', amount: 100000, date: daysAgo(n), isInternalTransfer: true, description: 'Transfer from Checking' })),
      tx({ accountId: 'acc1', amount: -100, date: daysAgo(120) }),
      tx({ accountId: 'sav', amount: 100, date: daysAgo(120) }),
    ]
    const opts = { forecastDays: 30, spendingModel: 'historical' as const, lookbackDays: 90 }
    const single = forecastCashFlowForAccounts([account('acc1', 500000)], [], transactions, categories, opts)
    expect(single.baseline?.includesTransfers).toBe(true)
    expect(single.summary.totalTrendExpenses).toBeGreaterThan(90000)

    const combined = forecastCashFlowForAccounts(
      [account('acc1', 500000), account('sav', 0)], [], transactions, categories, opts
    )
    expect(combined.baseline?.includesTransfers).toBe(false)
    expect(combined.summary.totalTrendExpenses).toBe(0)
    expect(combined.summary.totalVariableIncome).toBe(0)
  })

  it('only uses the selected account\'s transaction history', () => {
    const transactions = [
      ...Array.from({ length: 60 }, (_, i) => tx({ accountId: 'card', amount: -5000, date: daysAgo(i + 1) })),
      tx({ accountId: 'acc1', amount: -100, date: daysAgo(80) }),
    ]
    const result = forecastCashFlowForAccounts(
      [account('acc1', 100000)], [], transactions, categories,
      { forecastDays: 30, spendingModel: 'historical', lookbackDays: 90 }
    )
    expect(result.summary.totalTrendExpenses).toBeLessThan(100)
  })
})

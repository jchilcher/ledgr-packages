import { planNextDollar, calculateFreedom, yearsToTarget, type GrowthProfile } from '../engines/growth-plan-engine';
import { payByYear, taxCheckup, sideIncomeSetAside } from '../engines/pay-tax-engine';
import { amortize, extraPrincipalOptions, refinanceBreakEven, monthlyPayment } from '../engines/mortgage-engine';
import { detectPriceIncrease } from '../engines/bill-estimate-engine';

const at = (y: number, m: number, d: number) => new Date(y, m, d);
const unknownProfile: GrowthProfile = { employerMatchPct: null, contributionPct: null, hsaEligible: null, investedBalance: null, realReturn: 0.05 };

describe('next dollar', () => {
  const base = {
    profile: unknownProfile, monthlySurplus: 10000, emergencyFund: 800000, monthlyEssentials: 550000,
    debts: [{ name: 'Mortgage', balance: 35100000, rate: 0.055 }, { name: 'Student Loan', balance: 300000, rate: 0.03 }],
    cardInterestLast6: 0, esppFound: true, highYieldRate: 0.04,
  };

  it('never guesses what it does not know', () => {
    const steps = planNextDollar(base);
    expect(steps.find(s => s.id === 'employer-match')!.status).toBe('unknown');
    expect(steps.find(s => s.id === 'hsa')!.status).toBe('unknown');
  });

  it('orders the steps and reports progress', () => {
    const steps = planNextDollar(base);
    expect(steps.map(s => s.id).slice(0, 4)).toEqual(['starter-fund', 'employer-match', 'expensive-debt', 'emergency-fund']);
    expect(steps.find(s => s.id === 'starter-fund')!.status).toBe('done');
    const ef = steps.find(s => s.id === 'emergency-fund')!;
    expect(ef.status).toBe('todo');
    expect(ef.detail).toMatch(/1\.5 months/);
  });

  it('flags a missed employer match and card interest', () => {
    const steps = planNextDollar({ ...base, profile: { ...unknownProfile, employerMatchPct: 4, contributionPct: 2 }, cardInterestLast6: 5300 });
    expect(steps.find(s => s.id === 'employer-match')).toMatchObject({ status: 'todo' });
    expect(steps.find(s => s.id === 'expensive-debt')!.detail).toMatch(/\$53/);
  });

  it('never suggests prepaying debt cheaper than savings earns', () => {
    const cheap = planNextDollar(base).find(s => s.id === 'cheap-debt')!;
    expect(cheap.detail).toMatch(/Student Loan \(3\.00%\) costs less than savings earns/);
    expect(cheap.detail).toMatch(/Mortgage \(5\.50%\).*personal choice/);
  });
});

describe('freedom', () => {
  it('needs balances before estimating years', () => {
    const f = calculateFreedom({ annualSpending: 6000000, annualSaving: 1200000, annualIncome: 10000000, investedBalance: null, realReturn: 0.05 });
    expect(f.fiNumber).toBe(150000000); // 25x
    expect(f.savingsRate).toBeCloseTo(0.12);
    expect(f.yearsToFreedom).toBeNull();
  });

  it('estimates years and how extra saving shortens them', () => {
    const f = calculateFreedom({ annualSpending: 6000000, annualSaving: 2400000, annualIncome: 10000000, investedBalance: 20000000, realReturn: 0.05 });
    expect(f.yearsToFreedom).toBe(yearsToTarget(20000000, 2400000, 150000000, 0.05));
    expect(f.levers[2].yearsToFreedom!).toBeLessThan(f.yearsToFreedom!);
  });
});

describe('pay and taxes', () => {
  it('splits paychecks, cash bonuses and stock by year', () => {
    const pay = [...Array(26)].map((_, i) => ({ id: `p${i}`, date: at(2025, 0, 1 + i * 14), amount: 200000 }));
    pay.push({ id: 'bonus', date: at(2025, 2, 15), amount: 800000 });
    const stock = [
      { id: 'r', date: at(2025, 2, 8), amount: 400000, kind: 'rsu' as const },
      { id: 'e', date: at(2025, 4, 21), amount: 1100000, kind: 'espp' as const },
    ];
    const [y] = payByYear(pay, stock, at(2026, 0, 5));
    expect(y).toMatchObject({ year: 2025, regular: 26 * 200000, bonus: 800000, rsu: 400000, espp: 1100000, paychecks: 26, typicalPaycheck: 200000, partial: false });
  });

  it('turns refunds into a monthly figure, counting a refund transfer once', () => {
    const t = taxCheckup([
      { date: at(2025, 2, 26), amount: 163100, description: 'AZ DEPT OF REV Tax Refund 250325' },
      { date: at(2025, 3, 2), amount: 256404, description: 'H&R BLOCK 01 HRBLOCK RT RC4466779894' },
      { date: at(2026, 1, 17), amount: 164600, description: 'AZ DEPT OF REV Tax Refund 260213' },
      { date: at(2026, 1, 18), amount: 435400, description: 'IRS TREAS 310 TAX REF 021826' },
      { date: at(2026, 1, 20), amount: 5000, description: 'GROCERY REFUND' },
    ], at(2026, 11, 9))!;
    expect(t.years.map(y => [y.year, y.refunds])).toEqual([[2025, 419504], [2026, 600000]]);
    expect(t.perMonth).toBe(Math.round((419504 + 600000) / 2 / 12));
    expect(t.message).toMatch(/Withholding Estimator/);
    expect(t.message).toMatch(/credits/);
  });

  it('sets aside tax on side income', () => {
    expect(sideIncomeSetAside(1000000)).toEqual({ income: 1000000, low: 250000, high: 300000 });
    expect(sideIncomeSetAside(0)).toBeNull();
  });
});

describe('mortgage', () => {
  it('amortizes and shows what extra principal saves', () => {
    const pi = monthlyPayment(40000000, 0.05, 360);
    const base = amortize(40000000, 0.05, pi)!;
    expect(base.months).toBeGreaterThanOrEqual(359);
    expect(base.months).toBeLessThanOrEqual(361);
    const x = extraPrincipalOptions(40000000, 0.05, pi)!;
    expect(x.options[0].monthsSooner).toBeGreaterThan(0);
    expect(x.options[2].interestSaved).toBeGreaterThan(x.options[0].interestSaved);
    expect(amortize(40000000, 0.05, 100000)).toBeNull(); // payment below interest
  });

  it('works out a refinance break-even from a quote', () => {
    const pi = monthlyPayment(40000000, 0.07, 360);
    const r = refinanceBreakEven(40000000, 0.07, pi, 0.06, 360, 600000)!;
    expect(r.monthlySavings).toBeGreaterThan(0);
    expect(r.breakEvenMonths).toBe(Math.ceil(600000 / r.monthlySavings));
  });
});

describe('price increases', () => {
  const h = (amounts: number[]) => amounts.map((a, i) => ({ date: at(2026, i, 10), amount: a }));
  it('spots a price that went up and stayed up', () => {
    expect(detectPriceIncrease(h([1515, 1515, 1515, 1515, 1732, 1732]))).toMatchObject({ previous: 1515, current: 1732, since: at(2026, 4, 10) });
  });
  it('ignores one-off blips and small changes', () => {
    expect(detectPriceIncrease(h([1515, 1515, 1515, 1515, 1515, 1732]))).toBeNull();
    expect(detectPriceIncrease(h([1000, 1000, 1000, 1000, 1030, 1030]))).toBeNull();
  });
});

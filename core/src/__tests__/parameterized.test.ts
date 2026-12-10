import {
  buildEquityPattern,
  findEquityDeposits,
  projectEsppPurchases,
  esppReturnMultiple,
  buildManualRsuSchedule,
  withholdingFractions,
  projectRsuDeposits,
  findOpportunities,
  planNextDollar,
  eatOutSwaps,
  eatOutType,
  compareHealthPlans,
  outOfPocket,
  healthAccountLimits,
  HealthPlan,
  planW4Adjustment,
  expectedRefundFromHistory,
} from '../index';

const tx = (id: string, date: Date, amount: number, description: string) =>
  ({ id, accountId: 'a', date, amount, description, isHidden: false });

describe('stock income sources', () => {
  const deposits = (desc: string, prefix: string) =>
    [0, 3, 6, 9, 12].map(m => tx(`${prefix}${m}`, new Date(2025, m, 15), 500000, desc));

  it('finds a source only after the user adds its name', () => {
    const txs = deposits('FIDELITY INVESTMENTS MONEYLINE', 'f');
    expect(findEquityDeposits(txs)).toBeNull();
    const found = findEquityDeposits(txs, buildEquityPattern(['Fidelity']));
    expect(found?.deposits).toHaveLength(5);
  });

  it('counts every source with a history and can leave one out', () => {
    const txs = [...deposits('MSPBNA ACH TRNSFR', 'm'), ...deposits('SCHWAB STOCK PLAN XFER', 's')];
    const both = findEquityDeposits(txs)!;
    expect(both.sources).toHaveLength(2);
    expect(both.deposits).toHaveLength(10);
    const one = findEquityDeposits(txs, undefined, [both.sources[1]])!;
    expect(one.sources).toHaveLength(1);
    expect(one.deposits).toHaveLength(5);
  });

  it('escapes user words', () => {
    expect(buildEquityPattern(['A+B (plan)']).test('XFER A+B (PLAN) 123')).toBe(true);
  });
});

describe('ESPP plan terms', () => {
  const purchases = [2024, 2025, 2026].flatMap(y => [
    { id: `${y}-5`, accountId: 'a', date: new Date(y, 4, 20), amount: 1000000 },
    { id: `${y}-11`, accountId: 'a', date: new Date(y, 10, 20), amount: 1000000 },
  ]);
  const asOf = new Date(2026, 11, 1);

  it('uses the plan discount for the payout floor', () => {
    expect(esppReturnMultiple(0.15)).toBeCloseTo(1.1765, 3);
    expect(esppReturnMultiple(0.1)).toBeCloseTo(1.1111, 3);
    const at15 = projectEsppPurchases(purchases, { asOf, contributionPerPeriod: 900000 })!;
    const at10 = projectEsppPurchases(purchases, { asOf, contributionPerPeriod: 900000, terms: { discount: 0.1 } })!;
    expect(at15.contributionPerPeriod).toBe(900000);
    expect(at15.taxShare).toBeCloseTo(1 - 1000000 / (900000 / 0.85), 3);
    // Same payouts, smaller discount: more of each payout is put down to taxes
    expect(at10.taxShare).toBeLessThan(at15.taxShare);
  });

  it('narrows the upside without a lookback', () => {
    const withLb = projectEsppPurchases(purchases, { asOf })!.upcoming[0];
    const noLb = projectEsppPurchases(purchases, { asOf, terms: { lookback: false } })!.upcoming[0];
    expect(noLb.high).toBeLessThan(withLb.high);
  });

  it('suggestion text follows the discount, and none without one', () => {
    const base = {
      months: 6, monthlyIncome: 800000, monthlySpending: 600000, comparison: [], householdSize: 0, pets: 0,
      savings: [], highYieldRate: 0.04, uncategorizedMonthly: 0, subscriptionsMonthly: 0, excludedMonthly: 0, cardInterestLast6: 0,
    };
    const ten = findOpportunities({ ...base, espp: { paychecksPerYear: 26, discount: 0.1 } }).find(o => o.id === 'espp')!;
    expect(ten.title).toMatch(/11\.1%/);
    expect(ten.detail).toMatch(/10% discount/);
    expect(findOpportunities({ ...base, espp: { paychecksPerYear: 26, discount: 0 } }).find(o => o.id === 'espp')).toBeUndefined();
    const steps = planNextDollar({
      profile: { employerMatchPct: null, contributionPct: null, hsaEligible: null, investedBalance: null, realReturn: 0.05 }, monthlySurplus: 0, emergencyFund: 0,
      monthlyEssentials: 100000, debts: [], cardInterestLast6: 0, esppFound: true, esppDiscount: 0.05, highYieldRate: 0.04,
    });
    expect(steps.find(s => s.id === 'espp')!.title).toMatch(/5\.3%/);
  });
});

describe('manual vesting schedule', () => {
  const asOf = new Date(2026, 11, 9);
  const schedule = buildManualRsuSchedule([
    { symbol: 'abc', grantDate: new Date(2025, 2, 1), totalShares: 100, firstVest: new Date(2026, 2, 1), everyMonths: 3, vestCount: 8 },
  ], { withholdingRate: 0.3, asOf });

  it('splits shares evenly and marks past vests paid', () => {
    expect(schedule.vests).toHaveLength(8);
    expect(schedule.vests.reduce((s, v) => s + v.shares, 0)).toBe(100);
    expect(schedule.vests.filter(v => v.paid)).toHaveLength(4); // Mar, Jun, Sep, Dec 1 2026
    expect(schedule.grants[0]).toMatchObject({ symbol: 'ABC', granted: 100, vested: 48, unvested: 52 });
  });

  it('uses the withholding the user set', () => {
    expect(withholdingFractions(schedule).overall).toBe(0.3);
    const next = projectRsuDeposits(schedule, 50, { asOf })[0];
    expect(next.shares).toBe(12);
    expect(next.netShares).toBeCloseTo(12 * 0.7, 0);
  });
});

describe('eat-out swaps', () => {
  const start = new Date(2026, 5, 1);
  const end = new Date(2026, 11, 1);
  const rows = [
    ...Array.from({ length: 12 }, (_, i) => ({ date: new Date(2026, 5 + Math.floor(i / 2), 3 + i), amount: -3500, description: `CHIPOTLE ${1000 + (i % 2)} SALEM MA` })),
    ...Array.from({ length: 24 }, (_, i) => ({ date: new Date(2026, 5 + Math.floor(i / 4), 1 + i), amount: -700, description: 'PURCHASE STARBUCKS STORE 123' })),
    { date: new Date(2026, 11, 2), amount: -3500, description: 'CHIPOTLE 1000 SALEM MA' },
  ];

  it('groups locations, counts visits and estimates savings', () => {
    const r = eatOutSwaps(rows, { windowStart: start, windowEnd: end, months: 6, asOf: new Date(2026, 11, 9) });
    expect(r.places[0]).toMatchObject({ type: 'mexican', monthly: 7000, visitsPerMonth: 2, perVisit: 3500, thisMonth: 3500 });
    expect(r.places[1]).toMatchObject({ type: 'coffee', monthly: 2800, visitsPerMonth: 4 });
    expect(r.monthlyTotal).toBe(9800);
    expect(r.savingsPerMonth).toBe(Math.round(9800 * 0.5 * 0.7));
    expect(r.thisMonth.spent).toBe(3500);
  });

  it('classifies common restaurant types', () => {
    expect(eatOutType("LITTLE CAESARS 1234").type).toBe('pizza');
    expect(eatOutType("DD DOORDASH TACOBELL").type).toBe('delivery');
    expect(eatOutType("JIMMY JOHN'S #55").type).toBe('subs');
    expect(eatOutType('THE LOCAL BISTRO').type).toBe('other');
    // Banks cut descriptions off at a fixed width
    expect(eatOutType('BLUE DOOR COF 0123').type).toBe('coffee');
  });
});

describe('FSA vs HSA', () => {
  const hdhp: HealthPlan = { name: 'HDHP', kind: 'hdhp', premiumPerYear: 120000, deductible: 330000, coinsurance: 0.2, outOfPocketMax: 700000, employerHsa: 100000 };
  const ppo: HealthPlan = { name: 'PPO', kind: 'traditional', premiumPerYear: 180000, deductible: 100000, coinsurance: 0.2, outOfPocketMax: 400000, employerHsa: 0 };
  const base = { plans: [hdhp, ppo], federalRate: 0.22, stateRate: 0.025, stateTaxesHsa: false, payrollDeduction: true, hsaLimit: 900000, fsaLimit: 350000 };

  it('works out out-of-pocket costs', () => {
    expect(outOfPocket(hdhp, 200000)).toBe(200000);
    expect(outOfPocket(hdhp, 430000)).toBe(330000 + 20000);
    expect(outOfPocket(hdhp, 10_000_000)).toBe(700000);
  });

  it('compares an expected year and a bad year', () => {
    const r = compareHealthPlans({ ...base, expectedCosts: 400000 });
    const [h, p] = r.results;
    expect(h.account).toBe('HSA');
    // HDHP: 1,200 premium + 3,440 oop − 1,000 employer − tax on 2,440
    expect(h.expected.outOfPocket).toBe(344000);
    expect(h.expected.contribution).toBe(244000);
    expect(h.expected.taxSavings).toBe(Math.round(244000 * (0.22 + 0.025 + 0.0765)));
    expect(p.expected.outOfPocket).toBe(160000);
    expect(r.bestExpected).toBe('HDHP');
    expect(h.bad.outOfPocket).toBe(700000);
    expect(p.bad.outOfPocket).toBe(400000);
    expect(r.breakEvenCosts).not.toBeNull();
  });

  it('leaves out state savings where the state taxes HSAs', () => {
    const r = compareHealthPlans({ ...base, expectedCosts: 400000, stateTaxesHsa: true });
    expect(r.hsaRate).toBeCloseTo(0.22 + 0.0765, 5);
    expect(r.fsaRate).toBeCloseTo(0.22 + 0.025 + 0.0765, 5);
  });

  it('picks the latest limits for a year', () => {
    expect(healthAccountLimits(2027).hsaFamily).toBe(900000);
    expect(healthAccountLimits(2030).year).toBe(2027);
    expect(healthAccountLimits(2020).year).toBe(2026);
  });
});

describe('W-4 tune-up', () => {
  it('turns a regular refund into bigger paychecks, keeping a cushion', () => {
    const p = planW4Adjustment({ expectedRefund: 300000, paychecksPerYear: 26 });
    expect(p.action).toBe('reduce');
    expect(p.step3).toBe(270000); // 3,000 − 300 cushion, rounded down to $50
    expect(p.perYear).toBe(270000);
    expect(p.perPaycheck).toBe(Math.round(270000 / 26));
  });

  it('removes extra withholding before adding credits', () => {
    const p = planW4Adjustment({ expectedRefund: 300000, cushion: 0, paychecksPerYear: 26, currentStep4c: 5000, currentStep3: 400000 });
    expect(p.step4c).toBe(0);
    expect(p.step3).toBe(400000 + Math.floor((300000 - 5000 * 26) / 5000) * 5000);
  });

  it('adds withholding when you would owe, and leaves small differences alone', () => {
    const owe = planW4Adjustment({ expectedRefund: -100000, paychecksPerYear: 26 });
    expect(owe.action).toBe('increase');
    expect(owe.step4c).toBe(Math.ceil(130000 / 26 / 500) * 500);
    expect(planW4Adjustment({ expectedRefund: 40000, paychecksPerYear: 26 }).action).toBe('none');
  });

  it('plans around the smaller of the last two refunds', () => {
    const checkup = { years: [{ year: 2025, refunds: 300000, payments: 0 }, { year: 2026, refunds: 500000, payments: 0 }], typicalNetRefund: 0, perMonth: 0, message: '' };
    expect(expectedRefundFromHistory(checkup)).toBe(300000);
    expect(expectedRefundFromHistory(null)).toBeNull();
  });
});

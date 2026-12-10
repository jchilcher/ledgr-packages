import { compareToHouseholds, findOpportunities, type OpportunityInput } from '../engines/opportunities-engine';
import { benchmarkKeyForCategory, householdSizeKey, BLS_CE_2025 } from '../benchmarks/bls-ce-2025';

describe('household benchmarks', () => {
  it('maps common category names', () => {
    expect(benchmarkKeyForCategory('Dining Out')).toBe('foodAway');
    expect(benchmarkKeyForCategory('Groceries')).toBe('foodHome');
    expect(benchmarkKeyForCategory('Mortgage')).toBe('shelter');
    expect(benchmarkKeyForCategory('Fuel')).toBe('transportation');
    expect(benchmarkKeyForCategory('Pets')).toBe('pets');
    expect(benchmarkKeyForCategory('Subscriptions')).toBe('entertainment');
    expect(benchmarkKeyForCategory('Shopping')).toBeNull();
    expect(householdSizeKey(3)).toBe('3');
    expect(householdSizeKey(7)).toBe('5+');
  });

  it('compares monthly spending with the published averages for the household size', () => {
    const rows = compareToHouseholds([
      { categoryId: 'd', name: 'Dining Out', monthly: 120000 },
      { categoryId: 'g', name: 'Groceries', monthly: 70000 },
      { categoryId: 's', name: 'Shopping', monthly: 50000 },
    ], 3);
    const dining = rows.find(r => r.key === 'foodAway')!;
    expect(dining.typical).toBe(Math.round(BLS_CE_2025.categories.foodAway['3'] * 100 / 12));
    expect(rows.some(r => r.categories.some(c => c.name === 'Shopping'))).toBe(false);
    expect(rows[0].key).toBe('foodAway'); // biggest gap first
  });

  it('keeps pets out of entertainment, as the survey counts them inside it', () => {
    expect(BLS_CE_2025.categories.entertainment['3'] + BLS_CE_2025.categories.pets['3']).toBe(5877);
  });
});

describe('ways to get ahead', () => {
  const base: OpportunityInput = {
    months: 6,
    monthlyIncome: 900000,
    monthlySpending: 880000,
    comparison: compareToHouseholds([
      { categoryId: 'd', name: 'Dining Out', monthly: 170000 },
      { categoryId: 'g', name: 'Groceries', monthly: 70000 },
      { categoryId: 'm', name: 'Mortgage', monthly: 270000 },
    ], 3),
    householdSize: 3,
    savings: [{ name: 'Savings', balance: 700000, interestLast12: 100 }],
    highYieldRate: 0.04,
    espp: { paychecksPerYear: 26, discount: 0.15 },
    uncategorizedMonthly: 69000,
    subscriptionsMonthly: 16000,
    excludedMonthly: 80000,
  };

  it('ranks suggestions by yearly value, with the big picture first', () => {
    const o = findOpportunities(base);
    expect(o[0].id).toBe('savings-rate');
    expect(o[0].detail).toMatch(/transfers/);
    const ids = o.map(x => x.id);
    expect(ids.indexOf('category-foodAway')).toBeLessThan(ids.indexOf('hysa-Savings'));
    // essentials like the mortgage aren't suggested as cuts
    expect(ids).not.toContain('category-shelter');
    // visibility items come last
    expect(ids.slice(-3)).toEqual(expect.arrayContaining(['uncategorized', 'subscriptions']));
  });

  it('suggests a realistic first budget for eating out and what it frees up', () => {
    const dining = findOpportunities(base).find(o => o.id === 'category-foodAway')!;
    // a third less than $1,700, rounded to $50
    expect(dining.action).toMatchObject({ type: 'budget', categoryId: 'd', monthly: 115000 });
    expect(dining.annualImpact).toBe((170000 - 115000) * 12);
  });

  it('quantifies high-yield savings and the ESPP', () => {
    const o = findOpportunities(base);
    expect(o.find(x => x.id === 'hysa-Savings')!.annualImpact).toBe(Math.round(700000 * 0.04) - 100);
    expect(o.find(x => x.id === 'espp')!.annualImpact).toBe(Math.round(10000 * 26 * (1 / 0.85 - 1)));
  });

  it('calls out spending more than comes in', () => {
    const o = findOpportunities({ ...base, monthlySpending: 1000000 });
    expect(o[0]).toMatchObject({ id: 'spending-gap', annualImpact: 100000 * 12 });
  });

  it('flags a thin safety net', () => {
    const e = findOpportunities(base).find(x => x.id === 'emergency-fund')!;
    expect(e.title).toMatch(/months of essentials/);
  });
});

import {
  projectRsuDeposits, backtestRsu, withholdingFractions, transferLagDays,
  unvestedSharesByYear, possibleNextGrant, priceBand, type RsuSchedule, type RsuVest,
} from '../engines/rsu-schedule-engine';

const at = (y: number, m: number, d: number) => new Date(y, m, d);
const vest = (grantNumber: string, y: number, m: number, shares: number, withheld = 0, releasePrice: number | null = null): RsuVest =>
  ({ grantNumber, date: at(y, m, 1), shares, sharesWithheld: withheld, releasePrice, paid: withheld > 0 });

// Two 3-year grants vesting quarterly; synthetic numbers
const schedule: RsuSchedule = {
  grants: [
    { grantNumber: 'A', symbol: 'XYZ', grantDate: at(2025, 1, 28), granted: 120, vested: 60, unvested: 60 },
    { grantNumber: 'B', symbol: 'XYZ', grantDate: at(2026, 2, 3), granted: 240, vested: 60, unvested: 180 },
  ],
  vests: [
    vest('A', 2026, 5, 10, 4, 50), vest('A', 2026, 8, 10, 4, 55), vest('A', 2026, 11, 10, 4, 60),
    vest('B', 2026, 5, 20, 7, 50), vest('B', 2026, 8, 20, 7, 55), vest('B', 2026, 11, 20, 7, 60),
    vest('A', 2027, 2, 10), vest('A', 2027, 5, 10),
    vest('B', 2027, 2, 20), vest('B', 2027, 5, 20), vest('B', 2027, 8, 20), vest('B', 2028, 2, 20),
  ],
  exportPrice: 60,
};

describe('RSU schedule', () => {
  it('uses each grant\'s own tax sell-off, since future vests show none yet', () => {
    const { byGrant } = withholdingFractions(schedule);
    expect(byGrant.get('A')).toBeCloseTo(0.4);
    expect(byGrant.get('B')).toBeCloseTo(0.35);
  });

  it('projects deposits per vest date, after taxes, arriving after the usual lag', () => {
    const p = projectRsuDeposits(schedule, 60, { asOf: at(2026, 11, 9), lagDays: 7 });
    expect(p[0].vestDate).toEqual(at(2027, 2, 1));
    expect(p[0].date).toEqual(at(2027, 2, 8));
    expect(p[0].shares).toBe(30);
    // A: 10 - round(4) = 6; B: 20 - round(7) = 13
    expect(p[0].netShares).toBe(19);
    expect(p[0].expected).toBe(19 * 60 * 100);
    expect(p[0].low).toBeLessThan(p[0].expected);
    // further out, wider range
    const lastBand = (p[p.length - 1].high - p[p.length - 1].expected) / p[p.length - 1].expected;
    expect(lastBand).toBeGreaterThan((p[0].high - p[0].expected) / p[0].expected);
  });

  it('back-tests paid vests using only what was known before each one', () => {
    const deposits = [
      { date: at(2026, 5, 8), amount: 19 * 50 * 100 },
      { date: at(2026, 8, 8), amount: 19 * 55 * 100 },
      { date: at(2026, 11, 7), amount: 20 * 60 * 100 },
    ];
    const bt = backtestRsu(schedule, deposits, at(2026, 0, 1));
    // the first paid vest had no earlier sell-off to learn from, so uses the default
    expect(bt).toHaveLength(3);
    expect(Math.abs(bt[1].error)).toBeLessThan(0.001);
    expect(bt[2].error).toBeCloseTo((19 - 20) / 20, 3);
  });

  it('finds the typical transfer lag and the shares left per year', () => {
    expect(transferLagDays([at(2026, 5, 1), at(2026, 8, 1)], [at(2026, 5, 8), at(2026, 8, 6)])).toBe(7);
    expect(unvestedSharesByYear(schedule, at(2026, 11, 9))).toEqual([{ year: 2027, shares: 80 }, { year: 2028, shares: 20 }]);
  });

  it('shows a likely yearly grant separately, sized like recent ones', () => {
    const next = possibleNextGrant(schedule, at(2026, 11, 9))!;
    expect(next.expectedGrantDate).toEqual(at(2027, 2, 3));
    expect(next.shares).toBe(240); // median of the recent grants (upper of two)
    expect(next.firstVest).toEqual(at(2027, 5, 1));
  });

  it('widens the price range with time', () => {
    expect(priceBand(0)).toBeCloseTo(0.12);
    expect(priceBand(1)).toBeCloseTo(0.37);
    expect(priceBand(10)).toBe(0.5);
  });
});

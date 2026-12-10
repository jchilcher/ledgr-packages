/**
 * Pay and tax checkup from the transactions themselves: total pay by year
 * (regular pay, cash bonuses, stock), tax refunds as evidence of
 * over-withholding, and a tax set-aside for side income. Evidence, not
 * tax advice: refunds can also come from refundable credits.
 */

export interface PayDeposit {
  id: string;
  date: Date;
  /** Positive cents */
  amount: number;
}

export interface PayYear {
  year: number;
  /** Regular paychecks (positive cents) */
  regular: number;
  /** Paychecks well above the usual (cash bonuses) */
  bonus: number;
  rsu: number;
  espp: number;
  otherStock: number;
  total: number;
  paychecks: number;
  /** Typical regular paycheck that year */
  typicalPaycheck: number;
  /** True when the year has only part of its months */
  partial: boolean;
}

const median = (v: number[]) => {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

/**
 * @param paychecks payroll deposits
 * @param stock stock-plan deposits tagged by kind
 */
export function payByYear(
  paychecks: PayDeposit[],
  stock: Array<PayDeposit & { kind: 'rsu' | 'espp' | 'other' }>,
  asOf: Date = new Date()
): PayYear[] {
  const years = new Map<number, PayYear>();
  const get = (y: number) => {
    let e = years.get(y);
    if (!e) { e = { year: y, regular: 0, bonus: 0, rsu: 0, espp: 0, otherStock: 0, total: 0, paychecks: 0, typicalPaycheck: 0, partial: false }; years.set(y, e); }
    return e;
  };
  const byYearAmounts = new Map<number, number[]>();
  for (const p of paychecks) {
    const list = byYearAmounts.get(p.date.getFullYear()) ?? [];
    list.push(p.amount);
    byYearAmounts.set(p.date.getFullYear(), list);
  }
  for (const [y, amounts] of byYearAmounts) {
    const typical = median(amounts);
    const e = get(y);
    e.typicalPaycheck = typical;
    for (const a of amounts) {
      // Well above a normal paycheck: a cash bonus paid through payroll
      if (a > typical * 2) e.bonus += a; else { e.regular += a; e.paychecks++; }
    }
  }
  for (const s of stock) {
    const e = get(s.date.getFullYear());
    if (s.kind === 'rsu') e.rsu += s.amount;
    else if (s.kind === 'espp') e.espp += s.amount;
    else e.otherStock += s.amount;
  }
  const first = [...paychecks, ...stock].reduce<Date | null>((m, d) => (!m || d.date < m ? d.date : m), null);
  for (const e of years.values()) {
    e.total = e.regular + e.bonus + e.rsu + e.espp + e.otherStock;
    e.partial = e.year === asOf.getFullYear() || (!!first && first.getFullYear() === e.year && first.getMonth() > 0);
  }
  return [...years.values()].sort((a, b) => a.year - b.year);
}

/** Federal and state refunds, and payments made with a return */
// "Tax Refund", "TAX REF": REF may be followed by more letters
export const TAX_REFUND_PATTERN = /\b(IRS\s*TREAS|TAX\s*REF\w*|DEPT\s*OF\s*REV.*REF\w*|STATE\s*TAX\s*REF\w*|H&R\s*BLOCK.*\bRT|TURBOTAX.*REF\w*|SBTPG|REFUND\s*TRANSFER)/i;
export const TAX_PAYMENT_PATTERN = /\b(USATAXPYMT|IRS\s*USATAX|EFTPS|DEPT\s*OF\s*REV(?!.*REF)|TAX\s*PYMT)\b/i;

export interface TaxYearEvidence {
  /** Calendar year the refund/payment arrived (the return covers the year before) */
  year: number;
  refunds: number;
  payments: number;
}

export interface TaxCheckup {
  years: TaxYearEvidence[];
  /** Average net refund per year over the recent years (positive = refund) */
  typicalNetRefund: number;
  /** That refund spread over 12 months */
  perMonth: number;
  message: string;
}

export function taxCheckup(
  transactions: Array<{ date: Date; amount: number; description: string }>,
  asOf: Date = new Date()
): TaxCheckup | null {
  const years = new Map<number, TaxYearEvidence>();
  for (const t of transactions) {
    const y = t.date.getFullYear();
    if (t.amount > 0 && TAX_REFUND_PATTERN.test(t.description)) {
      const e = years.get(y) ?? { year: y, refunds: 0, payments: 0 };
      e.refunds += t.amount;
      years.set(y, e);
    } else if (t.amount < 0 && TAX_PAYMENT_PATTERN.test(t.description)) {
      const e = years.get(y) ?? { year: y, refunds: 0, payments: 0 };
      e.payments += -t.amount;
      years.set(y, e);
    }
  }
  const recent = [...years.values()].filter(e => e.year >= asOf.getFullYear() - 3).sort((a, b) => a.year - b.year);
  if (!recent.length) return null;
  const nets = recent.map(e => e.refunds - e.payments);
  const typicalNetRefund = Math.round(nets.reduce((a, b) => a + b, 0) / nets.length);
  const perMonth = Math.round(typicalNetRefund / 12);
  const money = (c: number) => `$${Math.round(Math.abs(c) / 100).toLocaleString('en-US')}`;
  const list = recent.map(e => `${money(e.refunds - e.payments)} ${e.refunds - e.payments >= 0 ? 'back' : 'owed'} in ${e.year}`).join(', ');
  let message: string;
  if (typicalNetRefund > 50000) {
    message = `You got ${list}: about ${money(perMonth)} a month that was withheld from your pay and returned a year later, without interest. ` +
      'Part of a refund can come from refundable credits (like the child tax credit), so not all of it is over-withholding. ' +
      "The IRS Tax Withholding Estimator (irs.gov/w4app) shows whether adjusting your W-4 would put more in each paycheck. Stock vests are withheld at a flat 22% federal rate, which can work the other way, so check after each grant.";
  } else if (typicalNetRefund < -50000) {
    message = `You owed ${list}. Withholding more (or setting aside part of each stock deposit) would avoid a bill at tax time; the IRS Tax Withholding Estimator (irs.gov/w4app) can help.`;
  } else {
    message = `Your withholding is close to right (${list}).`;
  }
  return { years: recent, typicalNetRefund, perMonth, message };
}

// ---------------------------------------------------------------------------
// W-4 tune-up: turn a regular refund into bigger paychecks (or avoid a bill)
// ---------------------------------------------------------------------------

export interface W4Input {
  /** Refund expected for the year with today's withholding (cents; negative = you'd owe) */
  expectedRefund: number;
  /** Refund to keep as a buffer, so a small surprise doesn't become a bill (cents, default $300) */
  cushion?: number;
  paychecksPerYear: number;
  /** Already on W-4 Step 3 (dependents and other credits, cents per year) */
  currentStep3?: number;
  /** Already on W-4 Step 4(c) (extra withholding, cents per paycheck) */
  currentStep4c?: number;
}

export interface W4Plan {
  action: 'reduce' | 'increase' | 'none';
  /** New W-4 Step 3 total (cents per year) */
  step3: number;
  /** New W-4 Step 4(c) (cents per paycheck) */
  step4c: number;
  /** Change in take-home per paycheck (positive = more) */
  perPaycheck: number;
  /** Change per year (positive = more in your paychecks) */
  perYear: number;
}

/** Smallest change worth a new W-4 (cents per year) */
const W4_MIN_CHANGE = 20000;

/**
 * What to change on Form W-4 so withholding matches what you owe. Under the
 * IRS percentage method (Pub. 15-T), each Step 3 dollar lowers the year's
 * federal withholding by a dollar, spread over your paychecks; Step 4(c) adds
 * a fixed amount to each paycheck. Extra withholding already in 4(c) is
 * removed first.
 */
export function planW4Adjustment(input: W4Input): W4Plan {
  const periods = Math.max(1, input.paychecksPerYear);
  const cushion = input.cushion ?? 30000;
  const step3Now = Math.max(0, input.currentStep3 ?? 0);
  const step4cNow = Math.max(0, input.currentStep4c ?? 0);
  const change = input.expectedRefund - cushion; // > 0: withholding too much
  const none: W4Plan = { action: 'none', step3: step3Now, step4c: step4cNow, perPaycheck: 0, perYear: 0 };
  if (Math.abs(change) < W4_MIN_CHANGE) return none;

  if (change > 0) {
    // Drop extra withholding first, then claim the rest in Step 3 (rounded down to $50)
    const fromStep4c = Math.min(step4cNow, Math.floor(change / periods));
    const rest = change - fromStep4c * periods;
    const addStep3 = Math.floor(rest / 5000) * 5000;
    const perYear = fromStep4c * periods + addStep3;
    if (perYear < W4_MIN_CHANGE) return none;
    return { action: 'reduce', step3: step3Now + addStep3, step4c: step4cNow - fromStep4c, perPaycheck: Math.round(perYear / periods), perYear };
  }

  // Would owe: withhold more each paycheck (rounded up to $5)
  const extra = Math.ceil(-change / periods / 500) * 500;
  return { action: 'increase', step3: step3Now, step4c: step4cNow + extra, perPaycheck: -extra, perYear: -extra * periods };
}

/** Refund to plan around from your history: the smaller of the last two years (cautious) */
export function expectedRefundFromHistory(checkup: TaxCheckup | null): number | null {
  if (!checkup || !checkup.years.length) return null;
  const nets = checkup.years.slice(-2).map(e => e.refunds - e.payments);
  return nets.length === 2 && nets.every(n => n > 0) ? Math.min(...nets) : nets[nets.length - 1];
}

/** Self-employment / side income: suggested tax set-aside */
export function sideIncomeSetAside(
  sideIncomeLast12: number,
  rates: { low: number; high: number } = { low: 0.25, high: 0.3 }
): { income: number; low: number; high: number } | null {
  if (sideIncomeLast12 <= 0) return null;
  return { income: sideIncomeLast12, low: Math.round(sideIncomeLast12 * rates.low), high: Math.round(sideIncomeLast12 * rates.high) };
}

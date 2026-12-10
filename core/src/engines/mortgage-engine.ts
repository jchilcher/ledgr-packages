/**
 * Mortgage options: payoff timeline, paying extra principal, and refinancing
 * break-even. Uses the principal-and-interest payment: a payment that
 * includes escrow (taxes, insurance) would make payoff look too soon.
 */

export interface AmortizationResult {
  months: number;
  /** Total interest from now to payoff (cents) */
  totalInterest: number;
  payoffDate: Date;
}

/** Months and interest to pay off `balance` at `rate` with a monthly principal+interest payment */
export function amortize(balance: number, rate: number, payment: number, start: Date = new Date()): AmortizationResult | null {
  const r = rate / 12;
  if (payment <= balance * r) return null; // never pays off
  let b = balance;
  let interest = 0;
  let months = 0;
  while (b > 0 && months < 1200) {
    const i = b * r;
    interest += i;
    b = b + i - payment;
    months++;
  }
  return {
    months,
    totalInterest: Math.round(interest),
    payoffDate: new Date(start.getFullYear(), start.getMonth() + months, 1),
  };
}

export interface ExtraPrincipalResult {
  extraPerMonth: number;
  monthsSooner: number;
  interestSaved: number;
  payoffDate: Date;
}

export function extraPrincipalOptions(
  balance: number, rate: number, principalAndInterest: number, extras: number[] = [10000, 25000, 50000]
): { base: AmortizationResult; options: ExtraPrincipalResult[] } | null {
  const base = amortize(balance, rate, principalAndInterest);
  if (!base) return null;
  const options = extras.map(extra => {
    const r = amortize(balance, rate, principalAndInterest + extra)!;
    return { extraPerMonth: extra, monthsSooner: base.months - r.months, interestSaved: base.totalInterest - r.totalInterest, payoffDate: r.payoffDate };
  });
  return { base, options };
}

/** Monthly principal+interest payment for a fixed-rate loan */
export function monthlyPayment(balance: number, rate: number, months: number): number {
  const r = rate / 12;
  if (r === 0) return Math.round(balance / months);
  return Math.round((balance * r) / (1 - Math.pow(1 + r, -months)));
}

export interface RefinanceResult {
  newPayment: number;
  monthlySavings: number;
  /** Months until savings repay closing costs (null if it never does) */
  breakEvenMonths: number | null;
  /** Interest over the remaining life: current loan vs new loan (cents) */
  currentInterest: number;
  newInterest: number;
}

export function refinanceBreakEven(
  balance: number, currentRate: number, currentPI: number,
  newRate: number, newTermMonths: number, closingCosts: number
): RefinanceResult | null {
  const current = amortize(balance, currentRate, currentPI);
  if (!current) return null;
  const newPayment = monthlyPayment(balance, newRate, newTermMonths);
  const fresh = amortize(balance, newRate, newPayment);
  const monthlySavings = currentPI - newPayment;
  return {
    newPayment,
    monthlySavings,
    breakEvenMonths: monthlySavings > 0 ? Math.ceil(closingCosts / monthlySavings) : null,
    currentInterest: current.totalInterest,
    newInterest: (fresh?.totalInterest ?? 0) + closingCosts,
  };
}

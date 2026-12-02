/**
 * Transfer Matching Engine
 *
 * Finds money moving between the user's own accounts (credit card payments,
 * savings sweeps, checking-to-checking transfers) by pairing an outflow in one
 * account with an equal inflow in another a few days apart. Unflagged pairs
 * are counted twice by analytics and combined forecasts: once as spending in
 * the paying account and once as income in the receiving one.
 */
import type { Transaction, Account } from '../types';

export type TransferMatchConfidence = 'high' | 'medium';

export interface TransferPair {
  outflow: Transaction;
  inflow: Transaction;
  /** Inflow date minus outflow date, in whole days (can be negative: card payments often post first on the card side). */
  daysApart: number;
  confidence: TransferMatchConfidence;
  reason: string;
}

export interface TransferMatchOptions {
  /** Largest gap between the two sides, in days (default 4). */
  maxDaysApart?: number;
  /** Also return pairs whose two sides are already both flagged (default false). */
  includeFlagged?: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Words banks use on transfer and card-payment lines. */
const TRANSFER_WORDS = /\b(transfer|xfer|trnsfr|tfr|payment|pymt|pmt|epay|e-pay|autopay|auto pay|thank you|online banking|crd|credit card|card services|from (checking|savings|chk|sav)|to (checking|savings|chk|sav))\b/i;

function dayNumber(d: Date | string): number {
  const date = d instanceof Date ? d : new Date(d);
  // Calendar day in local time, so DST hour shifts don't change the gap
  return Math.round(new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() / DAY_MS);
}

/**
 * Pair outflows with equal inflows in a different account within `maxDaysApart`.
 *
 * Each transaction is used at most once; outflows are matched oldest first to
 * the closest-dated inflow, preferring one whose description looks like a
 * transfer. A pair is 'high' confidence when either description looks like a
 * transfer (card payment, xfer, ...), otherwise 'medium': equal amounts that
 * may be a coincidence, such as a card refund matching a checking purchase.
 */
export function findTransferPairs(
  transactions: Transaction[],
  accounts: Pick<Account, 'id' | 'type'>[],
  options: TransferMatchOptions = {}
): TransferPair[] {
  const maxDaysApart = options.maxDaysApart ?? 4;
  const includeFlagged = options.includeFlagged ?? false;
  const accountType = new Map(accounts.map(a => [a.id, String(a.type)]));

  const usable = transactions.filter(t => !t.isHidden && t.amount !== 0 && Number.isFinite(t.amount));

  // Inflows grouped by amount for O(1) candidate lookup
  const inflowsByAmount = new Map<number, Transaction[]>();
  for (const t of usable) {
    if (t.amount <= 0) continue;
    const list = inflowsByAmount.get(t.amount);
    if (list) list.push(t);
    else inflowsByAmount.set(t.amount, [t]);
  }

  const used = new Set<string>();
  const pairs: TransferPair[] = [];
  const outflows = usable
    .filter(t => t.amount < 0)
    .sort((a, b) => dayNumber(a.date) - dayNumber(b.date));

  for (const outflow of outflows) {
    const candidates = inflowsByAmount.get(-outflow.amount);
    if (!candidates) continue;
    const outDay = dayNumber(outflow.date);
    const outLooksLikeTransfer = TRANSFER_WORDS.test(outflow.description);

    let best: Transaction | null = null;
    let bestScore = Infinity;
    for (const inflow of candidates) {
      if (used.has(inflow.id) || inflow.accountId === outflow.accountId) continue;
      const gap = Math.abs(dayNumber(inflow.date) - outDay);
      if (gap > maxDaysApart) continue;
      // Closest date wins; a transfer-looking description breaks ties
      const score = gap * 2 + (TRANSFER_WORDS.test(inflow.description) ? 0 : 1);
      if (score < bestScore) {
        best = inflow;
        bestScore = score;
      }
    }
    if (!best) continue;

    if (!includeFlagged && outflow.isInternalTransfer && best.isInternalTransfer) {
      // Already handled; still consume both so they don't pair with something else
      used.add(best.id);
      continue;
    }

    used.add(best.id);
    const inLooksLikeTransfer = TRANSFER_WORDS.test(best.description);
    const outType = accountType.get(outflow.accountId) ?? '';
    const inType = accountType.get(best.accountId) ?? '';
    const looksLikeTransfer = outLooksLikeTransfer || inLooksLikeTransfer;

    let reason: string;
    if (!looksLikeTransfer) reason = 'Matching amounts in two accounts';
    else if (inType === 'credit' || outType === 'credit') reason = 'Credit card payment';
    else if (inType === 'savings' || outType === 'savings') reason = 'Savings transfer';
    else reason = 'Transfer between accounts';

    pairs.push({
      outflow,
      inflow: best,
      daysApart: dayNumber(best.date) - outDay,
      // Account type alone isn't enough: a card refund can equal a checking purchase
      confidence: looksLikeTransfer ? 'high' : 'medium',
      reason,
    });
  }

  // Newest first for review
  return pairs.sort((a, b) => dayNumber(b.outflow.date) - dayNumber(a.outflow.date));
}

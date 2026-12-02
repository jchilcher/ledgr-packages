import type { RecurringItem, RecurringPayment, Transaction } from '../types';
import { merchantTokens, merchantKey, commonWords, merchantNoiseWords, cleanMerchantName } from '../merchant';

export { commonWords };
import { addRecurringInterval } from './spending-baseline-engine';

/**
 * Keeps recurring items current without user upkeep:
 *  - rolls each item's next date forward past today
 *  - matches expected bill payments to imported transactions (marks them paid)
 *  - updates bill amounts that drift (mortgage escrow changes, price increases)
 *  - retires "overdue" payments that never showed up long after their due date
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Overdue payments with no matching transaction after this many days are marked skipped. */
export const STALE_OVERDUE_DAYS = 45;

export interface MaintenanceInput {
  items: RecurringItem[];
  payments: RecurringPayment[];
  /** Decrypted transactions (any order) */
  transactions: Transaction[];
  today?: Date;
}

export interface PaymentMatch {
  paymentId: string;
  recurringItemId: string;
  transactionId: string;
  paidDate: Date;
  amount: number;
}

export interface MaintenancePlan {
  nextOccurrenceUpdates: Array<{ itemId: string; nextOccurrence: Date }>;
  paymentMatches: PaymentMatch[];
  /** Overdue payments to mark as skipped (no matching transaction long after due) */
  stalePaymentIds: string[];
  amountUpdates: Array<{ itemId: string; amount: number; previous: number }>;
  /** Active items that look like the same bill entered twice (counted double in forecasts) */
  possibleDuplicates: Array<{ itemIds: [string, string]; name: string }>;
}

function startOfDay(d: Date): Date {
  const r = new Date(d);
  r.setHours(0, 0, 0, 0);
  return r;
}

function dayDiff(a: Date, b: Date): number {
  return Math.round((startOfDay(a).getTime() - startOfDay(b).getTime()) / DAY_MS);
}

/** First scheduled date on or after `from`, stepping from the item's own anchor. */
export function nextOccurrenceOnOrAfter(item: Pick<RecurringItem, 'nextOccurrence' | 'frequency' | 'endDate'>, from: Date): Date | null {
  const anchor = new Date(item.nextOccurrence);
  if (isNaN(anchor.getTime())) return null;
  const target = startOfDay(from);
  if (anchor >= target) return anchor;
  for (let n = 1; n < 100000; n++) {
    const occ = addRecurringInterval(anchor, item.frequency, n);
    if (item.endDate && occ > new Date(item.endDate)) return null;
    if (occ >= target) return occ;
  }
  return null;
}

function similarity(itemDescription: string, txDescription: string, ignore: Set<string>): number {
  const a = new Set(merchantTokens(itemDescription, ignore));
  const b = new Set(merchantTokens(txDescription, ignore));
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  // Share of the (usually shorter) item name found in the transaction
  return shared / Math.min(a.size, b.size);
}

function windowDays(frequency: RecurringItem['frequency']): number {
  switch (frequency) {
    case 'daily': return 0;
    case 'weekly': return 3;
    case 'biweekly': return 5;
    default: return 10;
  }
}

function median(values: number[]): number {
  const s = [...values].sort((x, y) => x - y);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

export function planRecurringMaintenance(input: MaintenanceInput): MaintenancePlan {
  const today = startOfDay(input.today ?? new Date());
  const plan: MaintenancePlan = { nextOccurrenceUpdates: [], paymentMatches: [], stalePaymentIds: [], amountUpdates: [], possibleDuplicates: [] };
  const itemsById = new Map(input.items.map(i => [i.id, i]));

  // 1. Roll next dates forward
  for (const item of input.items) {
    if (!item.isActive) continue;
    const next = nextOccurrenceOnOrAfter(item, today);
    if (next && next.getTime() !== new Date(item.nextOccurrence).getTime()) {
      plan.nextOccurrenceUpdates.push({ itemId: item.id, nextOccurrence: next });
    }
  }

  // 2. Match open payments to transactions
  const linked = new Set(input.payments.filter(p => p.transactionId).map(p => p.transactionId as string));
  const ignore = merchantNoiseWords(input.transactions);
  const candidates = input.transactions.filter(t => !t.isHidden && !linked.has(t.id));

  const open = input.payments
    .filter(p => (p.status === 'pending' || p.status === 'overdue') && !p.transactionId)
    .filter(p => dayDiff(new Date(p.dueDate), today) <= 3) // due (or nearly due) only
    .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime());

  const used = new Set<string>();
  for (const payment of open) {
    const item = itemsById.get(payment.recurringItemId);
    if (!item) continue;
    const due = new Date(payment.dueDate);
    const win = windowDays(item.frequency);
    const expected = Math.abs(payment.amount || item.amount);
    let best: { tx: Transaction; score: number } | null = null;

    for (const tx of candidates) {
      if (used.has(tx.id)) continue;
      if (Math.sign(tx.amount) !== Math.sign(item.amount)) continue;
      const days = dayDiff(new Date(tx.date), due);
      if (Math.abs(days) > win) continue;

      const sim = similarity(item.description, tx.description, ignore);
      const sameCategory = !!item.categoryId && tx.categoryId === item.categoryId;
      const amountDiff = expected > 0 ? Math.abs(Math.abs(tx.amount) - expected) / expected : 1;

      // Same merchant: amounts may vary (utilities). Category-only: amount must be close.
      let ok = false;
      if (sim >= 0.99) ok = amountDiff <= 0.75;
      else if (sim >= 0.5) ok = amountDiff <= 0.25;
      else if (sameCategory) ok = amountDiff <= 0.03;
      if (!ok) continue;
      if (item.accountId && tx.accountId !== item.accountId && sim < 0.5) continue;

      const score = sim * 2 + (sameCategory ? 0.3 : 0) - Math.abs(days) / 15 - amountDiff
        + (item.accountId && tx.accountId === item.accountId ? 0.2 : 0);
      if (!best || score > best.score) best = { tx, score };
    }

    if (best) {
      used.add(best.tx.id);
      plan.paymentMatches.push({
        paymentId: payment.id,
        recurringItemId: item.id,
        transactionId: best.tx.id,
        paidDate: new Date(best.tx.date),
        amount: best.tx.amount,
      });
    } else if (payment.status === 'overdue' || dayDiff(today, due) > 0) {
      if (dayDiff(today, due) > STALE_OVERDUE_DAYS) plan.stalePaymentIds.push(payment.id);
    }
  }

  // 3. Keep bill amounts current: median of the last 3 actual payments
  const txById = new Map(input.transactions.map(t => [t.id, t]));
  const paidByItem = new Map<string, Array<{ date: number; amount: number }>>();
  for (const p of input.payments) {
    const tx = p.transactionId ? txById.get(p.transactionId) : undefined;
    if (!tx) continue;
    const list = paidByItem.get(p.recurringItemId) || [];
    list.push({ date: new Date(tx.date).getTime(), amount: tx.amount });
    paidByItem.set(p.recurringItemId, list);
  }
  for (const m of plan.paymentMatches) {
    const list = paidByItem.get(m.recurringItemId) || [];
    list.push({ date: m.paidDate.getTime(), amount: m.amount });
    paidByItem.set(m.recurringItemId, list);
  }
  for (const [itemId, list] of paidByItem) {
    const item = itemsById.get(itemId);
    if (!item || !item.isActive) continue;
    const recent = list.sort((a, b) => b.date - a.date).slice(0, 3).map(x => x.amount);
    const amount = median(recent);
    const diff = Math.abs(amount - item.amount);
    if (diff >= 100 && diff / Math.max(1, Math.abs(item.amount)) >= 0.01) {
      plan.amountUpdates.push({ itemId, amount, previous: item.amount });
    }
  }

  // 4. Same bill entered twice
  const active = input.items.filter(i => i.isActive);
  for (let a = 0; a < active.length; a++) {
    for (let b = a + 1; b < active.length; b++) {
      const x = active[a];
      const y = active[b];
      if (x.frequency !== y.frequency || Math.sign(x.amount) !== Math.sign(y.amount)) continue;
      const sameKey = merchantKey(x.description) !== '' && merchantKey(x.description) === merchantKey(y.description);
      if (!sameKey && similarity(x.description, y.description, ignore) < 0.99) continue;
      const big = Math.max(Math.abs(x.amount), Math.abs(y.amount));
      if (big === 0 || Math.abs(Math.abs(x.amount) - Math.abs(y.amount)) / big > 0.3) continue;
      // Same schedule too: next dates within a few days of each other
      const nx = nextOccurrenceOnOrAfter(x, today);
      const ny = nextOccurrenceOnOrAfter(y, today);
      if (!nx || !ny || Math.abs(dayDiff(nx, ny)) > Math.max(3, windowDays(x.frequency))) continue;
      plan.possibleDuplicates.push({ itemIds: [x.id, y.id], name: cleanMerchantName(x.description, ignore) });
    }
  }

  return plan;
}

/**
 * Find transactions imported more than once.
 *
 * The same statement imported twice, in two export formats, produces rows
 * that differ only in spacing ("APX SUREPAY-S1" vs "APX      SUREPAY-S1").
 * Exact-match duplicate checks miss them, and every total covering those
 * months is counted twice.
 *
 * Rows are the same when account, date, amount and description (spaces
 * collapsed, case ignored) match. Two identical purchases on the same day
 * legitimately look alike, so a group only has extras beyond the largest
 * number of copies that arrived in a single import: if one import brought
 * two identical coffees, two are kept.
 */

export interface DuplicateCandidate {
  id: string;
  accountId: string;
  date: Date | number | string;
  amount: number;
  description: string;
  /** When the row was imported */
  createdAt: Date | number | string;
  categoryId?: string | null;
  categorySource?: string | null;
  isInternalTransfer?: boolean;
  isHidden?: boolean;
  notes?: string | null;
}

export interface DuplicateMerge {
  keepId: string;
  removeId: string;
}

export interface DuplicateGroup {
  accountId: string;
  date: Date;
  amount: number;
  description: string;
  keepIds: string[];
  removeIds: string[];
}

export interface DuplicatePlan {
  groups: DuplicateGroup[];
  merges: DuplicateMerge[];
  /** State to copy onto kept rows so nothing the user did is lost */
  keeperUpdates: Array<{
    id: string;
    categoryId?: string;
    categorySource?: string | null;
    isInternalTransfer?: boolean;
    isHidden?: boolean;
    notes?: string;
  }>;
  summary: {
    rowsToRemove: number;
    /** Positive cents of spending counted twice (excluding transfers/hidden) */
    extraSpending: number;
    /** Positive cents of income counted twice (excluding transfers/hidden) */
    extraIncome: number;
    /** Extra rows per month, YYYY-MM -> count */
    byMonth: Record<string, number>;
    firstDate: Date | null;
    lastDate: Date | null;
  };
}

/** Gap between createdAt values that separates two imports */
const IMPORT_GAP_MS = 10 * 60 * 1000;

const ms = (v: Date | number | string) => (v instanceof Date ? v.getTime() : typeof v === 'number' ? v : new Date(v).getTime());

export function normalizeDescriptionForDuplicates(description: string): string {
  return description.toUpperCase().replace(/\s+/g, ' ').trim();
}

export function duplicateKey(t: Pick<DuplicateCandidate, 'accountId' | 'date' | 'amount' | 'description'>): string {
  return `${t.accountId}|${ms(t.date)}|${t.amount}|${normalizeDescriptionForDuplicates(t.description)}`;
}

/** How much user-made state a row carries; the richest copies are kept */
function stateScore(t: DuplicateCandidate, referenced: Set<string>, uncategorizedId?: string): number {
  let s = 0;
  if (referenced.has(t.id)) s += 8;
  if (t.categorySource === 'manual') s += 4;
  if (t.isInternalTransfer) s += 2;
  if (t.notes) s += 1;
  if (t.isHidden) s += 1;
  if (t.categoryId && t.categoryId !== uncategorizedId) s += 1;
  return s;
}

/**
 * @param referenced ids that other records point at (bill payments, splits,
 *   tags, reimbursements...), preferred as keepers
 */
export function planDuplicateRepair(
  transactions: DuplicateCandidate[],
  options: { referenced?: Set<string>; uncategorizedId?: string } = {}
): DuplicatePlan {
  const referenced = options.referenced ?? new Set<string>();
  const byKey = new Map<string, DuplicateCandidate[]>();
  for (const t of transactions) {
    const k = duplicateKey(t);
    const list = byKey.get(k);
    if (list) list.push(t); else byKey.set(k, [t]);
  }

  const plan: DuplicatePlan = {
    groups: [],
    merges: [],
    keeperUpdates: [],
    summary: { rowsToRemove: 0, extraSpending: 0, extraIncome: 0, byMonth: {}, firstDate: null, lastDate: null },
  };

  for (const rows of byKey.values()) {
    if (rows.length < 2) continue;

    // Count copies per import (clusters of createdAt)
    const sorted = [...rows].sort((a, b) => ms(a.createdAt) - ms(b.createdAt));
    let maxPerImport = 1;
    let run = 1;
    for (let i = 1; i < sorted.length; i++) {
      if (ms(sorted[i].createdAt) - ms(sorted[i - 1].createdAt) <= IMPORT_GAP_MS) run++;
      else run = 1;
      maxPerImport = Math.max(maxPerImport, run);
    }
    const extras = rows.length - maxPerImport;
    if (extras <= 0) continue;

    const ranked = [...rows].sort((a, b) =>
      stateScore(b, referenced, options.uncategorizedId) - stateScore(a, referenced, options.uncategorizedId) ||
      ms(a.createdAt) - ms(b.createdAt)
    );
    const keep = ranked.slice(0, maxPerImport);
    const remove = ranked.slice(maxPerImport);
    const keeper = keep[0];

    // Merge what the removed copies carry onto the keeper
    const update: DuplicatePlan['keeperUpdates'][number] = { id: keeper.id };
    let changed = false;
    for (const r of remove) {
      if (r.isInternalTransfer && !keeper.isInternalTransfer) { update.isInternalTransfer = true; changed = true; }
      if (r.isHidden && !keeper.isHidden) { update.isHidden = true; changed = true; }
      if (r.notes && !keeper.notes && !update.notes) { update.notes = r.notes; changed = true; }
      const keeperHasCategory = !!keeper.categoryId && keeper.categoryId !== options.uncategorizedId && keeper.categorySource === 'manual';
      const removedIsBetter = r.categoryId && r.categoryId !== options.uncategorizedId &&
        (r.categorySource === 'manual' || !keeper.categoryId || keeper.categoryId === options.uncategorizedId);
      if (!keeperHasCategory && removedIsBetter && !update.categoryId) {
        update.categoryId = r.categoryId!;
        update.categorySource = r.categorySource ?? null;
        changed = true;
      }
      plan.merges.push({ keepId: keeper.id, removeId: r.id });
    }
    if (changed) plan.keeperUpdates.push(update);

    const date = new Date(ms(keeper.date));
    plan.groups.push({
      accountId: keeper.accountId,
      date,
      amount: keeper.amount,
      description: keeper.description,
      keepIds: keep.map(k => k.id),
      removeIds: remove.map(r => r.id),
    });

    plan.summary.rowsToRemove += extras;
    // Inflation in today's totals: rows counted now minus rows counted after the merge
    // (a duplicate can still count as spending while its twin is flagged as a transfer)
    const counts = (t: { isInternalTransfer?: boolean; isHidden?: boolean }) => !t.isInternalTransfer && !t.isHidden;
    const countedNow = rows.filter(counts).length;
    const countedAfter = keep.filter(k => counts(k.id === keeper.id
      ? { isInternalTransfer: k.isInternalTransfer || update.isInternalTransfer, isHidden: k.isHidden || update.isHidden }
      : k)).length;
    const inflated = Math.max(0, countedNow - countedAfter);
    if (keeper.amount < 0) plan.summary.extraSpending += -keeper.amount * inflated;
    else plan.summary.extraIncome += keeper.amount * inflated;
    const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    plan.summary.byMonth[month] = (plan.summary.byMonth[month] ?? 0) + extras;
    if (!plan.summary.firstDate || date < plan.summary.firstDate) plan.summary.firstDate = date;
    if (!plan.summary.lastDate || date > plan.summary.lastDate) plan.summary.lastDate = date;
  }

  plan.groups.sort((a, b) => b.date.getTime() - a.date.getTime());
  return plan;
}

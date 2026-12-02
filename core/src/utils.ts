import { Transaction } from './types';

export function excludeTransfers<T extends Pick<Transaction, 'isInternalTransfer'> & Partial<Pick<Transaction, 'isHidden'>>>(
  transactions: T[]
): T[] {
  return transactions.filter(t => !t.isInternalTransfer && !t.isHidden);
}

/**
 * Add calendar months in local time, clamping the day to the target month's
 * length. `setMonth` overflows instead (Jan 31 + 1 month = Mar 3), which skips
 * February and makes month-end schedules drift.
 *
 * @param day Day of month to land on (defaults to the input's day).
 */
export function addMonthsClamped(date: Date, months: number, day: number = date.getDate()): Date {
  const target = new Date(date.getFullYear(), date.getMonth() + months, 1,
    date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds());
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(day, lastDay));
  return target;
}

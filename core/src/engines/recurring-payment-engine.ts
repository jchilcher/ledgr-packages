import { RecurringItem, RecurringPayment, RecurringFrequency } from '../types';
import { addMonthsClamped } from '../utils';

export interface RecurringPaymentDependencies {
  getActiveRecurringItems: () => RecurringItem[];
  getPaymentsForItem: (itemId: string) => RecurringPayment[];
  createPayment: (payment: Omit<RecurringPayment, 'id' | 'createdAt'>) => RecurringPayment;
  updatePayment: (id: string, updates: Partial<RecurringPayment>) => void;
}

/**
 * Calculate the next due date for a recurring item based on its frequency.
 * Month-based schedules land on `dayOfMonth` (or the start date's day),
 * clamped to short months, so a bill on the 31st is due Feb 28 and then
 * returns to Mar 31 instead of skipping February.
 */
function calculateNextDueDate(
  currentDate: Date,
  frequency: RecurringFrequency,
  dayOfMonth?: number | null,
  startDate?: Date
): Date {
  const next = new Date(currentDate);
  const anchorDay = dayOfMonth || (startDate ? new Date(startDate).getDate() : currentDate.getDate());

  switch (frequency) {
    case 'daily':
      next.setDate(next.getDate() + 1);
      return next;
    case 'weekly':
      next.setDate(next.getDate() + 7);
      return next;
    case 'biweekly':
      next.setDate(next.getDate() + 14);
      return next;
    case 'monthly':
      return addMonthsClamped(currentDate, 1, anchorDay);
    case 'quarterly':
      return addMonthsClamped(currentDate, 3, anchorDay);
    case 'yearly':
      return addMonthsClamped(currentDate, 12, anchorDay);
    default:
      return addMonthsClamped(currentDate, 1, anchorDay);
  }
}

/** Same local calendar day. */
function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * Generate payment records for all active items with enableReminders=true.
 * Generates for current period + 1 month ahead.
 * Idempotent: skip if payment already exists for same recurringItemId + due month.
 * Mark past-due pending payments as overdue.
 */
export function generatePayments(deps: RecurringPaymentDependencies): { generated: number; overdue: number } {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const endDate = addMonthsClamped(now, 1);

  const items = deps.getActiveRecurringItems();
  const activeItems = items.filter(item => item.enableReminders && item.isActive);

  let generated = 0;
  let overdue = 0;

  // Process each active recurring item
  for (const item of activeItems) {
    const existingPayments = deps.getPaymentsForItem(item.id);

    // Generate payments from nextOccurrence through endDate
    let currentDueDate = new Date(item.nextOccurrence);

    while (currentDueDate <= endDate) {
      // Check if a payment already exists for this occurrence. Month-based
      // items match by month/year (tolerates a manually moved due date);
      // daily/weekly/biweekly items occur several times a month, so match by day.
      const subMonthly = item.frequency === 'daily' || item.frequency === 'weekly' || item.frequency === 'biweekly';
      const existingForPeriod = existingPayments.find(p => {
        const pDueDate = new Date(p.dueDate);
        if (subMonthly) return sameDay(pDueDate, currentDueDate);
        return pDueDate.getMonth() === currentDueDate.getMonth() &&
               pDueDate.getFullYear() === currentDueDate.getFullYear();
      });

      if (!existingForPeriod) {
        // Create new payment
        deps.createPayment({
          recurringItemId: item.id,
          dueDate: new Date(currentDueDate),
          paidDate: null,
          amount: item.amount,
          status: 'pending',
          transactionId: null,
        });
        generated++;
      }

      // Calculate next due date
      currentDueDate = calculateNextDueDate(
        currentDueDate,
        item.frequency,
        item.dayOfMonth,
        item.startDate
      );
    }
  }

  // Mark overdue payments
  const allItems = items.filter(item => item.enableReminders);
  for (const item of allItems) {
    const payments = deps.getPaymentsForItem(item.id);
    for (const payment of payments) {
      // Due today is not overdue yet
      if (payment.status === 'pending' && new Date(payment.dueDate) < startOfToday) {
        deps.updatePayment(payment.id, { status: 'overdue' });
        overdue++;
      }
    }
  }

  return { generated, overdue };
}

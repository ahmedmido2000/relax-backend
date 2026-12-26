/**
 * P5 pure manual-payment rules (no Nest/Prisma). Amounts are Prisma.Decimal SAR (2 decimals).
 */
import { Prisma } from '../generated/prisma/client.js';
import type { BookingPaymentStatus, BookingStatus, PaymentStatus } from '../generated/prisma/enums.js';

type Decimal = Prisma.Decimal;

/** Bookings a payment can be recorded for (cash is often collected after the visit, so COMPLETED counts). */
export const PAYABLE_BOOKING_STATUSES: readonly BookingStatus[] = ['PENDING', 'CONFIRMED', 'ON_THE_WAY', 'IN_PROGRESS', 'COMPLETED'];

/** PENDING -> CONFIRMED | REJECTED. CONFIRMED and REJECTED are final. */
export const canReview = (status: PaymentStatus): boolean => status === 'PENDING';

/** Amount still open for new submissions: total - confirmed - pending (never below 0). */
export function outstandingAmount(total: Decimal, confirmed: Decimal, pending: Decimal): Decimal {
  const open = total.sub(confirmed).sub(pending);
  return open.isNegative() ? new Prisma.Decimal(0) : open;
}

/** Nothing to pay (a fully discounted or free booking) counts as paid, so it can be reviewed and closed. */
export function bookingPaymentStatus(total: Decimal, paid: Decimal): BookingPaymentStatus {
  if (total.lte(0)) return 'PAID';
  if (paid.lte(0)) return 'UNPAID';
  return paid.gte(total) ? 'PAID' : 'PARTIALLY_PAID';
}

export const sumAmounts = (rows: { amount: Decimal }[]): Decimal =>
  rows.reduce((sum, r) => sum.add(r.amount), new Prisma.Decimal(0));

import { Prisma } from '../generated/prisma/client.js';
import type { AuditService } from '../audit/audit.service.js';

/** The refundable part of what was paid: paid × (100 − fee) / 100, in halalas. Pure, for tests and the UI preview. */
export function refundAmount(paid: Prisma.Decimal, feePercent: number): Prisma.Decimal {
  if (paid.lte(0) || feePercent >= 100) return new Prisma.Decimal(0);
  return paid.mul(100 - feePercent).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

/**
 * On cancellation, return what the customer paid (every confirmed payment: cash, card, transfer, wallet, points)
 * minus the cancellation fee to her wallet, as one CREDIT_REFUND row linked to the booking (unique, so a booking is
 * refunded once). Runs in the cancelling transaction. Returns the refunded SAR (0 when nothing was paid).
 */
export async function refundCancelledBooking(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  bookingId: string,
  feePercent: number,
  actorUserId: string | null,
): Promise<Prisma.Decimal> {
  const booking = await tx.booking.findUnique({ where: { id: bookingId }, select: { customerId: true, paidAmount: true } });
  if (!booking) return new Prisma.Decimal(0);
  // Prepaid sessions go back to their pack (not to the wallet as money), whatever the fee.
  const sessionPaid = booking.paidAmount.gt(0) ? await restoreSessionsOf(tx, audit, bookingId, actorUserId) : new Prisma.Decimal(0);
  const amount = refundAmount(booking.paidAmount.sub(sessionPaid), feePercent);
  if (amount.lte(0)) return amount;
  const existing = await tx.walletTransaction.findUnique({ where: { bookingId } });
  if (existing) return new Prisma.Decimal(0);
  await tx.walletTransaction.create({
    data: {
      customerId: booking.customerId,
      type: 'CREDIT_REFUND',
      amount,
      bookingId,
      reason: feePercent > 0 ? `refund minus ${feePercent}% cancellation fee` : 'refund',
      createdByUserId: actorUserId ?? booking.customerId,
    },
  });
  await tx.booking.update({ where: { id: bookingId }, data: { refundedAmount: amount } });
  await audit.record(tx, {
    actorUserId,
    action: 'BOOKING_REFUNDED_TO_WALLET',
    entityType: 'BOOKING',
    entityId: bookingId,
    before: { paidAmount: booking.paidAmount.toFixed(2) },
    after: { refundedAmount: amount.toFixed(2), feePercent },
  });
  return amount;
}

/** Reverses the session-pack uses of a cancelled booking (each session back to its pack). Returns their SAR. */
async function restoreSessionsOf(tx: Prisma.TransactionClient, audit: AuditService, bookingId: string, actorUserId: string | null): Promise<Prisma.Decimal> {
  const paid = await tx.payment.findMany({ where: { bookingId, status: 'CONFIRMED', method: 'SESSION_PACK' }, select: { amount: true } });
  const total = paid.reduce((sum, p) => sum.add(p.amount), new Prisma.Decimal(0));
  if (paid.length === 0) return total; // no prepaid sessions on this booking
  const uses = await tx.sessionPackUse.findMany({ where: { bookingId, reversedAt: null } });
  for (const u of uses) {
    await tx.sessionPackUse.update({ where: { id: u.id }, data: { reversedAt: new Date() } });
    await tx.sessionPack.update({ where: { id: u.packId }, data: { sessionsUsed: { decrement: 1 } } });
    await audit.record(tx, { actorUserId, action: 'SESSION_RESTORED', entityType: 'BOOKING', entityId: bookingId, after: { packId: u.packId } });
  }
  return total;
}

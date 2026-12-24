import { Prisma } from '../generated/prisma/client.js';
import type { AuditService } from '../audit/audit.service.js';

/** The refundable part of what was paid: paid × (100 − fee) / 100, in halalas. Pure, for tests and the UI preview. */
export function refundAmount(paid: Prisma.Decimal, feePercent: number): Prisma.Decimal {
  if (paid.lte(0) || feePercent >= 100) return new Prisma.Decimal(0);
  return paid.mul(100 - feePercent).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

/** rejectionReason of a payment still under review when its booking was cancelled. */
export const BOOKING_CANCELLED_PAYMENT_REASON = 'تم إلغاء الحجز';

/** Which provider holds an online payment: Tabby payment ids are UUIDs, card charges are chg_... (dev_... locally). */
export const onlineMethodOf = (chargeId: string): 'CARD' | 'TABBY' => (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(chargeId) ? 'TABBY' : 'CARD');

export interface RefundResult {
  /** SAR credited to the wallet now. */
  wallet: Prisma.Decimal;
  /** SAR on its way back to the card or Tabby account that paid. */
  online: Prisma.Decimal;
  onlineTo: 'CARD' | 'TABBY';
}

/**
 * Splits a refund: each online payment gets its own share back (minus the fee), never more than the total; the rest
 * (cash, transfer, wallet, points) is for the wallet.
 */
export function splitRefund(total: Prisma.Decimal, online: Prisma.Decimal[], feePercent: number): { online: Prisma.Decimal[]; wallet: Prisma.Decimal } {
  let left = total;
  const shares = online.map((paid) => {
    const share = Prisma.Decimal.min(refundAmount(paid, feePercent), left);
    left = left.sub(share);
    return share;
  });
  return { online: shares, wallet: left };
}

/**
 * On cancellation, return what the customer paid minus the cancellation fee, once per booking. Money paid online goes
 * back to the card or Tabby account that paid it: one GatewayRefund row per payment, sent to the provider after the
 * commit (GatewayRefundsService). Everything else goes to her wallet as one CREDIT_REFUND row. An online payment that
 * was still under review was never counted as paid, so it goes back in full. Runs in the cancelling transaction,
 * after the pending payments were rejected.
 */
export async function refundCancelledBooking(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  bookingId: string,
  feePercent: number,
  actorUserId: string | null,
): Promise<RefundResult> {
  const ZERO = new Prisma.Decimal(0);
  const nothing: RefundResult = { wallet: ZERO, online: ZERO, onlineTo: 'CARD' };
  const booking = await tx.booking.findUnique({ where: { id: bookingId }, select: { customerId: true, paidAmount: true } });
  if (!booking) return nothing;
  // Prepaid sessions go back to their pack (not to the wallet as money), whatever the fee.
  const sessionPaid = booking.paidAmount.gt(0) ? await restoreSessionsOf(tx, audit, bookingId, actorUserId) : ZERO;
  const amount = refundAmount(booking.paidAmount.sub(sessionPaid), feePercent);
  if (await tx.walletTransaction.findUnique({ where: { bookingId } })) return nothing;
  const payments = (await tx.payment.findMany({
    where: { bookingId, method: 'ONLINE', reference: { not: null }, OR: [{ status: 'CONFIRMED' }, { status: 'REJECTED', rejectionReason: BOOKING_CANCELLED_PAYMENT_REASON }] },
    select: { id: true, amount: true, reference: true, status: true },
    orderBy: { createdAt: 'asc' },
  }));
  const confirmed = payments.filter((p) => p.status === 'CONFIRMED');
  const split = splitRefund(amount, confirmed.map((p) => p.amount), feePercent);
  const back = [
    ...confirmed.map((p, i) => ({ ...p, amount: split.online[i]! })),
    ...payments.filter((p) => p.status !== 'CONFIRMED'),
  ].filter((p) => p.amount.gt(0));
  for (const p of back) {
    const method = onlineMethodOf(p.reference!);
    await tx.gatewayRefund.create({
      data: { bookingId, paymentId: p.id, customerId: booking.customerId, method, chargeId: p.reference!, amount: p.amount, createdByUserId: actorUserId },
    });
    await audit.record(tx, {
      actorUserId, action: 'BOOKING_REFUND_REQUESTED', entityType: 'BOOKING', entityId: bookingId,
      after: { amount: Number(p.amount), method, paymentId: p.id, feePercent },
    });
  }
  if (split.wallet.gt(0)) {
    await tx.walletTransaction.create({
      data: {
        customerId: booking.customerId,
        type: 'CREDIT_REFUND',
        amount: split.wallet,
        bookingId,
        reason: feePercent > 0 ? `refund minus ${feePercent}% cancellation fee` : 'refund',
        createdByUserId: actorUserId ?? booking.customerId,
      },
    });
    await audit.record(tx, {
      actorUserId,
      action: 'BOOKING_REFUNDED_TO_WALLET',
      entityType: 'BOOKING',
      entityId: bookingId,
      before: { paidAmount: booking.paidAmount.toFixed(2) },
      after: { refundedAmount: split.wallet.toFixed(2), feePercent },
    });
  }
  if (amount.gt(0)) await tx.booking.update({ where: { id: bookingId }, data: { refundedAmount: amount } });
  return {
    wallet: split.wallet,
    online: back.reduce((s, p) => s.add(p.amount), ZERO),
    onlineTo: back[0] ? onlineMethodOf(back[0].reference!) : 'CARD',
  };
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

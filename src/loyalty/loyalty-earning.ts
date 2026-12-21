import type { AuditService } from '../audit/audit.service.js';
import { Prisma } from '../generated/prisma/client.js';

/** F5: the single settings row, created by the M3 migration with pointsPerSar = 1. */
export const LOYALTY_SETTINGS_ID = 'default';
/** Approved default (1 point per SAR), used only if the settings row is missing. */
export const DEFAULT_POINTS_PER_SAR = 1;
/** F6 approved defaults: 1 point = 0.05 SAR; at least 100 whole points per points payment. */
export const DEFAULT_POINT_VALUE_SAR = 0.05;
export const DEFAULT_MIN_REDEEM_POINTS = 100;

type Decimal = Prisma.Decimal;
const D = (v: number | string | Decimal) => new Prisma.Decimal(v);

/**
 * Approved F5 basis: services + add-ons AFTER the discount, EXCLUDING VAT and the delivery fee, from the booking's
 * own pricing snapshot. Catalog prices are VAT-inclusive, so the net is (discountable - discount) / (1 + vatRate).
 *
 * F6: no points on the part paid WITH points. The points-paid SAR is allocated proportionally across the whole
 * invoice (services, delivery fee and VAT alike), so the services share keeps (1 - pointsPaid / totalPayable) of its
 * value. Wallet payments count as normal (non-points) payments. Rounded DOWN to halalas (never overstated).
 */
export function eligibleNetAmount(
  b: { discountableAmount: Decimal; discountAmount: Decimal; vatRate: Decimal; totalPayable?: Decimal },
  pointsPaid: Decimal | number = 0,
): Decimal {
  let gross = D(b.discountableAmount).sub(b.discountAmount);
  if (gross.lte(0)) return D(0);
  const paidWithPoints = D(pointsPaid);
  if (paidWithPoints.gt(0)) {
    const total = D(b.totalPayable ?? 0);
    if (total.lte(0) || paidWithPoints.gte(total)) return D(0);
    gross = gross.mul(total.sub(paidWithPoints)).div(total);
  }
  return gross.div(D(1).add(b.vatRate)).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
}

/** Whole points, rounded down: floor(pointsPerSar x eligible net amount). */
export function pointsFor(eligible: Decimal, pointsPerSar: Decimal): number {
  return D(eligible).mul(pointsPerSar).toDecimalPlaces(0, Prisma.Decimal.ROUND_DOWN).toNumber();
}

export interface LoyaltyCredit {
  points: number;
  eligibleAmount: number;
  pointsPerSar: number;
  /** F6: SAR paid with points on this booking (excluded from the basis). */
  pointsPaidAmount: number;
}

/**
 * F5: credits the booking's points once it is BOTH COMPLETED and PAID. Call it inside the transaction that made one
 * of the two conditions true (admin/staff completion, or payment confirmation), after that write. Both paths write
 * the same booking row (status update / payment confirmation lock it), so for one booking they run one after the
 * other and the second one sees the first one's result.
 *
 * Exactly once: INSERT ... ON CONFLICT DO NOTHING (createMany skipDuplicates) against the unique (booking_id, type).
 * A duplicate attempt inserts nothing and does not abort the transaction; only a real insert is audited.
 * Returns the credit, or null when nothing was credited.
 */
export async function creditLoyaltyIfEarned(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  bookingId: string,
  actorUserId: string,
): Promise<LoyaltyCredit | null> {
  const b = await tx.booking.findUnique({ where: { id: bookingId } });
  if (!b || b.status !== 'COMPLETED' || b.paymentStatus !== 'PAID') return null;
  const settings = await tx.loyaltySettings.findUnique({ where: { id: LOYALTY_SETTINGS_ID } });
  const rate = settings ? D(settings.pointsPerSar) : D(DEFAULT_POINTS_PER_SAR);
  // F6: SAR of this booking paid with points earns nothing; neither does a prepaid session (the pack was the purchase).
  const pointsPaid = (await tx.payment.findMany({ where: { bookingId: b.id, status: 'CONFIRMED', method: { in: ['LOYALTY_POINTS', 'SESSION_PACK'] } }, select: { amount: true } }))
    .reduce((sum, p) => sum.add(p.amount), D(0));
  const eligible = eligibleNetAmount(b, pointsPaid);
  const points = pointsFor(eligible, rate);
  if (points <= 0) return null;
  const inserted = await tx.loyaltyTransaction.createMany({
    data: [{ customerId: b.customerId, type: 'EARNED', points, bookingId: b.id, eligibleAmount: eligible, pointsPerSar: rate, pointsPaidAmount: pointsPaid }],
    skipDuplicates: true,
  });
  if (inserted.count !== 1) return null; // already credited for this booking
  const credit = { points, eligibleAmount: eligible.toNumber(), pointsPerSar: rate.toNumber(), pointsPaidAmount: pointsPaid.toNumber() };
  await audit.record(tx, {
    actorUserId,
    action: 'LOYALTY_POINTS_EARNED',
    entityType: 'BOOKING',
    entityId: b.id,
    after: { customerId: b.customerId, ...credit },
  });
  return credit;
}

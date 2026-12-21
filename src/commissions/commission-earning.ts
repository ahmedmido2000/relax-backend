import type { AuditService } from '../audit/audit.service.js';
import { Prisma } from '../generated/prisma/client.js';

type Decimal = Prisma.Decimal;
const D = (v: number | string | Decimal) => new Prisma.Decimal(v);

/**
 * Approved W2-F3 basis: services + add-ons AFTER the discount, EXCLUDING VAT and the delivery fee, from the booking's
 * own pricing snapshot (never recomputed from the catalog): (totalPayable - deliveryFee) / (1 + vatRate), rounded
 * half-up to halalas. Catalog prices and the delivery fee are VAT-inclusive (bookings price delivery as taxable), so
 * this removes the delivery fee together with its own VAT; subtracting both vatAmount and the gross delivery fee would
 * remove the delivery VAT twice. Same basis as F5 loyalty (without its points-payment adjustment). A missing delivery
 * fee or VAT rate counts as 0. Never negative.
 */
export function commissionBasis(b: { totalPayable: Decimal; deliveryFee?: Decimal | null; vatRate?: Decimal | null }): Decimal {
  const gross = D(b.totalPayable).sub(b.deliveryFee ?? 0);
  if (gross.lte(0)) return D(0);
  return gross.div(D(1).add(b.vatRate ?? 0)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

/** amount = round(basis x rate / 100, 2), half-up. */
export function commissionAmount(basis: Decimal, ratePercent: Decimal): Decimal {
  return D(basis).mul(ratePercent).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

export interface EarnedCommission {
  commissionId: string;
  staffId: string;
  bookingId: string;
  basis: number;
  rate: number;
  amount: number;
}

/**
 * W2-F3: records the staff commission once the booking is BOTH COMPLETED and PAID. Call it inside the transaction that
 * made one of the two conditions true (admin/staff completion, payment confirmation, instant wallet/points payment),
 * after that write, next to the F5 loyalty earning. Those writes all update or lock the booking row, so for one
 * booking they run one after the other and the second one sees the first one's result.
 *
 * Exactly once: INSERT ... ON CONFLICT DO NOTHING (createMany skipDuplicates) against the unique booking_id. A
 * duplicate inserts nothing and does not abort the transaction; only a real insert is audited. No row when the rate
 * or the amount is 0. The rate is the service's commissionRate when set, else the staff member's, at earning time (snapshot on the row).
 */
export async function earnCommissionIfEligible(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  bookingId: string,
  actorUserId: string,
): Promise<EarnedCommission | null> {
  const b = await tx.booking.findUnique({ where: { id: bookingId } });
  if (!b || b.status !== 'COMPLETED' || b.paymentStatus !== 'PAID' || !b.staffId) return null;
  const staff = await tx.staff.findUnique({ where: { id: b.staffId } });
  if (!staff) return null;
  // The service's own rate wins over the specialist's (not for package visits, priced as a whole).
  const service = b.packageId ? null : await tx.service.findUnique({ where: { id: b.serviceId }, select: { commissionRate: true } });
  const rateSource = service?.commissionRate != null ? 'SERVICE' : 'STAFF';
  const rate = D(service?.commissionRate ?? staff.commissionRate ?? 0);
  if (rate.lte(0)) return null;
  const basis = commissionBasis(b);
  if (basis.lte(0)) return null; // e.g. fully discounted
  const amount = commissionAmount(basis, rate);
  if (amount.lte(0)) return null; // no zero-amount rows
  const inserted = await tx.commission.createMany({
    data: [{ staffId: staff.id, bookingId: b.id, basis, rate, amount, status: 'EARNED', rateSource }],
    skipDuplicates: true,
  });
  if (inserted.count !== 1) return null; // already earned for this booking
  const row = await tx.commission.findUniqueOrThrow({ where: { bookingId: b.id } });
  const earned: EarnedCommission = {
    commissionId: row.id, staffId: staff.id, bookingId: b.id, basis: basis.toNumber(), rate: rate.toNumber(), amount: amount.toNumber(),
  };
  await audit.record(tx, {
    actorUserId,
    action: 'COMMISSION_EARNED',
    entityType: 'COMMISSION',
    entityId: row.id,
    after: { bookingId: b.id, staffId: staff.id, basis: earned.basis, rate: earned.rate, rateSource, amount: earned.amount },
  });
  return earned;
}

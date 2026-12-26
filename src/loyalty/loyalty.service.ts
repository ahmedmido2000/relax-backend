import { HttpStatus, Injectable } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AuditService } from '../audit/audit.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyToApi } from '../common/money.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { bookingNumbers } from '../bookings/booking-number.js';
import { DEFAULT_POINTS_PER_SAR, LOYALTY_SETTINGS_ID } from './loyalty-earning.js';

export const LOYALTY_RECENT_ENTRIES = 20;

export interface LoyaltyEntryDto {
  id: string;
  /** EARNED (+points for a completed, paid booking) or REDEEMED (F6: -points spent on a payment). */
  type: 'EARNED' | 'REDEEMED' | 'EXPIRED';
  points: number;
  /** EARNED: the booking that earned the points. */
  bookingId: string | null;
  /** Number of that booking (null for bookings made before orders). */
  orderNumber: number | null;
  /** EARNED: basis used (services + add-ons after discount and points-paid share, excl. VAT and delivery fee, SAR). */
  eligibleAmount: number | null;
  /** REDEEMED: the payment the points paid for, and its SAR value. */
  paymentId: string | null;
  amountSar: number | null;
  createdAt: string;
}
export interface LoyaltySummaryDto {
  /** Sum of the customer's ledger rows (never a stored counter). */
  balance: number;
  /** Newest first, at most 20. */
  entries: LoyaltyEntryDto[];
}
export interface LoyaltySettingsDto {
  pointsPerSar: number;
  /** Largest share (%) of a booking's total that points may pay; null = no limit. */
  maxRedeemPercent: number | null;
  /** Earned points expire after this many months (oldest first); null = never. */
  expiryMonths: number | null;
  updatedAt: string | null;
}
export interface LoyaltySettingsInput { pointsPerSar?: number; maxRedeemPercent?: number | null; expiryMonths?: number | null }

/**
 * Points of one customer that are past the expiry and still unused: everything earned before the cutoff minus all
 * redemptions and earlier expiries (spending uses the oldest points first), never more than the balance.
 */
export async function expirablePoints(db: Prisma.TransactionClient | PrismaService, customerId: string, cutoff: Date): Promise<number> {
  const [old, spent, all] = await Promise.all([
    db.loyaltyTransaction.aggregate({ where: { customerId, type: 'EARNED', createdAt: { lt: cutoff } }, _sum: { points: true } }),
    db.loyaltyTransaction.aggregate({ where: { customerId, type: { in: ['REDEEMED', 'EXPIRED'] } }, _sum: { points: true } }),
    db.loyaltyTransaction.aggregate({ where: { customerId }, _sum: { points: true } }),
  ]);
  return Math.max(0, Math.min((old._sum.points ?? 0) + (spent._sum.points ?? 0), all._sum.points ?? 0));
}
export function expiryCutoff(now: Date, months: number): Date {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
}

/** F5: loyalty reads (customer and admin) and the earning-rate setting. Earning itself is in loyalty-earning.ts. */
@Injectable()
export class LoyaltyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async summary(customerId: string): Promise<LoyaltySummaryDto> {
    const [sum, rows] = await Promise.all([
      this.prisma.loyaltyTransaction.aggregate({ where: { customerId }, _sum: { points: true } }),
      this.prisma.loyaltyTransaction.findMany({
        where: { customerId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: LOYALTY_RECENT_ENTRIES,
      }),
    ]);
    const numbers = await bookingNumbers(this.prisma, rows.map((r) => r.bookingId));
    return {
      balance: sum._sum.points ?? 0,
      entries: rows.map((r) => ({
        id: r.id,
        type: r.type,
        points: r.points,
        bookingId: r.bookingId ?? null,
        orderNumber: (r.bookingId ? numbers.get(r.bookingId) : null) ?? null,
        eligibleAmount: r.eligibleAmount == null ? null : moneyToApi(r.eligibleAmount),
        paymentId: r.paymentId ?? null,
        amountSar: r.amountSar == null ? null : moneyToApi(r.amountSar),
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  /** ADMIN: a customer's (CLIENT account's) loyalty; 404 for unknown ids and for admin/staff accounts. */
  async customerSummary(customerId: string): Promise<LoyaltySummaryDto> {
    const user = await this.prisma.user.findUnique({ where: { id: customerId }, select: { role: true } });
    if (!user || user.role !== 'CLIENT') throw new AppException(ErrorCode.CUSTOMER_NOT_FOUND, HttpStatus.NOT_FOUND);
    return this.summary(customerId);
  }

  async getSettings(): Promise<LoyaltySettingsDto> {
    const row = await this.prisma.loyaltySettings.findUnique({ where: { id: LOYALTY_SETTINGS_ID } });
    return row
      ? { pointsPerSar: Number(row.pointsPerSar), maxRedeemPercent: row.maxRedeemPercent ?? null, expiryMonths: row.expiryMonths ?? null, updatedAt: row.updatedAt.toISOString() }
      : { pointsPerSar: DEFAULT_POINTS_PER_SAR, maxRedeemPercent: null, expiryMonths: null, updatedAt: null };
  }

  /** Jobs run: writes one EXPIRED row per customer whose old points passed the expiry. Idempotent. */
  async expirePoints(now = new Date()): Promise<number> {
    const s = await this.prisma.loyaltySettings.findUnique({ where: { id: LOYALTY_SETTINGS_ID } });
    if (!s?.expiryMonths) return 0;
    const cutoff = expiryCutoff(now, s.expiryMonths);
    const candidates = await this.prisma.loyaltyTransaction.groupBy({ by: ['customerId'], where: { type: 'EARNED', createdAt: { lt: cutoff } } });
    let n = 0;
    for (const { customerId } of candidates) {
      const done = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${customerId} FOR UPDATE`;
        const pts = await expirablePoints(tx, customerId, cutoff);
        if (pts <= 0) return false;
        await tx.loyaltyTransaction.create({ data: { customerId, type: 'EXPIRED', points: -pts, createdAt: now } });
        return true;
      });
      if (done) n++;
    }
    return n;
  }

  /** Changes the rate for FUTURE earnings only (each earning row keeps the rate it used). Audited. */
  async updateSettings(actor: AuthUser, input: LoyaltySettingsInput): Promise<LoyaltySettingsDto> {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.loyaltySettings.findUnique({ where: { id: LOYALTY_SETTINGS_ID } });
      const data = {
        ...(input.pointsPerSar !== undefined ? { pointsPerSar: new Prisma.Decimal(input.pointsPerSar) } : {}),
        ...(input.maxRedeemPercent !== undefined ? { maxRedeemPercent: input.maxRedeemPercent } : {}),
        ...(input.expiryMonths !== undefined ? { expiryMonths: input.expiryMonths } : {}),
        updatedByUserId: actor.id,
      };
      const row = await tx.loyaltySettings.upsert({
        where: { id: LOYALTY_SETTINGS_ID },
        create: { id: LOYALTY_SETTINGS_ID, pointsPerSar: new Prisma.Decimal(input.pointsPerSar ?? DEFAULT_POINTS_PER_SAR), ...data },
        update: data,
      });
      const out = { pointsPerSar: Number(row.pointsPerSar), maxRedeemPercent: row.maxRedeemPercent ?? null, expiryMonths: row.expiryMonths ?? null, updatedAt: row.updatedAt.toISOString() };
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'LOYALTY_SETTINGS_UPDATED',
        entityType: 'LOYALTY_SETTINGS',
        entityId: LOYALTY_SETTINGS_ID,
        before: { pointsPerSar: before ? Number(before.pointsPerSar) : DEFAULT_POINTS_PER_SAR, maxRedeemPercent: before?.maxRedeemPercent ?? null, expiryMonths: before?.expiryMonths ?? null },
        after: { pointsPerSar: out.pointsPerSar, maxRedeemPercent: out.maxRedeemPercent, expiryMonths: out.expiryMonths },
      });
      return out;
    });
  }
}

import { HttpStatus } from '@nestjs/common';
import { toInstant } from '../availability/availability-engine.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyToApi } from '../common/money.js';
import type { AutomaticDiscount, Coupon, Prisma } from '../generated/prisma/client.js';
import type { AutomaticDiscountDefinition, CouponDefinition, CouponUsage, IneligibleReason, PricingBreakdown } from '../pricing/pricing-engine.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { fromDbDate } from '../staff/staff-rules.js';

type Db = Prisma.TransactionClient | PrismaService;

/** A coupon as the pricing engine needs it, with the usage counts read for this customer. */
export interface LoadedCoupon {
  row: Coupon;
  definition: CouponDefinition;
  usage: CouponUsage;
}

/** Why a requested coupon was not applied. NOT_FOUND = no coupon with that code. */
export type CouponRejection = 'NOT_FOUND' | IneligibleReason;

/** 400 COUPON_NOT_APPLICABLE { reason, minEligibleAmount? }: the booking/quote is refused, never silently undiscounted. */
export function couponNotApplicable(reason: CouponRejection, extra: Record<string, unknown> = {}): AppException {
  return new AppException(ErrorCode.COUPON_NOT_APPLICABLE, HttpStatus.BAD_REQUEST, { reason, ...extra });
}

type DiscountRow = Pick<Coupon, 'kind' | 'value' | 'active' | 'startDate' | 'endDate' | 'minEligibleAmount' | 'maxDiscountAmount'>;

/**
 * Shared engine conditions for coupons and automatic discounts. Inclusive Riyadh date window -> engine instants:
 * startDate 00:00 Riyadh to the last millisecond of endDate in Riyadh.
 */
function discountConditions(d: DiscountRow) {
  return {
    rule: { kind: d.kind, value: moneyToApi(d.value) },
    active: d.active,
    startsAt: d.startDate ? new Date(toInstant(fromDbDate(d.startDate), 0)) : null,
    endsAt: d.endDate ? new Date(Date.parse(toInstant(fromDbDate(d.endDate), 24 * 60)) - 1) : null,
    minEligibleAmount: d.minEligibleAmount === null ? null : moneyToApi(d.minEligibleAmount),
    maxDiscountAmount: d.maxDiscountAmount === null ? null : moneyToApi(d.maxDiscountAmount),
  };
}

export function couponDefinition(c: Coupon): CouponDefinition {
  return {
    code: c.code,
    ...discountConditions(c),
    totalUsageLimit: c.totalUsageLimit,
    perCustomerUsageLimit: c.perCustomerUsageLimit,
  };
}

/**
 * Reads the coupon by its (normalized) code and the redemptions that still count (not released). With `lock`, the
 * coupon row is locked first (SELECT ... FOR UPDATE) so concurrent bookings with the same coupon count and insert
 * one after the other. Returns null when no coupon has this code.
 */
export async function loadCoupon(db: Db, code: string, customerId: string, lock: boolean): Promise<LoadedCoupon | null> {
  if (lock) await db.$queryRaw`SELECT id FROM coupons WHERE code = ${code} FOR UPDATE`;
  const row = await db.coupon.findUnique({ where: { code } });
  if (!row) return null;
  const [totalRedemptions, customerRedemptions] = await Promise.all([
    db.couponRedemption.count({ where: { couponId: row.id, releasedAt: null } }),
    db.couponRedemption.count({ where: { couponId: row.id, customerId, releasedAt: null } }),
  ]);
  return { row, definition: couponDefinition(row), usage: { totalRedemptions, customerRedemptions } };
}

/** F4: engine candidate for an automatic discount; its id is the booking's discountReference when it wins. */
export function automaticDiscountDefinition(a: AutomaticDiscount): AutomaticDiscountDefinition {
  return { id: a.id, ...discountConditions(a) };
}

/**
 * F4: the active automatic discounts, oldest first (the engine gives ties among automatic discounts to the first one
 * listed). Dates and minimums are evaluated by the engine. No usage limits, so nothing is locked or counted.
 */
export async function loadAutomaticDiscounts(db: Db, visit?: OfferVisit): Promise<AutomaticDiscountDefinition[]> {
  const rows = await db.automaticDiscount.findMany({ where: { active: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  return rows.filter((r) => !visit || offerMatchesVisit(r, visit)).map(automaticDiscountDefinition);
}

/** What a period offer looks at: the services in the order and when the visit starts (Riyadh). */
export interface OfferVisit { serviceIds: string[]; date: string; startTime: string }

/** Period offer targeting: services (any of them in the order), weekday, and start-time window. Empty = no limit. */
export function offerMatchesVisit(row: { serviceIds?: string[]; weekdays?: number[]; fromTime?: string | null; toTime?: string | null }, v: OfferVisit): boolean {
  const r = { serviceIds: row.serviceIds ?? [], weekdays: row.weekdays ?? [], fromTime: row.fromTime ?? null, toTime: row.toTime ?? null };
  if (r.serviceIds.length && !v.serviceIds.some((id) => r.serviceIds.includes(id))) return false;
  if (r.weekdays.length && !r.weekdays.includes(new Date(`${v.date}T12:00:00Z`).getUTCDay())) return false;
  if (r.fromTime && r.toTime && !(v.startTime >= r.fromTime && v.startTime < r.toTime)) return false;
  return true;
}

/** When a coupon was requested, it must be the discount the engine selected; otherwise refuse with its reason. */
export function assertCouponApplied(p: PricingBreakdown, coupon: LoadedCoupon | null): void {
  if (!coupon) return;
  if (p.discount?.source === 'COUPON' && p.discount.reference === coupon.row.code) return;
  const candidate = p.candidates.find((c) => c.source === 'COUPON');
  const reason: CouponRejection = candidate?.reason ?? 'NOT_SELECTED';
  // NOT_SELECTED: the coupon is valid but an automatic discount gives more (one discount per booking, F4).
  const extra = reason === 'BELOW_MINIMUM'
    ? { minEligibleAmount: coupon.definition.minEligibleAmount }
    : reason === 'NOT_SELECTED' ? { appliedDiscountAmount: p.discountAmount } : {};
  throw couponNotApplicable(reason, extra);
}

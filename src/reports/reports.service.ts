import { HttpStatus, Injectable } from '@nestjs/common';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyToApi } from '../common/money.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { scopedBranchFilter, type BranchScope } from '../rbac/access.js';
import { fromDbDate, toDbDate } from '../staff/staff-rules.js';
import { toInstant } from '../availability/availability-engine.js';

export const REPORT_MAX_DAYS = 366;

const sar = (d: Prisma.Decimal | null | undefined) => (d ? moneyToApi(d) : 0);
const add = (a: Prisma.Decimal, b: Prisma.Decimal) => a.add(b);
const ZERO = () => new Prisma.Decimal(0);
/** Collected and kept: what was paid minus what went back to the customer on cancellation (same as the dashboard home). */
const kept = (r: { paidAmount: Prisma.Decimal; refundedAmount: Prisma.Decimal | null }) => r.paidAmount.minus(r.refundedAmount ?? ZERO());

export interface ReportSummaryDto {
  from: string;
  to: string;
  branchId: string | null;
  bookings: {
    total: number;
    byStatus: Record<string, number>;
    bySource: Record<string, number>;
    packages: number;
    cancellationRate: number;
    noShowRate: number;
  };
  /** SAR, VAT-inclusive. Billed = bookings that were not cancelled. */
  revenue: { billed: number; paid: number; outstanding: number; discounts: number; deliveryFees: number; vat: number };
  /** Confirmed payments reviewed in the range, by method (SAR). */
  paymentsByMethod: Record<string, number>;
  byDay: { date: string; bookings: number; billed: number }[];
  topServices: { name: string; bookings: number; billed: number }[];
  staff: { staffId: string; nameAr: string; bookings: number; completed: number; billed: number; averageRating: number | null }[];
  branches: { branchId: string; nameAr: string; bookings: number; billed: number }[];
  customers: { new: number; withBookings: number; returning: number };
  /** Detailed reports */
  staffDetail: { staffId: string; nameAr: string; bookings: number; completed: number; cancelled: number; noShow: number; billed: number; paid: number; reviews: number; averageRating: number | null }[];
  servicesDetail: { name: string; bookings: number; completed: number; cancelled: number; billed: number; share: number }[];
  topCustomers: { customerId: string; name: string; phone: string | null; bookings: number; billed: number; paid: number; lastDate: string }[];
  /** Local hour of the session start (Riyadh) → non-cancelled bookings. */
  byHour: { hour: number; bookings: number }[];
  /** 0 = Sunday … 6 = Saturday → non-cancelled bookings. */
  byWeekday: { weekday: number; bookings: number; billed: number }[];
  /** Non-cancelled bookings by the booking address's city and neighborhood (bookings without an address are left out). */
  byArea: { city: string; neighborhood: string | null; bookings: number; billed: number }[];
  tax: { billed: number; vat: number; net: number; byMonth: { month: string; billed: number; vat: number }[] };
  loyalty: { pointsEarned: number; pointsRedeemed: number; customersEarning: number; walletCredits: number; walletDebits: number; giftCardsIssued: number; giftCardsValue: number };
}

/** Dashboard reports: one summary over a local-date range (booking dates), optionally one branch. Read-only. */
@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async summary(q: { from: string; to: string; branchId?: string }, scope?: BranchScope): Promise<ReportSummaryDto> {
    const days = (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000;
    if (!(days >= 0) || days > REPORT_MAX_DAYS) {
      throw new AppException(ErrorCode.INVALID_DATE_RANGE, HttpStatus.BAD_REQUEST, { maxDays: REPORT_MAX_DAYS });
    }
    const branchId = scopedBranchFilter(scope, q.branchId);
    const where: Prisma.BookingWhereInput = { date: { gte: toDbDate(q.from), lte: toDbDate(q.to) }, branchId };
    const rows = await this.prisma.booking.findMany({
      where,
      select: {
        id: true, customerId: true, staffId: true, branchId: true, packageId: true, status: true, source: true, date: true,
        serviceNameAr: true, addressSnapshot: true, totalPayable: true, paidAmount: true, refundedAmount: true, discountAmount: true, deliveryFee: true, vatAmount: true, startTime: true,
        customer: { select: { name: true, phone: true } },
      },
    });
    const live = rows.filter((r) => r.status !== 'CANCELLED');
    const count = <K extends string>(list: { [k: string]: unknown }[], key: string) =>
      list.reduce<Record<K, number>>((m, r) => ({ ...m, [r[key] as K]: ((m[r[key] as K] as number | undefined) ?? 0) + 1 }), {} as Record<K, number>);
    const sum = (list: typeof rows, f: (r: (typeof rows)[number]) => Prisma.Decimal) => list.reduce((s, r) => add(s, f(r)), ZERO());

    const byStatus = count(rows, 'status');
    const total = rows.length;
    const billed = sum(live, (r) => r.totalPayable);
    const paid = sum(rows, (r) => kept(r));
    const outstanding = live
      .filter((r) => r.status !== 'NO_SHOW')
      .reduce((s, r) => add(s, Prisma.Decimal.max(r.totalPayable.sub(r.paidAmount), 0)), ZERO());

    const byDayMap = new Map<string, { bookings: number; billed: Prisma.Decimal }>();
    for (const r of live) {
      const d = fromDbDate(r.date);
      const e = byDayMap.get(d) ?? { bookings: 0, billed: ZERO() };
      byDayMap.set(d, { bookings: e.bookings + 1, billed: e.billed.add(r.totalPayable) });
    }
    const group = <T extends string>(key: (r: (typeof live)[number]) => T) => {
      const m = new Map<T, { bookings: number; billed: Prisma.Decimal; completed: number }>();
      for (const r of live) {
        const k = key(r);
        const e = m.get(k) ?? { bookings: 0, billed: ZERO(), completed: 0 };
        m.set(k, { bookings: e.bookings + 1, billed: e.billed.add(r.totalPayable), completed: e.completed + (r.status === 'COMPLETED' ? 1 : 0) });
      }
      return m;
    };
    const services = group((r) => r.serviceNameAr);
    const staffMap = group((r) => r.staffId);
    const branchMap = group((r) => r.branchId);

    const [staffRows, branchRows, ratings, payments, newCustomers, earlier] = await Promise.all([
      this.prisma.staff.findMany({ where: { id: { in: [...staffMap.keys()] } }, select: { id: true, nameAr: true } }),
      this.prisma.branch.findMany({ where: { id: { in: [...branchMap.keys()] } }, select: { id: true, nameAr: true } }),
      this.prisma.review.groupBy({ by: ['staffId'], where: { staffId: { in: [...staffMap.keys()] } }, _avg: { rating: true } }),
      this.prisma.payment.groupBy({
        by: ['method'],
        where: {
          status: 'CONFIRMED',
          reviewedAt: { gte: new Date(toInstant(q.from, 0)), lt: new Date(toInstant(q.to, 24 * 60)) },
          ...(branchId ? { booking: { branchId } } : {}),
        },
        _sum: { amount: true },
      }),
      this.prisma.user.count({ where: { role: 'CLIENT', createdAt: { gte: new Date(toInstant(q.from, 0)), lt: new Date(toInstant(q.to, 24 * 60)) } } }),
      this.prisma.booking.groupBy({
        by: ['customerId'],
        where: { customerId: { in: [...new Set(rows.map((r) => r.customerId))] }, date: { lt: toDbDate(q.from) }, status: { not: 'CANCELLED' } },
      }),
    ]);
    const staffNames = new Map(staffRows.map((s) => [s.id, s.nameAr]));
    const branchNames = new Map(branchRows.map((b) => [b.id, b.nameAr]));
    const rating = new Map(ratings.map((r) => [r.staffId, r._avg.rating]));
    const round1 = (n: number | null | undefined) => (n == null ? null : Math.round(n * 10) / 10);
    const pct = (n: number) => (total === 0 ? 0 : Math.round((n / total) * 1000) / 10);
    const customerIds = new Set(live.map((r) => r.customerId));
    const returning = new Set(earlier.map((e) => e.customerId).filter((id) => customerIds.has(id))).size;

    // ---- Detailed reports ----
    const rangeStart = new Date(toInstant(q.from, 0));
    const rangeEnd = new Date(toInstant(q.to, 24 * 60));
    const allStaffIds = [...new Set(rows.map((r) => r.staffId))];
    const [allStaffRows, reviewCounts, loyaltyRows, walletRows, giftRows] = await Promise.all([
      this.prisma.staff.findMany({ where: { id: { in: allStaffIds } }, select: { id: true, nameAr: true } }),
      this.prisma.review.groupBy({ by: ['staffId'], where: { staffId: { in: allStaffIds }, status: 'PUBLISHED' }, _count: true }),
      this.prisma.loyaltyTransaction.findMany({ where: { createdAt: { gte: rangeStart, lt: rangeEnd } }, select: { type: true, points: true, customerId: true } }),
      this.prisma.walletTransaction.findMany({ where: { createdAt: { gte: rangeStart, lt: rangeEnd } }, select: { amount: true } }),
      this.prisma.giftCard.findMany({ where: { createdAt: { gte: rangeStart, lt: rangeEnd } }, select: { amount: true } }),
    ]);
    const allStaffNames = new Map(allStaffRows.map((x) => [x.id, x.nameAr]));
    const reviewCount = new Map(reviewCounts.map((x) => [x.staffId, x._count]));
    const staffDetailMap = new Map<string, { bookings: number; completed: number; cancelled: number; noShow: number; billed: Prisma.Decimal; paid: Prisma.Decimal }>();
    const serviceDetailMap = new Map<string, { bookings: number; completed: number; cancelled: number; billed: Prisma.Decimal }>();
    const customerMap = new Map<string, { name: string; phone: string | null; bookings: number; billed: Prisma.Decimal; paid: Prisma.Decimal; lastDate: string }>();
    const hourMap = new Map<number, number>();
    const weekdayMap = new Map<number, { bookings: number; billed: Prisma.Decimal }>();
    const monthMap = new Map<string, { billed: Prisma.Decimal; vat: Prisma.Decimal }>();
    for (const r of rows) {
      const cancelled = r.status === 'CANCELLED';
      const sd = staffDetailMap.get(r.staffId) ?? { bookings: 0, completed: 0, cancelled: 0, noShow: 0, billed: ZERO(), paid: ZERO() };
      sd.bookings += 1; sd.paid = sd.paid.add(kept(r));
      if (cancelled) sd.cancelled += 1; else sd.billed = sd.billed.add(r.totalPayable);
      if (r.status === 'COMPLETED') sd.completed += 1;
      if (r.status === 'NO_SHOW') sd.noShow += 1;
      staffDetailMap.set(r.staffId, sd);
      const sv = serviceDetailMap.get(r.serviceNameAr) ?? { bookings: 0, completed: 0, cancelled: 0, billed: ZERO() };
      sv.bookings += 1;
      if (cancelled) sv.cancelled += 1; else sv.billed = sv.billed.add(r.totalPayable);
      if (r.status === 'COMPLETED') sv.completed += 1;
      serviceDetailMap.set(r.serviceNameAr, sv);
      if (cancelled) continue;
      const d = fromDbDate(r.date);
      const c = customerMap.get(r.customerId) ?? { name: r.customer?.name ?? '', phone: r.customer?.phone ?? null, bookings: 0, billed: ZERO(), paid: ZERO(), lastDate: d };
      c.bookings += 1; c.billed = c.billed.add(r.totalPayable); c.paid = c.paid.add(kept(r)); if (d > c.lastDate) c.lastDate = d;
      customerMap.set(r.customerId, c);
      const h = Number(r.startTime.slice(0, 2));
      hourMap.set(h, (hourMap.get(h) ?? 0) + 1);
      const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
      const w = weekdayMap.get(wd) ?? { bookings: 0, billed: ZERO() };
      weekdayMap.set(wd, { bookings: w.bookings + 1, billed: w.billed.add(r.totalPayable) });
      const mk = d.slice(0, 7);
      const mm = monthMap.get(mk) ?? { billed: ZERO(), vat: ZERO() };
      monthMap.set(mk, { billed: mm.billed.add(r.totalPayable), vat: mm.vat.add(r.vatAmount) });
    }
    const vatTotal = sum(live, (r) => r.vatAmount);
    const walletCredits = walletRows.reduce((s2, w) => (w.amount.gt(0) ? s2.add(w.amount) : s2), ZERO());
    const walletDebits = walletRows.reduce((s2, w) => (w.amount.lt(0) ? s2.add(w.amount.neg()) : s2), ZERO());

    return {
      staffDetail: [...staffDetailMap].map(([staffId, v]) => ({
        staffId, nameAr: allStaffNames.get(staffId) ?? '', bookings: v.bookings, completed: v.completed, cancelled: v.cancelled, noShow: v.noShow,
        billed: sar(v.billed), paid: sar(v.paid), reviews: reviewCount.get(staffId) ?? 0, averageRating: round1(rating.get(staffId)),
      })).sort((a, b) => b.billed - a.billed),
      servicesDetail: [...serviceDetailMap].map(([name, v]) => ({
        name, bookings: v.bookings, completed: v.completed, cancelled: v.cancelled, billed: sar(v.billed),
        share: billed.isZero() ? 0 : Math.round(v.billed.div(billed).toNumber() * 1000) / 10,
      })).sort((a, b) => b.billed - a.billed),
      topCustomers: [...customerMap].map(([customerId, v]) => ({
        customerId, name: v.name, phone: v.phone, bookings: v.bookings, billed: sar(v.billed), paid: sar(v.paid), lastDate: v.lastDate,
      })).sort((a, b) => b.billed - a.billed).slice(0, 20),
      byHour: [...hourMap].sort(([a], [b]) => a - b).map(([hour, bookings]) => ({ hour, bookings })),
      byArea: (() => {
        const m = new Map<string, { city: string; neighborhood: string | null; bookings: number; billed: Prisma.Decimal }>();
        for (const b of live) {
          const a = b.addressSnapshot as { cityNameAr?: string; neighborhoodNameAr?: string | null } | null;
          if (!a?.cityNameAr) continue;
          const key = `${a.cityNameAr}|${a.neighborhoodNameAr ?? ''}`;
          const v = m.get(key) ?? { city: a.cityNameAr, neighborhood: a.neighborhoodNameAr ?? null, bookings: 0, billed: ZERO() };
          v.bookings++;
          v.billed = add(v.billed, b.totalPayable);
          m.set(key, v);
        }
        return [...m.values()].map((v) => ({ ...v, billed: sar(v.billed) })).sort((a, b) => b.bookings - a.bookings);
      })(),
      byWeekday: Array.from({ length: 7 }, (_, wd) => ({ weekday: wd, bookings: weekdayMap.get(wd)?.bookings ?? 0, billed: sar(weekdayMap.get(wd)?.billed) })),
      tax: {
        billed: sar(billed), vat: sar(vatTotal), net: sar(billed.sub(vatTotal)),
        byMonth: [...monthMap].sort(([a], [b]) => a.localeCompare(b)).map(([month, v]) => ({ month, billed: sar(v.billed), vat: sar(v.vat) })),
      },
      loyalty: {
        pointsEarned: loyaltyRows.filter((l) => l.type === 'EARNED').reduce((n, l) => n + l.points, 0),
        pointsRedeemed: -loyaltyRows.filter((l) => l.type === 'REDEEMED').reduce((n, l) => n + l.points, 0),
        customersEarning: new Set(loyaltyRows.filter((l) => l.type === 'EARNED').map((l) => l.customerId)).size,
        walletCredits: sar(walletCredits), walletDebits: sar(walletDebits),
        giftCardsIssued: giftRows.length, giftCardsValue: sar(giftRows.reduce((s2, g) => s2.add(g.amount), ZERO())),
      },
      from: q.from,
      to: q.to,
      branchId: q.branchId ?? null,
      bookings: {
        total,
        byStatus,
        bySource: count(rows, 'source'),
        packages: rows.filter((r) => r.packageId).length,
        cancellationRate: pct(byStatus.CANCELLED ?? 0),
        noShowRate: pct(byStatus.NO_SHOW ?? 0),
      },
      revenue: {
        billed: sar(billed),
        paid: sar(paid),
        outstanding: sar(outstanding),
        discounts: sar(sum(live, (r) => r.discountAmount)),
        deliveryFees: sar(sum(live, (r) => r.deliveryFee)),
        vat: sar(sum(live, (r) => r.vatAmount)),
      },
      paymentsByMethod: Object.fromEntries(payments.map((p) => [p.method, sar(p._sum.amount)])),
      byDay: [...byDayMap].sort(([a], [b]) => a.localeCompare(b)).map(([date, v]) => ({ date, bookings: v.bookings, billed: sar(v.billed) })),
      topServices: [...services]
        .map(([name, v]) => ({ name, bookings: v.bookings, billed: sar(v.billed) }))
        .sort((a, b) => b.billed - a.billed)
        .slice(0, 10),
      staff: [...staffMap]
        .map(([staffId, v]) => ({
          staffId, nameAr: staffNames.get(staffId) ?? '', bookings: v.bookings, completed: v.completed, billed: sar(v.billed),
          averageRating: round1(rating.get(staffId)),
        }))
        .sort((a, b) => b.billed - a.billed),
      branches: [...branchMap]
        .map(([id, v]) => ({ branchId: id, nameAr: branchNames.get(id) ?? '', bookings: v.bookings, billed: sar(v.billed) }))
        .sort((a, b) => b.billed - a.billed),
      customers: { new: newCustomers, withBookings: customerIds.size, returning },
    };
  }
}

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
        serviceNameAr: true, totalPayable: true, paidAmount: true, discountAmount: true, deliveryFee: true, vatAmount: true,
      },
    });
    const live = rows.filter((r) => r.status !== 'CANCELLED');
    const count = <K extends string>(list: { [k: string]: unknown }[], key: string) =>
      list.reduce<Record<K, number>>((m, r) => ({ ...m, [r[key] as K]: ((m[r[key] as K] as number | undefined) ?? 0) + 1 }), {} as Record<K, number>);
    const sum = (list: typeof rows, f: (r: (typeof rows)[number]) => Prisma.Decimal) => list.reduce((s, r) => add(s, f(r)), ZERO());

    const byStatus = count(rows, 'status');
    const total = rows.length;
    const billed = sum(live, (r) => r.totalPayable);
    const paid = sum(rows, (r) => r.paidAmount);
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

    return {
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

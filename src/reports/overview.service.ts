import { Injectable } from '@nestjs/common';
import { moneyToApi } from '../common/money.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { branchScope, hasPermission, scopedBranchFilter, type AdminAccess } from '../rbac/access.js';
import { fromDbDate, riyadhToday, toDbDate } from '../staff/staff-rules.js';
import { toInstant } from '../availability/availability-engine.js';

const sar = (d: Prisma.Decimal) => moneyToApi(d);
const ZERO = () => new Prisma.Decimal(0);
const ACTIVE_TODAY = ['PENDING', 'CONFIRMED', 'ON_THE_WAY', 'IN_PROGRESS'] as const;

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export const OVERVIEW_PERIODS = ['day', 'week', 'month'] as const;
export type OverviewPeriodKind = (typeof OVERVIEW_PERIODS)[number];

/** Money fields are null when the caller lacks reports:read; counts in `actions` are null without that area's permission. */
export interface OverviewPeriodDto {
  from: string;
  to: string;
  bookings: number;
  completed: number;
  cancelled: number;
  noShow: number;
  billed: number | null;
  paid: number | null;
  newCustomers: number;
  averageTicket: number | null;
}

export interface OverviewDto {
  today: string;
  branchId: string | null;
  todayBookings: {
    total: number;
    byStatus: Record<string, number>;
    billed: number | null;
    upcoming: {
      id: string; startTime: string; endTime: string; status: string; serviceNameAr: string;
      customerName: string | null; staffName: string; branchName: string;
    }[];
  };
  staffToday: { staffId: string; nameAr: string; bookings: number; done: number; maxDailyBookings: number | null }[];
  /** Every non-cancelled booking today, for the per-specialist timeline. */
  timeline: { id: string; staffId: string; staffName: string; startTime: string; endTime: string; status: string; serviceNameAr: string; customerName: string | null }[];
  /** The most recently created bookings (any date). */
  latestBookings: { id: string; createdAt: string; date: string; startTime: string; status: string; source: string; serviceNameAr: string; customerName: string | null; total: number | null }[];
  /** Today and the 6 days after it: non-cancelled bookings per day. */
  nextDays: { date: string; bookings: number }[];
  /** The 14 days ending today: non-cancelled bookings and billed value per day. */
  trend: { date: string; bookings: number; billed: number | null }[];
  /** The chosen range: today vs yesterday, last 7 days vs the 7 before, or month to date vs the same days last month. */
  period: OverviewPeriodKind;
  /** The selected range (day / week / month): bookings by status, specialist load, and bookings per specialist per day. */
  rangeBookings: { total: number; byStatus: Record<string, number>; billed: number | null };
  staffRange: { staffId: string; nameAr: string; bookings: number; done: number; maxDailyBookings: number | null }[];
  staffDays: { staffId: string; nameAr: string; days: { date: string; bookings: number }[] }[];
  /** Same as `range` (kept for older clients). */
  month: { current: OverviewPeriodDto; previous: OverviewPeriodDto };
  range: { current: OverviewPeriodDto; previous: OverviewPeriodDto };
  monthSources: Record<string, number>;
  topServicesMonth: { name: string; bookings: number }[];
  actions: {
    pendingBookings: number;
    pendingPayments: { count: number; amount: number | null } | null;
    pendingReviews: number | null;
    newMessages: number | null;
    newComplaints: number | null;
    giftOrders: number | null;
  };
  rating: { average: number | null; count: number } | null;
}

/** Dashboard home: one read-only call. Branch-scoped by bookings:read. */
@Injectable()
export class OverviewService {
  constructor(private readonly prisma: PrismaService) {}

  async overview(access: AdminAccess | undefined, requestedBranch?: string, periodKind: OverviewPeriodKind = 'month', now = new Date()): Promise<OverviewDto> {
    const can = (p: Parameters<typeof hasPermission>[1]) => hasPermission(access, p);
    const money = can('reports:read');
    const branchId = scopedBranchFilter(branchScope(access, 'bookings:read'), requestedBranch);
    const today = riyadhToday(now);
    const monthStart = `${today.slice(0, 8)}01`;
    const dayOfMonth = Number(today.slice(8, 10));
    const prevMonthStart = (() => {
      const d = new Date(`${monthStart}T00:00:00Z`);
      d.setUTCMonth(d.getUTCMonth() - 1);
      return d.toISOString().slice(0, 10);
    })();
    // Same number of days into the previous month, capped at its last day.
    const prevMonthEnd = (() => {
      const lastOfPrev = addDays(monthStart, -1);
      const candidate = addDays(prevMonthStart, dayOfMonth - 1);
      return candidate > lastOfPrev ? lastOfPrev : candidate;
    })();
    // The KPI range and its comparison range.
    const [curFrom, prevFrom, prevTo] =
      periodKind === 'day' ? [today, addDays(today, -1), addDays(today, -1)]
        : periodKind === 'week' ? [addDays(today, -6), addDays(today, -13), addDays(today, -7)]
          : [monthStart, prevMonthStart, prevMonthEnd];
    const trendFrom = addDays(today, -13);
    const nextTo = addDays(today, 6);
    const rangeFrom = [prevFrom, trendFrom].sort()[0]!;
    const rangeTo = nextTo;

    const rows = await this.prisma.booking.findMany({
      where: { branchId, date: { gte: toDbDate(rangeFrom), lte: toDbDate(rangeTo) } },
      select: {
        id: true, customerId: true, staffId: true, status: true, source: true, date: true, startTime: true, endTime: true,
        serviceNameAr: true, totalPayable: true, paidAmount: true, refundedAmount: true,
        customer: { select: { name: true } }, staff: { select: { nameAr: true, maxDailyBookings: true } }, branch: { select: { nameAr: true } },
      },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
    });
    const withDate = rows.map((r) => ({ ...r, day: fromDbDate(r.date) }));
    const live = withDate.filter((r) => r.status !== 'CANCELLED');

    // Today
    const todays = withDate.filter((r) => r.day === today);
    const byStatus: Record<string, number> = {};
    for (const r of todays) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    const todayLive = todays.filter((r) => r.status !== 'CANCELLED');
    const nowHm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Riyadh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
    const upcoming = todays
      .filter((r) => (ACTIVE_TODAY as readonly string[]).includes(r.status) && r.endTime > nowHm)
      .slice(0, 10)
      .map((r) => ({
        id: r.id, startTime: r.startTime, endTime: r.endTime, status: r.status, serviceNameAr: r.serviceNameAr,
        customerName: r.customer?.name ?? null, staffName: r.staff.nameAr, branchName: r.branch.nameAr,
      }));
    const staffMap = new Map<string, OverviewDto['staffToday'][number]>();
    for (const r of todayLive) {
      const s = staffMap.get(r.staffId) ?? { staffId: r.staffId, nameAr: r.staff.nameAr, bookings: 0, done: 0, maxDailyBookings: r.staff.maxDailyBookings };
      s.bookings += 1;
      if (r.status === 'COMPLETED' || r.status === 'NO_SHOW') s.done += 1;
      staffMap.set(r.staffId, s);
    }

    const timeline = todayLive.map((r) => ({
      id: r.id, staffId: r.staffId, staffName: r.staff.nameAr, startTime: r.startTime, endTime: r.endTime, status: r.status,
      serviceNameAr: r.serviceNameAr, customerName: r.customer?.name ?? null,
    }));
    const latestRows = await this.prisma.booking.findMany({
      where: { branchId }, orderBy: { createdAt: 'desc' }, take: 8,
      select: { id: true, createdAt: true, date: true, startTime: true, status: true, source: true, serviceNameAr: true, totalPayable: true, customer: { select: { name: true } } },
    });
    const latestBookings = latestRows.map((r) => ({
      id: r.id, createdAt: r.createdAt.toISOString(), date: fromDbDate(r.date), startTime: r.startTime, status: r.status, source: r.source,
      serviceNameAr: r.serviceNameAr, customerName: r.customer?.name ?? null, total: money ? sar(r.totalPayable) : null,
    }));

    // Series
    const perDay = (date: string) => live.filter((r) => r.day === date);
    const nextDays = Array.from({ length: 7 }, (_, i) => addDays(today, i)).map((date) => ({ date, bookings: perDay(date).length }));
    const trend = Array.from({ length: 14 }, (_, i) => addDays(trendFrom, i)).map((date) => {
      const list = perDay(date);
      return { date, bookings: list.length, billed: money ? sar(list.reduce((s, r) => s.add(r.totalPayable), ZERO())) : null };
    });

    // Month to date vs previous month, same span
    const newCustomers = (from: string, to: string) =>
      this.prisma.user.count({ where: { role: 'CLIENT', createdAt: { gte: new Date(toInstant(from, 0)), lt: new Date(toInstant(to, 24 * 60)) } } });
    const period = async (from: string, to: string): Promise<OverviewPeriodDto> => {
      const list = withDate.filter((r) => r.day >= from && r.day <= to);
      const billedList = list.filter((r) => r.status !== 'CANCELLED');
      const billed = billedList.reduce((s, r) => s.add(r.totalPayable), ZERO());
      return {
        from, to,
        bookings: billedList.length,
        completed: list.filter((r) => r.status === 'COMPLETED').length,
        cancelled: list.filter((r) => r.status === 'CANCELLED').length,
        noShow: list.filter((r) => r.status === 'NO_SHOW').length,
        billed: money ? sar(billed) : null,
        // Collected and kept: what was paid minus what went back to the wallet on cancellation.
        paid: money ? sar(list.reduce((s, r) => s.add(r.paidAmount).minus(r.refundedAmount ?? ZERO()), ZERO())) : null,
        newCustomers: await newCustomers(from, to),
        averageTicket: money && billedList.length ? sar(billed.div(billedList.length).toDecimalPlaces(2)) : money ? 0 : null,
      };
    };
    // Selected range: status mix, specialist load and a specialist × day grid.
    const inRange = withDate.filter((r) => r.day >= curFrom && r.day <= today);
    const rangeLive = inRange.filter((r) => r.status !== 'CANCELLED');
    const rangeByStatus: Record<string, number> = {};
    for (const r of inRange) rangeByStatus[r.status] = (rangeByStatus[r.status] ?? 0) + 1;
    const staffRangeMap = new Map<string, OverviewDto['staffRange'][number]>();
    const staffDayMap = new Map<string, Map<string, number>>();
    for (const r of rangeLive) {
      const s = staffRangeMap.get(r.staffId) ?? { staffId: r.staffId, nameAr: r.staff.nameAr, bookings: 0, done: 0, maxDailyBookings: r.staff.maxDailyBookings };
      s.bookings += 1;
      if (r.status === 'COMPLETED' || r.status === 'NO_SHOW') s.done += 1;
      staffRangeMap.set(r.staffId, s);
      const days = staffDayMap.get(r.staffId) ?? new Map<string, number>();
      days.set(r.day, (days.get(r.day) ?? 0) + 1);
      staffDayMap.set(r.staffId, days);
    }
    const rangeDays: string[] = [];
    for (let d = curFrom; d <= today; d = addDays(d, 1)) rangeDays.push(d);
    const staffRange = [...staffRangeMap.values()].sort((a, b) => b.bookings - a.bookings);
    const staffDays = staffRange.map((s) => ({
      staffId: s.staffId, nameAr: s.nameAr,
      days: rangeDays.map((date) => ({ date, bookings: staffDayMap.get(s.staffId)?.get(date) ?? 0 })),
    }));

    const [current, previous] = await Promise.all([period(curFrom, today), period(prevFrom, prevTo)]);
    const monthLive = live.filter((r) => r.day >= curFrom && r.day <= today);
    const monthSources: Record<string, number> = {};
    const services = new Map<string, number>();
    for (const r of monthLive) {
      monthSources[r.source] = (monthSources[r.source] ?? 0) + 1;
      services.set(r.serviceNameAr, (services.get(r.serviceNameAr) ?? 0) + 1);
    }
    const topServicesMonth = [...services].map(([name, bookings]) => ({ name, bookings })).sort((a, b) => b.bookings - a.bookings).slice(0, 5);

    // Action items (all dates)
    const bookingWhere = branchId === undefined ? {} : { booking: { branchId } };
    const [pendingBookings, pendingPayments, pendingReviews, newMessages, newComplaints, giftOrders, rating] = await Promise.all([
      this.prisma.booking.count({ where: { branchId, status: 'PENDING' } }),
      can('payments:read')
        ? this.prisma.payment.aggregate({ where: { status: 'PENDING', ...bookingWhere }, _count: true, _sum: { amount: true } })
        : null,
      can('reviews:read') ? this.prisma.review.count({ where: { status: 'PENDING', ...bookingWhere } }) : null,
      can('clients:read') ? this.prisma.contactMessage.count({ where: { status: 'NEW', kind: 'INQUIRY' } }) : null,
      can('clients:read') ? this.prisma.contactMessage.count({ where: { status: 'NEW', kind: 'COMPLAINT' } }) : null,
      can('gift-cards:read') ? this.prisma.giftCardOrder.count({ where: { status: 'REQUESTED' } }) : null,
      can('reviews:read') ? this.prisma.review.aggregate({ where: { status: 'PUBLISHED', ...bookingWhere }, _avg: { rating: true }, _count: true }) : null,
    ]);

    return {
      today,
      branchId: typeof branchId === 'string' ? branchId : null,
      todayBookings: {
        total: todayLive.length,
        byStatus,
        billed: money ? sar(todayLive.reduce((s, r) => s.add(r.totalPayable), ZERO())) : null,
        upcoming,
      },
      staffToday: [...staffMap.values()].sort((a, b) => b.bookings - a.bookings),
      timeline,
      latestBookings,
      nextDays,
      trend,
      period: periodKind,
      rangeBookings: { total: rangeLive.length, byStatus: rangeByStatus, billed: money ? sar(rangeLive.reduce((s, r) => s.add(r.totalPayable), ZERO())) : null },
      staffRange,
      staffDays,
      month: { current, previous },
      range: { current, previous },
      monthSources,
      topServicesMonth,
      actions: {
        pendingBookings,
        pendingPayments: pendingPayments
          ? { count: pendingPayments._count, amount: money ? sar(pendingPayments._sum.amount ?? ZERO()) : null }
          : null,
        pendingReviews,
        newMessages,
        newComplaints,
        giftOrders,
      },
      rating: rating ? { average: rating._avg.rating === null ? null : Math.round(rating._avg.rating * 10) / 10, count: rating._count } : null,
    };
  }
}

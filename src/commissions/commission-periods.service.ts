import { HttpStatus, Injectable } from '@nestjs/common';
import { toInstant } from '../availability/availability-engine.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyFromApi, moneyToApi } from '../common/money.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { fromDbDate, toDbDate } from '../staff/staff-rules.js';
import { commissionAmount, commissionBasis } from './commission-earning.js';

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
export interface PeriodStaffTotals { staffId: string; staffName: string | null; earned: number; adjustments: number; net: number; paid: number; unpaid: number; count: number }
export interface CommissionPeriodDto { id: string; startDate: string; endDate: string; closedAt: string; totals: PeriodStaffTotals[]; total: { earned: number; adjustments: number; net: number } }
export interface CommissionAdjustmentDto { id: string; staffId: string; staffName: string | null; amount: number; reason: string; bookingId: string | null; periodId: string | null; createdAt: string }
export interface UpcomingCommissionDto { staffId: string; staffName: string | null; bookings: number; estimated: number }

/**
 * Commission periods: closing a date range freezes what was earned in it (and the adjustments made up to its end that
 * no earlier period took) with per-specialist totals. Later corrections are adjustments; they land in the next period.
 */
@Injectable()
export class CommissionPeriodsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  private async names(ids: string[]): Promise<Map<string, string>> {
    const rows = await this.prisma.staff.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, nameAr: true } });
    return new Map(rows.map((r) => [r.id, r.nameAr]));
  }

  async list(): Promise<CommissionPeriodDto[]> {
    const rows = await this.prisma.commissionPeriod.findMany({ orderBy: { startDate: 'desc' } });
    return rows.map((r) => {
      const totals = r.totals as unknown as PeriodStaffTotals[];
      const sum = (k: 'earned' | 'adjustments' | 'net') => Math.round(totals.reduce((a, t) => a + t[k], 0) * 100) / 100;
      return { id: r.id, startDate: fromDbDate(r.startDate), endDate: fromDbDate(r.endDate), closedAt: r.closedAt.toISOString(), totals, total: { earned: sum('earned'), adjustments: sum('adjustments'), net: sum('net') } };
    });
  }

  /** Totals of an open range (what closing it would freeze), without closing. */
  async preview(from: string, to: string): Promise<PeriodStaffTotals[]> {
    return this.totals(this.prisma, from, to, false);
  }

  private async totals(db: Prisma.TransactionClient | PrismaService, from: string, to: string, onlyOpen: boolean): Promise<PeriodStaffTotals[]> {
    if (from > to) throw new AppException(ErrorCode.INVALID_DATE_RANGE, HttpStatus.BAD_REQUEST);
    const range = { gte: new Date(toInstant(from, 0)), lt: new Date(toInstant(to, 24 * 60)) };
    const [commissions, adjustments] = await Promise.all([
      db.commission.findMany({ where: { earnedAt: range, ...(onlyOpen ? { periodId: null } : {}) }, select: { staffId: true, amount: true, status: true } }),
      db.commissionAdjustment.findMany({ where: { createdAt: { lt: range.lt }, periodId: null }, select: { staffId: true, amount: true } }),
    ]);
    const map = new Map<string, { earned: Prisma.Decimal; adj: Prisma.Decimal; paid: Prisma.Decimal; count: number }>();
    const of = (id: string) => map.get(id) ?? (map.set(id, { earned: D(0), adj: D(0), paid: D(0), count: 0 }), map.get(id)!);
    for (const c of commissions) {
      const t = of(c.staffId);
      t.earned = t.earned.add(c.amount);
      if (c.status === 'PAID') t.paid = t.paid.add(c.amount);
      t.count++;
    }
    for (const a of adjustments) of(a.staffId).adj = of(a.staffId).adj.add(a.amount);
    const names = await this.names([...map.keys()]);
    return [...map].map(([staffId, t]) => {
      const net = t.earned.add(t.adj);
      return { staffId, staffName: names.get(staffId) ?? null, earned: moneyToApi(t.earned), adjustments: moneyToApi(t.adj), net: moneyToApi(net), paid: moneyToApi(t.paid), unpaid: moneyToApi(net.sub(t.paid)), count: t.count };
    }).sort((a, b) => b.net - a.net);
  }

  /** Closes [from, to]: must not overlap a closed period. */
  async close(actor: AuthUser, from: string, to: string, now = new Date()): Promise<CommissionPeriodDto> {
    // Only a period that is over: its last day must be before today (Riyadh).
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(now);
    if (to >= today) throw new AppException(ErrorCode.COMMISSION_PERIOD_NOT_ENDED, HttpStatus.BAD_REQUEST, { today });
    const id = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('commission_periods'))`;
      const overlap = await tx.commissionPeriod.findFirst({ where: { startDate: { lte: toDbDate(to) }, endDate: { gte: toDbDate(from) } } });
      if (overlap) throw new AppException(ErrorCode.COMMISSION_PERIOD_OVERLAP, HttpStatus.CONFLICT, { periodId: overlap.id });
      const totals = await this.totals(tx, from, to, true);
      const period = await tx.commissionPeriod.create({ data: { startDate: toDbDate(from), endDate: toDbDate(to), totals: totals as never, closedByUserId: actor.id } });
      const lt = new Date(toInstant(to, 24 * 60));
      await tx.commission.updateMany({ where: { periodId: null, earnedAt: { gte: new Date(toInstant(from, 0)), lt } }, data: { periodId: period.id } });
      await tx.commissionAdjustment.updateMany({ where: { periodId: null, createdAt: { lt } }, data: { periodId: period.id } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'COMMISSION_PERIOD_CLOSED', entityType: 'COMMISSION', entityId: period.id, after: { from, to, specialists: totals.length } });
      return period.id;
    });
    return (await this.list()).find((p) => p.id === id)!;
  }

  async listAdjustments(staffId?: string): Promise<CommissionAdjustmentDto[]> {
    const rows = await this.prisma.commissionAdjustment.findMany({ where: { staffId }, orderBy: { createdAt: 'desc' }, take: 200 });
    const names = await this.names(rows.map((r) => r.staffId));
    return rows.map((r) => ({ id: r.id, staffId: r.staffId, staffName: names.get(r.staffId) ?? null, amount: moneyToApi(r.amount), reason: r.reason, bookingId: r.bookingId, periodId: r.periodId, createdAt: r.createdAt.toISOString() }));
  }

  async addAdjustment(actor: AuthUser, dto: { staffId: string; amount: number; reason: string; bookingId?: string }): Promise<CommissionAdjustmentDto> {
    if (dto.amount === 0) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'amount', errors: ['notZero'] }] });
    const staff = await this.prisma.staff.findUnique({ where: { id: dto.staffId }, select: { id: true } });
    if (!staff) throw new AppException(ErrorCode.STAFF_NOT_FOUND, HttpStatus.NOT_FOUND);
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await tx.commissionAdjustment.create({ data: { staffId: dto.staffId, amount: moneyFromApi(dto.amount), reason: dto.reason, bookingId: dto.bookingId ?? null, createdByUserId: actor.id } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'COMMISSION_ADJUSTED', entityType: 'COMMISSION', entityId: r.id, after: { staffId: dto.staffId, amount: dto.amount, reason: dto.reason } });
      return r;
    });
    return (await this.listAdjustments(dto.staffId)).find((a) => a.id === row.id)!;
  }

  /** Not earned yet: confirmed visits still to happen (or in progress), at today's rates. An estimate only. */
  async upcoming(): Promise<UpcomingCommissionDto[]> {
    const bookings = await this.prisma.booking.findMany({
      where: { status: { in: ['PENDING', 'CONFIRMED', 'ON_THE_WAY', 'IN_PROGRESS'] } },
      select: { staffId: true, serviceId: true, packageId: true, totalPayable: true, deliveryFee: true, vatRate: true },
    });
    const [staff, services] = await Promise.all([
      this.prisma.staff.findMany({ where: { id: { in: [...new Set(bookings.map((b) => b.staffId))] } }, select: { id: true, nameAr: true, commissionRate: true } }),
      this.prisma.service.findMany({ where: { id: { in: [...new Set(bookings.map((b) => b.serviceId))] } }, select: { id: true, commissionRate: true } }),
    ]);
    const staffRate = new Map(staff.map((s) => [s.id, s]));
    const serviceRate = new Map(services.map((s) => [s.id, s.commissionRate]));
    const out = new Map<string, { n: number; sum: Prisma.Decimal }>();
    for (const b of bookings) {
      const s = staffRate.get(b.staffId);
      if (!s) continue;
      const rate = D((!b.packageId ? serviceRate.get(b.serviceId) : null) ?? s.commissionRate);
      const t = out.get(b.staffId) ?? { n: 0, sum: D(0) };
      t.n++;
      t.sum = t.sum.add(commissionAmount(commissionBasis(b), rate));
      out.set(b.staffId, t);
    }
    return [...out].map(([staffId, t]) => ({ staffId, staffName: staffRate.get(staffId)?.nameAr ?? null, bookings: t.n, estimated: moneyToApi(t.sum) })).sort((a, b) => b.estimated - a.estimated);
  }
}

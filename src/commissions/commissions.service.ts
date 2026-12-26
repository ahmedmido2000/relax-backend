import { HttpStatus, Injectable } from '@nestjs/common';
import { toInstant } from '../availability/availability-engine.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyToApi } from '../common/money.js';
import { Prisma, type Commission } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { assertInScope, branchScope, type BranchScope } from '../rbac/access.js';
import { fromDbDate } from '../staff/staff-rules.js';
import { bookingNumbers, bookingReference } from '../bookings/booking-number.js';
import type {
  AdminCommissionDto,
  AdminCommissionPageDto,
  AdminCommissionQueryDto,
  CommissionRangeQueryDto,
  CommissionSummaryDto,
  MyCommissionDto,
} from './dto/commission.dto.js';

/** earnedAt window for inclusive Riyadh dates (from 00:00 to the end of `to`). */
export function earnedAtRange(q: CommissionRangeQueryDto): Prisma.DateTimeFilter | undefined {
  if (q.from && q.to && q.from > q.to) throw new AppException(ErrorCode.INVALID_DATE_RANGE, HttpStatus.BAD_REQUEST);
  if (!q.from && !q.to) return undefined;
  return {
    ...(q.from ? { gte: new Date(toInstant(q.from, 0)) } : {}),
    ...(q.to ? { lt: new Date(toInstant(q.to, 24 * 60)) } : {}),
  };
}

/** Branch-scoped accountants see and pay the commissions of the specialists of their branches (same rule as the staff list). */
export const scopedStaffWhere = (scope: BranchScope | undefined): { staff?: { branchId: { in: string[] } } } =>
  scope === undefined || scope === 'ALL' ? {} : { staff: { branchId: { in: [...scope] } } };


/**
 * W2-F3 commissions. Rows are created by earnCommissionIfEligible (inside the booking/payment transactions); this
 * service only reads them and records payouts. Paying is EARNED -> PAID once (a second payment conflicts, 409).
 */
@Injectable()
export class CommissionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(q: AdminCommissionQueryDto, scope?: BranchScope): Promise<AdminCommissionPageDto> {
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 50;
    const where: Prisma.CommissionWhereInput = { staffId: q.staffId, status: q.status, earnedAt: earnedAtRange(q), ...scopedStaffWhere(scope) };
    const [total, rows] = await Promise.all([
      this.prisma.commission.count({ where }),
      this.prisma.commission.findMany({ where, orderBy: [{ earnedAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    const [bookings, staffNames] = await Promise.all([this.bookingInfo(rows), this.staffNames(rows.map((r) => r.staffId))]);
    return { items: rows.map((r) => toAdminDto(r, bookings.get(r.bookingId), staffNames.get(r.staffId) ?? null)), total, page, pageSize };
  }

  async summary(q: CommissionRangeQueryDto, scope?: BranchScope): Promise<CommissionSummaryDto[]> {
    const rows = await this.prisma.commission.findMany({ where: { earnedAt: earnedAtRange(q), ...scopedStaffWhere(scope) }, select: { staffId: true, amount: true, status: true } });
    const totals = new Map<string, { earned: Prisma.Decimal; paid: Prisma.Decimal; count: number }>();
    for (const r of rows) {
      const t = totals.get(r.staffId) ?? { earned: new Prisma.Decimal(0), paid: new Prisma.Decimal(0), count: 0 };
      t.earned = t.earned.add(r.amount);
      if (r.status === 'PAID') t.paid = t.paid.add(r.amount);
      t.count++;
      totals.set(r.staffId, t);
    }
    const names = await this.staffNames([...totals.keys()]);
    return [...totals.entries()]
      .map(([staffId, t]) => ({
        staffId,
        staffName: names.get(staffId) ?? null,
        earned: moneyToApi(t.earned),
        paid: moneyToApi(t.paid),
        pending: moneyToApi(t.earned.sub(t.paid)),
        count: t.count,
      }))
      .sort((a, b) => b.pending - a.pending || (a.staffName ?? '').localeCompare(b.staffName ?? '', 'ar'));
  }

  /** EARNED -> PAID once; a second payment (also a concurrent one) is COMMISSION_ALREADY_PAID (409). */
  async pay(actor: AuthUser, id: string, now: Date = new Date()): Promise<AdminCommissionDto> {
    const scope = branchScope(actor.access, 'commissions:pay');
    await this.prisma.$transaction(async (tx) => {
      if (scope !== 'ALL') {
        const c = await tx.commission.findUnique({ where: { id }, select: { staff: { select: { branchId: true } } } });
        if (c) assertInScope(scope, c.staff.branchId);
      }
      const changed = await tx.commission.updateMany({
        where: { id, status: 'EARNED' },
        data: { status: 'PAID', paidAt: now, paidByUserId: actor.id, updatedAt: now },
      });
      if (changed.count !== 1) {
        const existing = await tx.commission.findUnique({ where: { id } });
        if (!existing) throw new AppException(ErrorCode.COMMISSION_NOT_FOUND, HttpStatus.NOT_FOUND);
        throw new AppException(ErrorCode.COMMISSION_ALREADY_PAID, HttpStatus.CONFLICT);
      }
      const row = await tx.commission.findUniqueOrThrow({ where: { id } });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'COMMISSION_PAID',
        entityType: 'COMMISSION',
        entityId: id,
        before: { status: 'EARNED' },
        after: { status: 'PAID', bookingId: row.bookingId, staffId: row.staffId, amount: moneyToApi(row.amount), paidByUserId: actor.id },
      });
    });
    const row = await this.prisma.commission.findUniqueOrThrow({ where: { id } });
    const [bookings, names] = await Promise.all([this.bookingInfo([row]), this.staffNames([row.staffId])]);
    return toAdminDto(row, bookings.get(row.bookingId), names.get(row.staffId) ?? null);
  }

  /** Staff: the caller's own commissions, newest first. */
  async listMine(userId: string, q: CommissionRangeQueryDto): Promise<MyCommissionDto[]> {
    const staff = await this.prisma.staff.findUnique({ where: { userId } });
    if (!staff || !staff.active) throw new AppException(ErrorCode.STAFF_PROFILE_NOT_FOUND, HttpStatus.FORBIDDEN);
    const rows = await this.prisma.commission.findMany({
      where: { staffId: staff.id, earnedAt: earnedAtRange(q) },
      orderBy: [{ earnedAt: 'desc' }, { id: 'desc' }],
      take: 200,
    });
    const bookings = await this.bookingInfo(rows);
    return rows.map((r) => {
      const b = bookings.get(r.bookingId);
      return {
        id: r.id,
        bookingRef: b?.ref ?? bookingReference(r.bookingId, new Map()),
        serviceNameAr: b?.serviceNameAr ?? null,
        bookingDate: b?.date ?? null,
        basis: moneyToApi(r.basis),
        rate: Number(r.rate),
        amount: moneyToApi(r.amount),
        status: r.status,
        earnedAt: r.earnedAt.toISOString(),
        paidAt: r.paidAt ? r.paidAt.toISOString() : null,
      };
    });
  }

  private async bookingInfo(rows: Commission[]): Promise<Map<string, { ref: string; serviceNameAr: string; date: string }>> {
    const ids = [...new Set(rows.map((r) => r.bookingId))];
    if (ids.length === 0) return new Map();
    const bookings = await this.prisma.booking.findMany({ where: { id: { in: ids } }, select: { id: true, serviceNameAr: true, date: true } });
    const numbers = await bookingNumbers(this.prisma, ids);
    return new Map(bookings.map((b) => [b.id, { ref: bookingReference(b.id, numbers), serviceNameAr: b.serviceNameAr, date: fromDbDate(b.date) }]));
  }

  private async staffNames(ids: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const staff = await this.prisma.staff.findMany({ where: { id: { in: unique } }, select: { id: true, nameAr: true } });
    return new Map(staff.map((s) => [s.id, s.nameAr]));
  }
}

function toAdminDto(r: Commission, b: { ref: string; serviceNameAr: string; date: string } | undefined, staffName: string | null): AdminCommissionDto {
  return {
    id: r.id,
    bookingId: r.bookingId,
    bookingRef: b?.ref ?? bookingReference(r.bookingId, new Map()),
    serviceNameAr: b?.serviceNameAr ?? null,
    bookingDate: b?.date ?? null,
    staffId: r.staffId,
    staffName,
    basis: moneyToApi(r.basis),
    rate: Number(r.rate),
    rateSource: r.rateSource,
    periodId: r.periodId,
    amount: moneyToApi(r.amount),
    status: r.status,
    earnedAt: r.earnedAt.toISOString(),
    paidAt: r.paidAt ? r.paidAt.toISOString() : null,
    paidByUserId: r.paidByUserId,
  };
}

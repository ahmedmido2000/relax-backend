import { HttpStatus, Injectable } from '@nestjs/common';
import { toInstant } from '../availability/availability-engine.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyToApi } from '../common/money.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { BranchScope } from '../rbac/access.js';
import { fromDbDate } from '../staff/staff-rules.js';

export interface RefundRowDto {
  /** Credit note number: CN- and the last 8 of the refund id (stable). */
  creditNote: string;
  id: string;
  createdAt: string;
  amount: number;
  customerId: string;
  customerName: string | null;
  customerPhone: string | null;
  bookingId: string | null;
  bookingRef: string | null;
  serviceNameAr: string | null;
  bookingDate: string | null;
  /** What was paid, the fee kept, and its percent (from the booking at cancellation). */
  paidAmount: number | null;
  feeAmount: number | null;
  feePercent: number | null;
  reason: string | null;
  /** Where the money went: the customer's wallet (refunds stay inside the system). */
  destination: 'WALLET';
}
export interface RefundsReportDto { items: RefundRowDto[]; total: { count: number; amount: number; fees: number } }

/** Refunds (credit notes) for cancelled bookings, newest first. Credited to the wallet at cancellation. */
@Injectable()
export class RefundsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(q: { from?: string; to?: string; branchId?: string }, scope?: BranchScope): Promise<RefundsReportDto> {
    if (q.from && q.to && q.from > q.to) throw new AppException(ErrorCode.INVALID_DATE_RANGE, HttpStatus.BAD_REQUEST);
    const createdAt = q.from || q.to ? {
      ...(q.from ? { gte: new Date(toInstant(q.from, 0)) } : {}),
      ...(q.to ? { lt: new Date(toInstant(q.to, 24 * 60)) } : {}),
    } : undefined;
    const branchIds = scope && scope !== 'ALL' ? [...scope] : undefined;
    if (q.branchId && branchIds && !branchIds.includes(q.branchId)) throw new AppException(ErrorCode.BRANCH_SCOPE_FORBIDDEN, HttpStatus.FORBIDDEN);
    const branchFilter = q.branchId ? { branchId: q.branchId } : branchIds ? { branchId: { in: branchIds } } : undefined;
    const rows = await this.prisma.walletTransaction.findMany({
      where: { type: 'CREDIT_REFUND', createdAt, ...(branchFilter ? { booking: branchFilter } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 1000,
      include: {
        customer: { select: { name: true, phone: true } },
        booking: { select: { id: true, serviceNameAr: true, date: true, paidAmount: true, cancellationFeePercent: true, cancellationReason: true } },
      },
    });
    let amount = new Prisma.Decimal(0);
    let fees = new Prisma.Decimal(0);
    const items = rows.map((r) => {
      const b = r.booking;
      const fee = b ? new Prisma.Decimal(b.paidAmount).sub(r.amount) : null;
      amount = amount.add(r.amount);
      if (fee && fee.gt(0)) fees = fees.add(fee);
      return {
        creditNote: `CN-${r.id.slice(-8).toUpperCase()}`,
        id: r.id,
        createdAt: r.createdAt.toISOString(),
        amount: moneyToApi(r.amount),
        customerId: r.customerId,
        customerName: r.customer.name,
        customerPhone: r.customer.phone,
        bookingId: b?.id ?? null,
        bookingRef: b ? b.id.slice(-6).toUpperCase() : null,
        serviceNameAr: b?.serviceNameAr ?? null,
        bookingDate: b ? fromDbDate(b.date) : null,
        paidAmount: b ? moneyToApi(b.paidAmount) : null,
        feeAmount: fee ? moneyToApi(fee.lt(0) ? new Prisma.Decimal(0) : fee) : null,
        feePercent: b?.cancellationFeePercent ?? null,
        reason: b?.cancellationReason ?? r.reason,
        destination: 'WALLET' as const,
      };
    });
    return { items, total: { count: items.length, amount: moneyToApi(amount), fees: moneyToApi(fees) } };
  }
}

import { HttpStatus, Injectable } from '@nestjs/common';
import { toInstant } from '../availability/availability-engine.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyToApi } from '../common/money.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { BranchScope } from '../rbac/access.js';
import { fromDbDate } from '../staff/staff-rules.js';
import { bookingNumbers, bookingReference } from '../bookings/booking-number.js';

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
  /** Where the money went (or is going): the wallet, or the card or Tabby account that paid. */
  destination: 'WALLET' | 'CARD' | 'TABBY';
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
  /** The provider's own refund id, to find it in the Tap or Tabby dashboard. */
  providerRefundId: string | null;
  /** Why it was refused or is late (the provider's words). */
  error: string | null;
}
export interface RefundsReportDto { items: RefundRowDto[]; total: { count: number; amount: number; wallet: number; online: number; /** Not returned yet: processing or refused. */ open: number; fees: number } }

/** Refunds (credit notes) for cancelled bookings, newest first: wallet credits, and refunds to the card or Tabby. */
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
    const booking = { select: { id: true, serviceNameAr: true, date: true, paidAmount: true, refundedAmount: true, cancellationFeePercent: true, cancellationReason: true } } as const;
    const where = { createdAt, ...(branchFilter ? { booking: branchFilter } : {}) };
    const [wallet, online] = await Promise.all([
      // A wallet credit without a booking replaces a refused online refund: that refund's own row shows it.
      this.prisma.walletTransaction.findMany({ where: { ...where, type: 'CREDIT_REFUND', bookingId: { not: null } }, orderBy: { createdAt: 'desc' }, take: 1000, include: { booking } }),
      this.prisma.gatewayRefund.findMany({ where, orderBy: { createdAt: 'desc' }, take: 1000, include: { booking } }),
    ]);
    const customers = new Map((await this.prisma.user.findMany({
      where: { id: { in: [...new Set([...wallet, ...online].map((r) => r.customerId))] } }, select: { id: true, name: true, phone: true },
    })).map((u) => [u.id, u]));
    const rows = [
      ...wallet.map((r) => ({ ...r, destination: 'WALLET' as const, status: 'SUCCEEDED' as const, providerRefundId: null, error: null })),
      ...online.map((r) => ({
        ...r, reason: null,
        destination: r.status === 'TO_WALLET' ? 'WALLET' as const : r.method as 'CARD' | 'TABBY',
        status: r.status === 'TO_WALLET' ? 'SUCCEEDED' as const : r.status,
        error: r.status === 'PENDING' || r.status === 'FAILED' ? r.lastError : null,
      })),
    ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const sum = (list: { amount: Prisma.Decimal }[]) => moneyToApi(list.reduce((s, r) => s.add(r.amount), new Prisma.Decimal(0)));
    // The fee belongs to the booking: shown and counted once, on its newest row.
    const seen = new Set<string>();
    const numbers = await bookingNumbers(this.prisma, rows.map((r) => r.booking?.id));
    let fees = new Prisma.Decimal(0);
    const items = rows.map((r) => {
      const b = r.booking;
      const first = b !== null && !seen.has(b.id);
      if (b) seen.add(b.id);
      const fee = b && first ? Prisma.Decimal.max(b.paidAmount.sub(b.refundedAmount ?? r.amount), 0) : null;
      if (fee) fees = fees.add(fee);
      return {
        creditNote: `CN-${r.id.slice(-8).toUpperCase()}`,
        id: r.id,
        createdAt: r.createdAt.toISOString(),
        amount: moneyToApi(r.amount),
        customerId: r.customerId,
        customerName: customers.get(r.customerId)?.name ?? null,
        customerPhone: customers.get(r.customerId)?.phone ?? null,
        bookingId: b?.id ?? null,
        bookingRef: b ? bookingReference(b.id, numbers) : null,
        serviceNameAr: b?.serviceNameAr ?? null,
        bookingDate: b ? fromDbDate(b.date) : null,
        paidAmount: b ? moneyToApi(b.paidAmount) : null,
        feeAmount: fee ? moneyToApi(fee) : null,
        feePercent: fee ? b?.cancellationFeePercent ?? null : null,
        reason: b?.cancellationReason ?? r.reason,
        destination: r.destination,
        status: r.status,
        providerRefundId: r.providerRefundId,
        error: r.error,
      };
    });
    const done = rows.filter((r) => r.status === 'SUCCEEDED');
    return {
      items,
      total: {
        count: items.length, amount: sum(done), wallet: sum(done.filter((r) => r.destination === 'WALLET')), online: sum(done.filter((r) => r.destination !== 'WALLET')),
        open: sum(rows.filter((r) => r.status !== 'SUCCEEDED')), fees: moneyToApi(fees),
      },
    };
  }
}

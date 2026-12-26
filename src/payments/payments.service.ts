import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { pageArgs } from '../common/paging.js';
import { CustomerNotifier, type CustomerEvent, type CustomerEventKind } from '../notifications/customer-notifier.service.js';
import { fromDbDate } from '../staff/staff-rules.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyFromApi, moneyToApi } from '../common/money.js';
import { Prisma, type Booking, type Payment } from '../generated/prisma/client.js';
import type { PaymentMethod } from '../generated/prisma/enums.js';
import { AdminNotifier, type PaymentSubmittedAlert } from '../notifications/admin-notifier.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { BranchScope } from '../rbac/access.js';
import { MAX_ORDER_AMOUNT_SAR, validateMoney } from '../pricing/pricing-engine.js';
import {
  bookingPaymentStatus,
  canReview,
  outstandingAmount,
  PAYABLE_BOOKING_STATUSES,
  sumAmounts,
} from './payment-rules.js';
import type { AdminPaymentDto, AdminPaymentQueryDto, PaymentDto, RecordPaymentDto, SubmitPaymentDto } from './dto/payment.dto.js';
import type { CustomerContactDto } from '../bookings/dto/booking.dto.js';
import {
  creditLoyaltyIfEarned,
  DEFAULT_MIN_REDEEM_POINTS,
  DEFAULT_POINT_VALUE_SAR,
  LOYALTY_SETTINGS_ID,
} from '../loyalty/loyalty-earning.js';
import { earnCommissionIfEligible } from '../commissions/commission-earning.js';
import { orderNumbers } from '../bookings/booking-number.js';
import { lockCustomer, pointsBalance, pointsToSar, walletBalance } from '../wallet/ledgers.js';

type Tx = Prisma.TransactionClient;

/**
 * P5 manual payments (CASH, BANK_TRANSFER). No gateway, no uploads.
 * - Customers submit records for their own payable bookings; one PENDING record per booking at a time; the amount may
 *   not exceed total - confirmed - pending (server-side, from the booking's stored P1 total).
 * - Admins confirm or reject PENDING records once (conditional update: a second confirmation conflicts).
 * - Every write locks the booking row (SELECT ... FOR UPDATE), so concurrent submissions/confirmations for one booking
 *   run in order, and Booking.paidAmount/paymentStatus are recomputed from CONFIRMED payments in the same transaction.
 * - The booking status (P4 lifecycle) is not changed here.
 */
@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    /** P7: customer notifications (in-app inside the transaction, email after commit). Optional for unit tests. */
    @Optional() private readonly notifier?: CustomerNotifier,
    /** Tells the team a manual payment is waiting for review. Optional for unit tests. */
    @Optional() private readonly adminNotifier?: AdminNotifier,
  ) {}

  /**
   * P5: CASH / BANK_TRANSFER records are created PENDING for an admin to review (unchanged).
   * F6: WALLET / LOYALTY_POINTS are internal: the balance is checked and debited and the payment is CONFIRMED in ONE
   * transaction (booking row locked first, then the customer row), so concurrent spends cannot overdraw a balance or
   * the booking, and any failure rolls back the payment and the ledger debit together. Internal payments are allowed
   * next to a pending manual record (which still counts against the outstanding amount).
   */
  async submit(customer: AuthUser, bookingId: string, dto: SubmitPaymentDto, now: Date = new Date()): Promise<PaymentDto> {
    const internal = isInternalMethod(dto.method);
    if (dto.method === 'LOYALTY_POINTS') {
      if (dto.points === undefined || dto.amount !== undefined || dto.reference !== undefined) {
        throw validationFailed([
          ...(dto.points === undefined ? [{ field: 'points', errors: ['required'] }] : []),
          ...(dto.amount !== undefined ? [{ field: 'amount', errors: ['notAllowed'] }] : []),
          ...(dto.reference !== undefined ? [{ field: 'reference', errors: ['notAllowed'] }] : []),
        ]);
      }
    } else {
      if (dto.amount === undefined || dto.points !== undefined) {
        throw validationFailed([
          ...(dto.amount === undefined ? [{ field: 'amount', errors: ['required'] }] : []),
          ...(dto.points !== undefined ? [{ field: 'points', errors: ['notAllowed'] }] : []),
        ]);
      }
      if (validateMoney(dto.amount, 'amount', { positive: true, max: MAX_ORDER_AMOUNT_SAR }).length > 0) {
        throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST);
      }
      if (dto.method === 'WALLET' && dto.reference !== undefined) throw validationFailed([{ field: 'reference', errors: ['notAllowed'] }]);
    }
    const reference = internal ? null : dto.reference?.trim() || null;
    if (dto.method === 'BANK_TRANSFER' && !reference) throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'reference', errors: ['required'] }] });

    const result = await this.prisma.$transaction(async (tx) => {
      const booking = await this.lockBooking(tx, bookingId);
      if (booking.customerId !== customer.id) throw bookingNotFound(); // same answer as a missing booking
      if (!PAYABLE_BOOKING_STATUSES.includes(booking.status)) throw new AppException(ErrorCode.BOOKING_NOT_PAYABLE, HttpStatus.CONFLICT);
      const rows = await tx.payment.findMany({ where: { bookingId, status: { in: ['PENDING', 'CONFIRMED'] } } });
      const pending = rows.filter((r) => r.status === 'PENDING');
      // One PENDING manual record at a time (P5). Internal payments are never pending, so they are not blocked.
      if (!internal && pending.length > 0) throw new AppException(ErrorCode.PAYMENT_PENDING_EXISTS, HttpStatus.CONFLICT);
      const open = outstandingAmount(booking.totalPayable, sumAmounts(rows.filter((r) => r.status === 'CONFIRMED')), sumAmounts(pending));

      // F6: internal methods lock the customer row (after the booking row) and check the balance under that lock.
      let amount: Prisma.Decimal;
      let pointValue: Prisma.Decimal | null = null;
      if (dto.method === 'LOYALTY_POINTS') {
        await lockCustomer(tx, customer.id);
        const settings = await tx.loyaltySettings.findUnique({ where: { id: LOYALTY_SETTINGS_ID } });
        pointValue = new Prisma.Decimal(settings?.pointValueSar ?? DEFAULT_POINT_VALUE_SAR);
        const minPoints = settings?.minRedeemPoints ?? DEFAULT_MIN_REDEEM_POINTS;
        if (dto.points! < minPoints) {
          throw new AppException(ErrorCode.LOYALTY_BELOW_MINIMUM_REDEMPTION, HttpStatus.BAD_REQUEST, { minRedeemPoints: minPoints });
        }
        amount = pointsToSar(dto.points!, pointValue);
        if (amount.gt(open)) throw exceedsOutstanding(open);
        // Stage 7: points may pay at most maxRedeemPercent of the booking total (all points payments together).
        if (settings?.maxRedeemPercent) {
          const cap = booking.totalPayable.mul(settings.maxRedeemPercent).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
          const already = sumAmounts(rows.filter((r) => r.status === 'CONFIRMED' && r.method === 'LOYALTY_POINTS'));
          if (already.add(amount).gt(cap)) {
            throw new AppException(ErrorCode.LOYALTY_REDEMPTION_LIMIT, HttpStatus.CONFLICT, { maxPercent: settings.maxRedeemPercent, remaining: moneyToApi(Prisma.Decimal.max(cap.sub(already), 0)) });
          }
        }
        const available = await pointsBalance(tx, customer.id);
        if (dto.points! > available) throw new AppException(ErrorCode.LOYALTY_INSUFFICIENT_POINTS, HttpStatus.CONFLICT, { balance: available });
      } else {
        amount = moneyFromApi(dto.amount!);
        if (amount.gt(open)) throw exceedsOutstanding(open);
        if (dto.method === 'WALLET') {
          await lockCustomer(tx, customer.id);
          const available = await walletBalance(tx, customer.id);
          if (amount.gt(available)) throw new AppException(ErrorCode.WALLET_INSUFFICIENT_BALANCE, HttpStatus.CONFLICT, { balance: moneyToApi(available) });
        }
      }

      const created = await tx.payment.create({
        data: {
          bookingId, customerId: customer.id, method: dto.method, amount, reference,
          // F6: internal payments are confirmed at once. No reviewer: reviewedByUserId stays null (no fake identity).
          status: internal ? 'CONFIRMED' : 'PENDING',
          reviewedAt: internal ? now : null,
        },
      });
      await this.audit.record(tx, {
        actorUserId: customer.id,
        action: 'PAYMENT_SUBMITTED',
        entityType: 'PAYMENT',
        entityId: created.id,
        after: {
          bookingId, method: dto.method, amount: moneyToApi(amount), status: created.status,
          ...(dto.method === 'LOYALTY_POINTS' ? { points: dto.points, pointValueSar: pointValue!.toNumber() } : {}),
        },
      });
      if (!internal) {
        const alert: PaymentSubmittedAlert = {
          paymentId: created.id, bookingId, method: dto.method as 'BANK_TRANSFER' | 'CASH', amount: moneyToApi(amount), reference,
        };
        await this.adminNotifier?.recordPayment(tx, alert);
        return { payment: created, event: null, alert };
      }

      // Ledger debit: at most one per payment (unique payment_id in both ledgers).
      if (dto.method === 'WALLET') {
        await tx.walletTransaction.create({
          data: { customerId: customer.id, type: 'DEBIT_PAYMENT', amount: amount.neg(), paymentId: created.id, createdByUserId: customer.id },
        });
        await this.audit.record(tx, {
          actorUserId: customer.id, action: 'WALLET_DEBITED', entityType: 'WALLET', entityId: customer.id,
          after: { paymentId: created.id, bookingId, amount: moneyToApi(amount) },
        });
      } else {
        await tx.loyaltyTransaction.create({
          data: { customerId: customer.id, type: 'REDEEMED', points: -dto.points!, paymentId: created.id, amountSar: amount, pointValueSar: pointValue! },
        });
        await this.audit.record(tx, {
          actorUserId: customer.id, action: 'LOYALTY_POINTS_REDEEMED', entityType: 'PAYMENT', entityId: created.id,
          after: { bookingId, points: dto.points, amountSar: moneyToApi(amount), pointValueSar: pointValue!.toNumber() },
        });
      }
      await this.applyConfirmedPayments(tx, booking);
      // F5: the booking may now be PAID (and already COMPLETED).
      await creditLoyaltyIfEarned(tx, this.audit, booking.id, customer.id);
      await earnCommissionIfEligible(tx, this.audit, booking.id, customer.id); // W2-F3
      const ev = paymentEvent('PAYMENT_CONFIRMED', created, booking);
      await this.notifier?.record(tx, ev);
      return { payment: created, event: ev, alert: null };
    });
    if (result.event) await this.notifier?.email(result.event); // P7: only after the commit
    if (result.alert) await this.adminNotifier?.emailPayment(result.alert);
    return toPaymentDto(result.payment);
  }

  /** Recomputes the booking's paid amount and payment status from its CONFIRMED payments (P5 rule). */
  private async applyConfirmedPayments(tx: Tx, booking: Booking): Promise<Prisma.Decimal> {
    const confirmed = sumAmounts(await tx.payment.findMany({ where: { bookingId: booking.id, status: 'CONFIRMED' } }));
    if (confirmed.gt(booking.totalPayable)) {
      throw new AppException(ErrorCode.PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING, HttpStatus.CONFLICT);
    }
    await tx.booking.update({
      where: { id: booking.id },
      data: { paidAmount: confirmed, paymentStatus: bookingPaymentStatus(booking.totalPayable, confirmed) },
    });
    return confirmed;
  }

  async listForBooking(customer: AuthUser, bookingId: string): Promise<PaymentDto[]> {
    const booking = await this.prisma.booking.findUnique({ where: { id: bookingId } });
    if (!booking || booking.customerId !== customer.id) throw bookingNotFound();
    const rows = await this.prisma.payment.findMany({ where: { bookingId }, orderBy: { createdAt: 'desc' } });
    return rows.map(toPaymentDto);
  }

  // ───────────── Admin ─────────────

  count(query: AdminPaymentQueryDto): Promise<number> {
    return this.prisma.payment.count({ where: { status: query.status, method: query.method, bookingId: query.bookingId } });
  }

  async list(query: AdminPaymentQueryDto): Promise<AdminPaymentDto[]> {
    const rows = await this.prisma.payment.findMany({
      where: { status: query.status, method: query.method, bookingId: query.bookingId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      ...pageArgs(query),
    });
    const bookings = await this.prisma.booking.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.bookingId))] } } });
    const contacts = await this.customerContacts(rows.map((r) => r.customerId));
    const numbers = await orderNumbers(this.prisma, bookings.map((b) => b.orderId));
    return rows.map((r) => toAdminDto(r, bookings.find((b) => b.id === r.bookingId)!, contacts.get(r.customerId) ?? null, numbers));
  }

  async get(id: string): Promise<AdminPaymentDto> {
    const payment = await this.prisma.payment.findUnique({ where: { id } });
    if (!payment) throw paymentNotFound();
    const booking = await this.prisma.booking.findUniqueOrThrow({ where: { id: payment.bookingId } });
    const contacts = await this.customerContacts([payment.customerId]);
    return toAdminDto(payment, booking, contacts.get(payment.customerId) ?? null, await orderNumbers(this.prisma, [booking.orderId]));
  }

  /** Admin views only: customer name, email and phone by user id (missing accounts are simply absent). */
  private async customerContacts(ids: string[]): Promise<Map<string, CustomerContactDto>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const users = await this.prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, email: true, phone: true } });
    return new Map(users.map((u) => [u.id, { name: u.name, email: u.email ?? null, phone: u.phone ?? null }]));
  }

  /**
   * Admin: records a payment taken outside the site (cash, card terminal, bank transfer) as CONFIRMED, then recomputes
   * the booking's paid amount. Partial amounts are allowed; the amount may not exceed the outstanding amount, where a
   * customer's PENDING transfer still counts as taken. Same lock order and side effects as a confirmation.
   */
  async record(actor: AuthUser, dto: RecordPaymentDto, scope: BranchScope = 'ALL', now: Date = new Date()): Promise<AdminPaymentDto> {
    if (validateMoney(dto.amount, 'amount', { positive: true, max: MAX_ORDER_AMOUNT_SAR }).length > 0) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST);
    }
    const amount = moneyFromApi(dto.amount);
    const reference = dto.reference?.trim() || null;
    const result = await this.prisma.$transaction((tx) => this.recordInTx(tx, actor, { bookingId: dto.bookingId, method: dto.method, amount, reference }, scope, now));
    await this.notifier?.email(result.event); // only after the commit
    return this.get(result.id);
  }

  /**
   * Stage 8: the body of record(), inside the caller's transaction (an order payment records one share per booking,
   * all in one transaction). Locks the booking row; the caller sends result.event by email after its commit.
   */
  async recordInTx(
    tx: Tx, actor: AuthUser,
    input: { bookingId: string; method: RecordPaymentDto['method']; amount: Prisma.Decimal; reference: string | null; orderId?: string },
    scope: BranchScope = 'ALL', now: Date = new Date(),
  ): Promise<{ id: string; event: CustomerEvent }> {
    const { amount, reference } = input;
    const dto = { bookingId: input.bookingId, method: input.method };
    {
      const booking = await this.lockBooking(tx, dto.bookingId);
      // Branch-scoped admin: a booking outside her branches gets the same answer as a missing one.
      if (scope !== 'ALL' && !(booking.branchId && scope.includes(booking.branchId))) throw bookingNotFound();
      if (!PAYABLE_BOOKING_STATUSES.includes(booking.status)) throw new AppException(ErrorCode.BOOKING_NOT_PAYABLE, HttpStatus.CONFLICT);
      const rows = await tx.payment.findMany({ where: { bookingId: booking.id, status: { in: ['PENDING', 'CONFIRMED'] } } });
      const open = outstandingAmount(
        booking.totalPayable,
        sumAmounts(rows.filter((r) => r.status === 'CONFIRMED')),
        sumAmounts(rows.filter((r) => r.status === 'PENDING')),
      );
      if (amount.gt(open)) throw exceedsOutstanding(open);
      const created = await tx.payment.create({
        data: {
          bookingId: booking.id, customerId: booking.customerId, method: dto.method, amount, reference,
          status: 'CONFIRMED', reviewedAt: now, reviewedByUserId: actor.id, orderId: input.orderId ?? null,
        },
      });
      const confirmed = await this.applyConfirmedPayments(tx, booking);
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'PAYMENT_RECORDED',
        entityType: 'PAYMENT',
        entityId: created.id,
        after: { bookingId: booking.id, method: dto.method, amount: moneyToApi(amount), bookingPaidAmount: moneyToApi(confirmed), ...(input.orderId ? { orderId: input.orderId } : {}) },
      });
      await creditLoyaltyIfEarned(tx, this.audit, booking.id, actor.id);
      await earnCommissionIfEligible(tx, this.audit, booking.id, actor.id);
      const ev = paymentEvent('PAYMENT_CONFIRMED', created, booking);
      await this.notifier?.record(tx, ev);
      return { id: created.id, event: ev };
    }
  }

  /** Stage 8: sends a confirmed-payment email (after the caller's commit). */
  async emailEvent(ev: CustomerEvent): Promise<void> { await this.notifier?.email(ev); }

  /** Stage 8: locks a booking row (orders lock all of an order's bookings in id order before allocating). */
  lock(tx: Tx, bookingId: string): Promise<Booking> { return this.lockBooking(tx, bookingId); }

  /** PENDING -> CONFIRMED once; recomputes the booking's paid amount and payment status. */
  async confirm(actor: AuthUser, id: string, now: Date = new Date()): Promise<AdminPaymentDto> {
    const payment = await this.prisma.payment.findUnique({ where: { id } });
    if (!payment) throw paymentNotFound();
    if (isInternalMethod(payment.method)) throw invalidTransition(); // F6: confirmed at creation, never reviewed
    const event = await this.prisma.$transaction(async (tx) => {
      const booking = await this.lockBooking(tx, payment.bookingId);
      // A cancelled / no-show booking is never marked paid (checked under the booking row lock, so a concurrent
      // cancellation is either seen here or waits for this confirmation to commit).
      if (!PAYABLE_BOOKING_STATUSES.includes(booking.status)) throw new AppException(ErrorCode.BOOKING_NOT_PAYABLE, HttpStatus.CONFLICT);
      const changed = await tx.payment.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'CONFIRMED', reviewedAt: now, reviewedByUserId: actor.id },
      });
      if (changed.count !== 1) throw invalidTransition();
      const confirmed = await this.applyConfirmedPayments(tx, booking);
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'PAYMENT_CONFIRMED',
        entityType: 'PAYMENT',
        entityId: id,
        before: { status: 'PENDING' },
        after: { status: 'CONFIRMED', bookingId: booking.id, amount: moneyToApi(payment.amount), bookingPaidAmount: moneyToApi(confirmed) },
      });
      // F5: points when this confirmation made the booking PAID and it is already COMPLETED.
      await creditLoyaltyIfEarned(tx, this.audit, booking.id, actor.id);
      await earnCommissionIfEligible(tx, this.audit, booking.id, actor.id); // W2-F3
      const ev = paymentEvent('PAYMENT_CONFIRMED', payment, booking);
      await this.notifier?.record(tx, ev);
      return ev;
    });
    await this.notifier?.email(event); // P7: only after the commit
    return this.get(id);
  }

  /** PENDING -> REJECTED once, with a reason. The booking's paid amount is unchanged. */
  async reject(actor: AuthUser, id: string, reason: string, now: Date = new Date()): Promise<AdminPaymentDto> {
    const payment = await this.prisma.payment.findUnique({ where: { id } });
    if (!payment) throw paymentNotFound();
    if (isInternalMethod(payment.method)) throw invalidTransition(); // F6: confirmed at creation, never reviewed
    if (!canReview(payment.status)) throw invalidTransition();
    const event = await this.prisma.$transaction(async (tx) => {
      const booking = await this.lockBooking(tx, payment.bookingId);
      const changed = await tx.payment.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'REJECTED', reviewedAt: now, reviewedByUserId: actor.id, rejectionReason: reason.trim() },
      });
      if (changed.count !== 1) throw invalidTransition();
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'PAYMENT_REJECTED',
        entityType: 'PAYMENT',
        entityId: id,
        before: { status: 'PENDING' },
        after: { status: 'REJECTED', bookingId: payment.bookingId },
      });
      const ev = { ...paymentEvent('PAYMENT_REJECTED', payment, booking), reason: reason.trim() };
      await this.notifier?.record(tx, ev);
      return ev;
    });
    await this.notifier?.email(event); // P7: only after the commit
    return this.get(id);
  }

  private async lockBooking(tx: Tx, bookingId: string): Promise<Booking> {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
    if (locked.length === 0) throw bookingNotFound();
    return tx.booking.findUniqueOrThrow({ where: { id: bookingId } });
  }
}

function paymentEvent(kind: CustomerEventKind, p: Payment, b: Booking): CustomerEvent {
  return {
    kind, customerId: b.customerId, bookingId: b.id, paymentId: p.id, serviceNameAr: b.serviceNameAr,
    date: fromDbDate(b.date), startTime: b.startTime, amount: moneyToApi(p.amount),
  };
}

const bookingNotFound = () => new AppException(ErrorCode.BOOKING_NOT_FOUND, HttpStatus.NOT_FOUND);
const paymentNotFound = () => new AppException(ErrorCode.PAYMENT_NOT_FOUND, HttpStatus.NOT_FOUND);
const invalidTransition = () => new AppException(ErrorCode.PAYMENT_INVALID_TRANSITION, HttpStatus.CONFLICT);
const exceedsOutstanding = (open: Prisma.Decimal) =>
  new AppException(ErrorCode.PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING, HttpStatus.BAD_REQUEST, { outstanding: moneyToApi(open) });
const validationFailed = (fields: { field: string; errors: string[] }[]) =>
  new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields });

/** F6: paid from an internal ledger and confirmed at creation (no admin review). */
export const isInternalMethod = (m: PaymentMethod): boolean => m === 'WALLET' || m === 'LOYALTY_POINTS' || m === 'SESSION_PACK';

function toPaymentDto(p: Payment): PaymentDto {
  return {
    id: p.id,
    bookingId: p.bookingId,
    method: p.method,
    amount: moneyToApi(p.amount),
    reference: p.reference,
    status: p.status,
    rejectionReason: p.rejectionReason,
    submittedAt: p.createdAt.toISOString(),
    reviewedAt: p.reviewedAt ? p.reviewedAt.toISOString() : null,
  };
}

function toAdminDto(p: Payment, b: Booking, customer: CustomerContactDto | null, numbers: Map<string, number>): AdminPaymentDto {
  return {
    ...toPaymentDto(p),
    orderNumber: (b.orderId ? numbers.get(b.orderId) : null) ?? null,
    customerId: p.customerId,
    reviewedByUserId: p.reviewedByUserId,
    bookingTotal: moneyToApi(b.totalPayable),
    bookingPaidAmount: moneyToApi(b.paidAmount),
    bookingStatus: b.status,
    customer,
  };
}

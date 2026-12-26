import { HttpStatus, Injectable } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AuditService } from '../audit/audit.service.js';
import { assertVisitAddress, BookingsService } from '../bookings/bookings.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyFromApi, moneyToApi } from '../common/money.js';
import { Prisma } from '../generated/prisma/client.js';
import type { CustomerEvent } from '../notifications/customer-notifier.service.js';
import { bookingPaymentStatus, outstandingAmount, PAYABLE_BOOKING_STATUSES, sumAmounts } from '../payments/payment-rules.js';
import { creditLoyaltyIfEarned, DEFAULT_MIN_REDEEM_POINTS, DEFAULT_POINT_VALUE_SAR, LOYALTY_SETTINGS_ID } from '../loyalty/loyalty-earning.js';
import { earnCommissionIfEligible } from '../commissions/commission-earning.js';
import { lockCustomer, pointsBalance, pointsToSar } from '../wallet/ledgers.js';
import { PaymentsService } from '../payments/payments.service.js';
import { MAX_ORDER_AMOUNT_SAR, validateMoney } from '../pricing/pricing-engine.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { assertInScope, branchScope, inScope, type BranchScope } from '../rbac/access.js';
import { fromDbDate } from '../staff/staff-rules.js';
import type { AdminCreateBookingDto } from '../bookings/dto/booking.dto.js';
import type { AddOrderItemDto, AdminCheckoutOrderDto, CheckoutOrderDto, CreditNoteInputDto, OrderDiscountDto, OrderDto, OrderPointsDto, OrderQueryDto, PayOrderDto } from './orders.dto.js';

type Tx = Prisma.TransactionClient;
/** Shown numbers start at #1001 (the stored sequence starts at 1). */
export const ORDER_NUMBER_OFFSET = 1000;
/** Several bookings in one transaction take longer than Prisma's 5 s default. */
const TX_OPTIONS = { timeout: 30_000, maxWait: 10_000 };
const ZERO = new Prisma.Decimal(0);

const orderInclude = {
  bookings: { orderBy: { startsAt: 'asc' as const }, include: { staff: { select: { nameAr: true } } } },
  creditNotes: { orderBy: { number: 'asc' as const } },
} satisfies Prisma.OrderInclude;
type OrderRow = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

/**
 * Stage 8: one order, several bookings.
 * - Checkout creates every booking of the order in ONE transaction (all or nothing), each through the normal booking
 *   rules (availability under staff locks, price engine, coupon, limits); the order only groups them.
 * - Totals are always summed here from the bookings; nothing about money is stored on the order except the invoice
 *   total at issue time.
 * - An order payment is split across the bookings' outstanding amounts, oldest visit first, one payment row per
 *   booking, in one transaction (all booking rows locked in id order first).
 * - One invoice per order; once issued nothing is added to the order and corrections are credit notes.
 */
@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly bookings: BookingsService,
    private readonly payments: PaymentsService,
    private readonly audit: AuditService,
  ) {}

  // ───────────── Checkout ─────────────

  async checkout(customer: AuthUser, dto: CheckoutOrderDto, now: Date = new Date()): Promise<OrderDto> {
    const requestKey = dto.requestId ?? null;
    const prior = requestKey ? await this.prisma.order.findUnique({ where: { customerId_requestKey: { customerId: customer.id, requestKey } } }) : null;
    if (prior) return this.getOwn(customer.id, prior.id);
    dto.items.forEach(assertVisitAddress);
    const afterCommit: (() => Promise<void>)[] = [];
    const id = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${customer.id} FOR UPDATE`;
      if (requestKey) {
        const again = await tx.order.findUnique({ where: { customerId_requestKey: { customerId: customer.id, requestKey } }, select: { id: true } });
        if (again) return again.id;
      }
      const order = await tx.order.create({ data: { customerId: customer.id, requestKey, source: 'WEBSITE' } });
      for (const item of dto.items) {
        const { requestId: _r, ...one } = item;
        await this.bookings.create(customer, one, now, { tx, orderId: order.id, afterCommit });
      }
      await this.audit.record(tx, { actorUserId: customer.id, action: 'ORDER_CREATED', entityType: 'ORDER', entityId: order.id, after: { bookings: dto.items.length } });
      return order.id;
    }, TX_OPTIONS);
    for (const send of afterCommit) await send();
    return this.getOwn(customer.id, id);
  }

  async adminCheckout(actor: AuthUser, dto: AdminCheckoutOrderDto, now: Date = new Date()): Promise<OrderDto> {
    for (const item of dto.items) assertInScope(branchScope(actor.access, 'bookings:create'), item.branchId);
    const customerId = await this.bookings.resolveAdminCustomer(actor, { customerId: dto.customerId, newCustomer: dto.newCustomer, source: dto.source });
    for (const item of dto.items) {
      if (item.overrideAvailability && !item.staffId) {
        throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'staffId', errors: ['requiredWithOverrideAvailability'] }] });
      }
    }
    const afterCommit: (() => Promise<void>)[] = [];
    const id = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${customerId} FOR UPDATE`;
      const order = await tx.order.create({ data: { customerId, source: dto.source, createdByUserId: actor.id } });
      for (const item of dto.items) await this.createItem(tx, actor, customerId, order.id, dto.source, dto.confirm, item, afterCommit, now);
      await this.audit.record(tx, { actorUserId: actor.id, action: 'ORDER_CREATED', entityType: 'ORDER', entityId: order.id, after: { customerId, bookings: dto.items.length, source: dto.source } });
      return order.id;
    }, TX_OPTIONS);
    for (const send of afterCommit) await send();
    return this.get(id);
  }

  /** Adds one visit to an existing order (same rules as checkout). Refused once the invoice is issued (it is locked). */
  async addItem(actor: AuthUser, id: string, dto: AddOrderItemDto, now: Date = new Date()): Promise<OrderDto> {
    if (dto.overrideAvailability && !dto.staffId) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'staffId', errors: ['requiredWithOverrideAvailability'] }] });
    }
    const scope = branchScope(actor.access, 'bookings:create');
    assertInScope(scope, dto.branchId);
    const afterCommit: (() => Promise<void>)[] = [];
    await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrder(tx, id, scope);
      if (order.invoiceNumber !== null) throw new AppException(ErrorCode.ORDER_INVOICE_ALREADY_ISSUED, HttpStatus.CONFLICT);
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${order.customerId} FOR UPDATE`;
      const b = await this.createItem(tx, actor, order.customerId, id, order.source, dto.confirm, { ...dto, source: order.source }, afterCommit, now);
      await this.audit.record(tx, { actorUserId: actor.id, action: 'ORDER_ITEM_ADDED', entityType: 'ORDER', entityId: id, after: { bookingId: b.id } });
    }, TX_OPTIONS);
    for (const send of afterCommit) await send();
    return this.get(id);
  }

  private createItem(
    tx: Tx, actor: AuthUser, customerId: string, orderId: string, source: AdminCheckoutOrderDto['source'], confirm: boolean | undefined,
    item: Omit<AdminCreateBookingDto, 'customerId' | 'newCustomer'>, afterCommit: (() => Promise<void>)[], now: Date,
  ) {
    const { staffId, source: _s, confirm: _f, servicePrice, overrideAvailability, requestId: _r, ...booking } = item as AdminCreateBookingDto;
    const { customerId: _c, newCustomer: _n, ...clean } = booking as AdminCreateBookingDto;
    return this.bookings.create({ id: customerId }, clean, now, {
      tx, orderId, afterCommit, source, createdByUserId: actor.id, staffId, confirm, servicePrice, overrideAvailability,
    });
  }

  // ───────────── Read ─────────────

  /** `scope`: a branch-scoped caller sees only orders with a visit in her branches, and only those visits. */
  async list(q: OrderQueryDto, scope?: BranchScope): Promise<OrderDto[]> {
    const where: Prisma.OrderWhereInput = { ...scopedOrderWhere(scope), ...(q.customerId ? { customerId: q.customerId } : {}), ...(q.number ? { number: q.number - ORDER_NUMBER_OFFSET } : {}) };
    if (q.status) {
      const ids = [...(await this.statuses(where, scope))].filter(([, st]) => st === q.status).map(([id]) => id);
      where.id = { in: ids };
    }
    const rows = await this.prisma.order.findMany({ where, orderBy: { createdAt: 'desc' }, take: 100, include: orderInclude });
    return this.toDtos(rows, scope);
  }

  /** Dashboard tabs: how many orders are in each status (status comes from the visits, so it is computed). */
  async counts(scope?: BranchScope): Promise<Record<OrderDto['status'] | 'ALL', number>> {
    const out = { ALL: 0, UNPAID: 0, PARTIALLY_PAID: 0, PAID: 0, CANCELLED: 0 };
    for (const st of (await this.statuses(scopedOrderWhere(scope), scope)).values()) { out.ALL++; out[st]++; }
    return out;
  }

  private async statuses(where: Prisma.OrderWhereInput, scope?: BranchScope): Promise<Map<string, OrderDto['status']>> {
    const rows = await this.prisma.order.findMany({ where, select: { id: true, bookings: { select: { status: true, totalPayable: true, paidAmount: true, branchId: true } } } });
    return new Map(rows.map((o) => [o.id, orderStatusOf(visitsInScope(o.bookings, scope)).status]));
  }

  async get(id: string, scope?: BranchScope): Promise<OrderDto> {
    const row = await this.prisma.order.findUnique({ where: { id }, include: orderInclude });
    if (!row) throw orderNotFound();
    assertAnyVisitInScope(row.bookings, scope);
    return (await this.toDtos([row], scope))[0]!;
  }

  async listOwn(customerId: string): Promise<OrderDto[]> {
    const rows = await this.prisma.order.findMany({ where: { customerId }, orderBy: { createdAt: 'desc' }, take: 100, include: orderInclude });
    return this.toDtos(rows);
  }

  async getOwn(customerId: string, id: string): Promise<OrderDto> {
    const row = await this.prisma.order.findFirst({ where: { id, customerId }, include: orderInclude });
    if (!row) throw orderNotFound();
    return (await this.toDtos([row]))[0]!;
  }

  // ───────────── Money ─────────────

  /** Splits one payment across the order's open bookings, oldest visit first; one CONFIRMED row per booking. */
  async pay(actor: AuthUser, id: string, dto: PayOrderDto, now: Date = new Date()): Promise<OrderDto> {
    if (validateMoney(dto.amount, 'amount', { positive: true, max: MAX_ORDER_AMOUNT_SAR }).length > 0) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST);
    }
    const amount = moneyFromApi(dto.amount);
    const reference = dto.reference?.trim() || null;
    const events = await this.prisma.$transaction(async (tx) => {
      await this.lockOrder(tx, id, branchScope(actor.access, 'payments:confirm'));
      const ids = (await tx.booking.findMany({ where: { orderId: id }, select: { id: true }, orderBy: { id: 'asc' } })).map((b) => b.id);
      const locked = [];
      for (const bookingId of ids) locked.push(await this.payments.lock(tx, bookingId)); // id order: no deadlocks
      const open: { id: string; open: Prisma.Decimal }[] = [];
      for (const b of [...locked].sort((a, c) => a.startsAt.getTime() - c.startsAt.getTime() || a.id.localeCompare(c.id))) {
        if (!PAYABLE_BOOKING_STATUSES.includes(b.status)) continue;
        const rows = await tx.payment.findMany({ where: { bookingId: b.id, status: { in: ['PENDING', 'CONFIRMED'] } } });
        const o = outstandingAmount(b.totalPayable, sumAmounts(rows.filter((r) => r.status === 'CONFIRMED')), sumAmounts(rows.filter((r) => r.status === 'PENDING')));
        if (o.gt(0)) open.push({ id: b.id, open: o });
      }
      const totalOpen = open.reduce((s, o) => s.add(o.open), ZERO);
      if (totalOpen.lte(0)) throw new AppException(ErrorCode.ORDER_NOTHING_OUTSTANDING, HttpStatus.CONFLICT);
      if (amount.gt(totalOpen)) throw new AppException(ErrorCode.PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING, HttpStatus.BAD_REQUEST, { outstanding: moneyToApi(totalOpen) });
      const out: CustomerEvent[] = [];
      const shares: { bookingId: string; amount: number }[] = [];
      for (const share of allocateOldestFirst(open, amount)) {
        const r = await this.payments.recordInTx(tx, actor, { bookingId: share.id, method: dto.method, amount: share.amount, reference, orderId: id }, 'ALL', now);
        out.push(r.event);
        shares.push({ bookingId: share.id, amount: moneyToApi(share.amount) });
      }
      await this.audit.record(tx, { actorUserId: actor.id, action: 'ORDER_PAYMENT_RECORDED', entityType: 'ORDER', entityId: id, after: { method: dto.method, amount: moneyToApi(amount), shares } });
      return out;
    }, TX_OPTIONS);
    for (const ev of events) await this.payments.emailEvent(ev);
    return this.get(id);
  }

  /**
   * Dashboard: pays an order with the customer's loyalty points (whole points), oldest visit first. Same rules as the
   * customer's own points payment: minimum points, balance, and maxRedeemPercent per visit. Confirmed at once; the
   * ledger is debited per visit payment (one REDEEMED row each).
   */
  async payWithPoints(actor: AuthUser, id: string, dto: OrderPointsDto, now: Date = new Date()): Promise<OrderDto> {
    await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrder(tx, id, branchScope(actor.access, 'payments:confirm'));
      const ids = (await tx.booking.findMany({ where: { orderId: id }, select: { id: true }, orderBy: { id: 'asc' } })).map((b) => b.id);
      const locked = [];
      for (const bookingId of ids) locked.push(await this.payments.lock(tx, bookingId));
      await lockCustomer(tx, order.customerId);
      const settings = await tx.loyaltySettings.findUnique({ where: { id: LOYALTY_SETTINGS_ID } });
      const pointValue = new Prisma.Decimal(settings?.pointValueSar ?? DEFAULT_POINT_VALUE_SAR);
      const minPoints = settings?.minRedeemPoints ?? DEFAULT_MIN_REDEEM_POINTS;
      if (dto.points < minPoints) throw new AppException(ErrorCode.LOYALTY_BELOW_MINIMUM_REDEMPTION, HttpStatus.BAD_REQUEST, { minRedeemPoints: minPoints });
      const available = await pointsBalance(tx, order.customerId);
      if (dto.points > available) throw new AppException(ErrorCode.LOYALTY_INSUFFICIENT_POINTS, HttpStatus.CONFLICT, { balance: available });
      const room: { id: string; points: number }[] = [];
      let open = ZERO;
      for (const b of [...locked].sort((a, c) => a.startsAt.getTime() - c.startsAt.getTime() || a.id.localeCompare(c.id))) {
        if (!PAYABLE_BOOKING_STATUSES.includes(b.status)) continue;
        const rows = await tx.payment.findMany({ where: { bookingId: b.id, status: { in: ['PENDING', 'CONFIRMED'] } } });
        let o = outstandingAmount(b.totalPayable, sumAmounts(rows.filter((r) => r.status === 'CONFIRMED')), sumAmounts(rows.filter((r) => r.status === 'PENDING')));
        open = open.add(o);
        if (settings?.maxRedeemPercent) {
          const cap = b.totalPayable.mul(settings.maxRedeemPercent).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
          o = Prisma.Decimal.min(o, Prisma.Decimal.max(cap.sub(sumAmounts(rows.filter((r) => r.status === 'CONFIRMED' && r.method === 'LOYALTY_POINTS'))), 0));
        }
        const pts = o.div(pointValue).floor().toNumber();
        if (pts > 0) room.push({ id: b.id, points: pts });
      }
      if (open.lte(0)) throw new AppException(ErrorCode.ORDER_NOTHING_OUTSTANDING, HttpStatus.CONFLICT);
      const amount = pointsToSar(dto.points, pointValue);
      if (amount.gt(open)) throw new AppException(ErrorCode.PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING, HttpStatus.BAD_REQUEST, { outstanding: moneyToApi(open) });
      const shares = splitPoints(room, dto.points);
      const placed = shares.reduce((n, x) => n + x.points, 0);
      if (placed < dto.points) {
        throw new AppException(ErrorCode.LOYALTY_REDEMPTION_LIMIT, HttpStatus.CONFLICT, { maxPercent: settings?.maxRedeemPercent ?? null, maxPoints: room.reduce((n, x) => n + x.points, 0) });
      }
      for (const share of shares) {
        const sar = pointsToSar(share.points, pointValue);
        const pay = await tx.payment.create({
          data: { bookingId: share.id, customerId: order.customerId, orderId: id, method: 'LOYALTY_POINTS', amount: sar, status: 'CONFIRMED', reviewedAt: now, reviewedByUserId: actor.id },
        });
        await tx.loyaltyTransaction.create({ data: { customerId: order.customerId, type: 'REDEEMED', points: -share.points, paymentId: pay.id, amountSar: sar, pointValueSar: pointValue } });
        const b = await tx.booking.findUniqueOrThrow({ where: { id: share.id } });
        const confirmed = sumAmounts(await tx.payment.findMany({ where: { bookingId: share.id, status: 'CONFIRMED' } }));
        await tx.booking.update({ where: { id: share.id }, data: { paidAmount: confirmed, paymentStatus: bookingPaymentStatus(b.totalPayable, confirmed) } });
        await creditLoyaltyIfEarned(tx, this.audit, share.id, actor.id);
        await earnCommissionIfEligible(tx, this.audit, share.id, actor.id);
      }
      await this.audit.record(tx, {
        actorUserId: actor.id, action: 'ORDER_POINTS_REDEEMED', entityType: 'ORDER', entityId: id,
        after: { points: dto.points, amountSar: moneyToApi(amount), pointValueSar: pointValue.toNumber(), shares },
      });
    }, TX_OPTIONS);
    return this.get(id);
  }

  /**
   * A manual discount on an order before its invoice: split across the unpaid share of its visits in proportion to what
   * each still owes. Each visit's totalPayable, discountAmount and VAT are updated; the breakdown keeps a record.
   */
  async discount(actor: AuthUser, id: string, dto: OrderDiscountDto): Promise<OrderDto> {
    if (validateMoney(dto.amount, 'amount', { positive: true, max: MAX_ORDER_AMOUNT_SAR }).length > 0) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST);
    }
    const amount = moneyFromApi(dto.amount);
    const reason = dto.reason.trim();
    await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrder(tx, id, branchScope(actor.access, 'payments:confirm'));
      if (order.invoiceNumber !== null) throw new AppException(ErrorCode.ORDER_INVOICE_ALREADY_ISSUED, HttpStatus.CONFLICT);
      const ids = (await tx.booking.findMany({ where: { orderId: id }, select: { id: true }, orderBy: { id: 'asc' } })).map((b) => b.id);
      const locked = [];
      for (const bookingId of ids) locked.push(await this.payments.lock(tx, bookingId));
      const open: { id: string; open: Prisma.Decimal }[] = [];
      for (const b of [...locked].sort((a, c) => a.startsAt.getTime() - c.startsAt.getTime() || a.id.localeCompare(c.id))) {
        if (!PAYABLE_BOOKING_STATUSES.includes(b.status)) continue;
        const rows = await tx.payment.findMany({ where: { bookingId: b.id, status: { in: ['PENDING', 'CONFIRMED'] } } });
        const o = outstandingAmount(b.totalPayable, sumAmounts(rows.filter((r) => r.status === 'CONFIRMED')), sumAmounts(rows.filter((r) => r.status === 'PENDING')));
        if (o.gt(0)) open.push({ id: b.id, open: o });
      }
      const totalOpen = open.reduce((s, o) => s.add(o.open), ZERO);
      if (totalOpen.lte(0)) throw new AppException(ErrorCode.ORDER_NOTHING_OUTSTANDING, HttpStatus.CONFLICT);
      if (amount.gt(totalOpen)) throw new AppException(ErrorCode.ORDER_DISCOUNT_EXCEEDS_OUTSTANDING, HttpStatus.BAD_REQUEST, { outstanding: moneyToApi(totalOpen) });
      const shares = spreadDiscount(open, amount);
      for (const share of shares) {
        const b = await tx.booking.findUniqueOrThrow({ where: { id: share.id }, select: { totalPayable: true, discountAmount: true, discountSource: true, deliveryFee: true, vatRate: true, pricingBreakdown: true, paidAmount: true } });
        const totalPayable = b.totalPayable.sub(share.amount);
        const vatAmount = totalPayable.sub(b.deliveryFee).mul(b.vatRate).div(b.vatRate.add(1)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
        const breakdown = (b.pricingBreakdown ?? {}) as Record<string, unknown>;
        const manual = Array.isArray(breakdown.manualDiscounts) ? breakdown.manualDiscounts : [];
        await tx.booking.update({
          where: { id: share.id },
          data: {
            totalPayable, paymentStatus: bookingPaymentStatus(totalPayable, b.paidAmount), vatAmount, discountAmount: b.discountAmount.add(share.amount), discountSource: b.discountSource ?? 'MANUAL',
            pricingBreakdown: { ...breakdown, manualDiscounts: [...manual, { amount: moneyToApi(share.amount), reason, byUserId: actor.id }] } as Prisma.InputJsonValue,
          },
        });
        // The discount may settle what was left of a completed visit.
        await creditLoyaltyIfEarned(tx, this.audit, share.id, actor.id);
        await earnCommissionIfEligible(tx, this.audit, share.id, actor.id);
      }
      await this.audit.record(tx, {
        actorUserId: actor.id, action: 'ORDER_DISCOUNT_ADDED', entityType: 'ORDER', entityId: id,
        after: { amount: moneyToApi(amount), reason, shares: shares.map((x) => ({ bookingId: x.id, amount: moneyToApi(x.amount) })) },
      });
    }, TX_OPTIONS);
    return this.get(id);
  }

  /** One invoice per order, numbered on its own sequence. Issued once; after that the order is locked. */
  async issueInvoice(actor: AuthUser, id: string, now: Date = new Date()): Promise<OrderDto> {
    await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrder(tx, id, branchScope(actor.access, 'payments:confirm'));
      if (order.invoiceNumber !== null) throw new AppException(ErrorCode.ORDER_INVOICE_ALREADY_ISSUED, HttpStatus.CONFLICT);
      // One invoice number at a time across all orders (transaction-scoped advisory lock).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('order_invoice_number'))`;
      const last = await tx.order.aggregate({ _max: { invoiceNumber: true } });
      const bookings = await tx.booking.findMany({ where: { orderId: id }, select: { status: true, totalPayable: true } });
      const total = orderTotal(bookings);
      const invoiceNumber = (last._max.invoiceNumber ?? 0) + 1;
      await tx.order.update({ where: { id }, data: { invoiceNumber, invoiceIssuedAt: now, invoiceIssuedByUserId: actor.id, invoiceTotal: total } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'ORDER_INVOICE_ISSUED', entityType: 'ORDER', entityId: id, after: { invoiceNumber, total: moneyToApi(total) } });
    });
    return this.get(id);
  }

  /** A correction after the invoice: never edits it; capped by the invoice total minus earlier credit notes. */
  async creditNote(actor: AuthUser, id: string, dto: CreditNoteInputDto): Promise<OrderDto> {
    if (validateMoney(dto.amount, 'amount', { positive: true, max: MAX_ORDER_AMOUNT_SAR }).length > 0) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST);
    }
    const amount = moneyFromApi(dto.amount);
    await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrder(tx, id, branchScope(actor.access, 'payments:confirm'));
      if (order.invoiceNumber === null || order.invoiceTotal === null) throw new AppException(ErrorCode.ORDER_INVOICE_NOT_ISSUED, HttpStatus.CONFLICT);
      const earlier = sumAmounts(await tx.creditNote.findMany({ where: { orderId: id }, select: { amount: true } }));
      const room = order.invoiceTotal.sub(earlier);
      if (amount.gt(room)) throw new AppException(ErrorCode.CREDIT_NOTE_EXCEEDS_INVOICE, HttpStatus.CONFLICT, { remaining: moneyToApi(Prisma.Decimal.max(room, 0)) });
      const note = await tx.creditNote.create({ data: { orderId: id, amount, reason: dto.reason.trim(), createdByUserId: actor.id } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'CREDIT_NOTE_CREATED', entityType: 'ORDER', entityId: id, after: { creditNoteNumber: note.number, amount: moneyToApi(amount) } });
    });
    return this.get(id);
  }

  /** Changes to a whole order (money, invoice, new visit) need every one of its visits in the caller's branches. */
  private async lockOrder(tx: Tx, id: string, scope?: BranchScope) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM orders WHERE id = ${id} FOR UPDATE`;
    if (rows.length === 0) throw orderNotFound();
    if (scope !== undefined && scope !== 'ALL') {
      const visits = await tx.booking.findMany({ where: { orderId: id }, select: { branchId: true } });
      assertAnyVisitInScope(visits, scope);
      for (const v of visits) assertInScope(scope, v.branchId);
    }
    return tx.order.findUniqueOrThrow({ where: { id } });
  }

  private async toDtos(all: OrderRow[], scope?: BranchScope): Promise<OrderDto[]> {
    const rows = all.map((o) => ({ ...o, bookings: visitsInScope(o.bookings, scope), hiddenVisits: o.bookings.length - visitsInScope(o.bookings, scope).length }));
    const customerIds = [...new Set(rows.map((r) => r.customerId))];
    const bookingIds = rows.flatMap((r) => r.bookings.map((b) => b.id));
    const [users, payments] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: customerIds } }, select: { id: true, name: true, phone: true } }),
      this.prisma.payment.findMany({ where: { bookingId: { in: bookingIds } }, orderBy: { createdAt: 'asc' } }),
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    return rows.map((o) => {
      const own = new Set(o.bookings.map((b) => b.id));
      const total = orderTotal(o.bookings);
      const { paid, outstanding, status } = orderStatusOf(o.bookings);
      const credited = o.creditNotes.reduce((s, c) => s.add(c.amount), ZERO);
      const u = userById.get(o.customerId);
      return {
        id: o.id,
        number: o.number + ORDER_NUMBER_OFFSET,
        customer: u ? { id: u.id, name: u.name, phone: u.phone } : null,
        source: o.source,
        createdAt: o.createdAt.toISOString(),
        status,
        hiddenVisits: o.hiddenVisits,
        totals: { total: moneyToApi(total), paid: moneyToApi(paid), outstanding: moneyToApi(outstanding), credited: moneyToApi(credited) },
        bookings: o.bookings.map((b) => ({
          id: b.id, serviceNameAr: b.serviceNameAr, date: fromDbDate(b.date), startTime: b.startTime, status: b.status,
          staffName: b.staff?.nameAr ?? null, totalPayable: moneyToApi(b.totalPayable), paidAmount: moneyToApi(b.paidAmount), paymentStatus: b.paymentStatus,
        })),
        payments: payments.filter((p) => own.has(p.bookingId)).map((p) => ({
          id: p.id, bookingId: p.bookingId, method: p.method, amount: moneyToApi(p.amount), status: p.status, createdAt: p.createdAt.toISOString(), orderShare: p.orderId === o.id,
        })),
        invoice: o.invoiceNumber !== null && o.invoiceIssuedAt && o.invoiceTotal !== null
          ? { number: o.invoiceNumber, issuedAt: o.invoiceIssuedAt.toISOString(), total: moneyToApi(o.invoiceTotal) } : null,
        creditNotes: o.creditNotes.map((c) => ({ id: c.id, number: c.number, amount: moneyToApi(c.amount), reason: c.reason, createdAt: c.createdAt.toISOString() })),
      };
    });
  }
}

/** The visits a branch-scoped caller may see (all of them for everyone else). */
export function visitsInScope<T extends { branchId: string }>(visits: T[], scope: BranchScope | undefined): T[] {
  return visits.filter((v) => inScope(scope, v.branchId));
}

/** 403 unless at least one visit of the order is in the caller's branches. */
export function assertAnyVisitInScope(visits: { branchId: string }[], scope: BranchScope | undefined): void {
  if (scope === undefined || scope === 'ALL') return;
  if (visitsInScope(visits, scope).length === 0) assertInScope(scope, null);
}

const scopedOrderWhere = (scope: BranchScope | undefined): Prisma.OrderWhereInput =>
  scope === undefined || scope === 'ALL' ? {} : { bookings: { some: { branchId: { in: [...scope] } } } };

/** Splits an amount over open balances in the given order (oldest visit first); never more than each balance. */
export function allocateOldestFirst(open: { id: string; open: Prisma.Decimal }[], amount: Prisma.Decimal): { id: string; amount: Prisma.Decimal }[] {
  const out: { id: string; amount: Prisma.Decimal }[] = [];
  let left = amount;
  for (const o of open) {
    if (left.lte(0)) break;
    if (o.open.lte(0)) continue;
    const share = Prisma.Decimal.min(left, o.open);
    out.push({ id: o.id, amount: share });
    left = left.sub(share);
  }
  return out;
}

/** Places whole points oldest visit first, each visit up to its room. Caller checks the total fits. */
export function splitPoints(room: { id: string; points: number }[], points: number): { id: string; points: number }[] {
  const out: { id: string; points: number }[] = [];
  let left = points;
  for (const r of room) {
    if (left <= 0) break;
    const p = Math.min(left, r.points);
    if (p > 0) out.push({ id: r.id, points: p });
    left -= p;
  }
  return out;
}

/**
 * Splits a discount across open amounts in proportion to each (2 decimals); the last one takes the rounding rest.
 * Never gives a booking more than it still owes. Caller ensures amount <= sum of open.
 */
export function spreadDiscount(open: { id: string; open: Prisma.Decimal }[], amount: Prisma.Decimal): { id: string; amount: Prisma.Decimal }[] {
  const total = open.reduce((s, o) => s.add(o.open), ZERO);
  const out: { id: string; amount: Prisma.Decimal }[] = [];
  let left = amount;
  open.forEach((o, i) => {
    const share = i === open.length - 1 ? left : Prisma.Decimal.min(o.open, amount.mul(o.open).div(total).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN));
    if (share.gt(0)) out.push({ id: o.id, amount: share });
    left = left.sub(share);
  });
  return out;
}

/** Paid, outstanding and status of an order from its visits (the one rule the list, tabs and details all use). */
export function orderStatusOf(bookings: { status: string; totalPayable: Prisma.Decimal; paidAmount: Prisma.Decimal }[]) {
  const total = orderTotal(bookings);
  const paid = bookings.reduce((s, b) => s.add(b.paidAmount), ZERO);
  const outstanding = bookings
    .filter((b) => PAYABLE_BOOKING_STATUSES.includes(b.status as (typeof PAYABLE_BOOKING_STATUSES)[number]))
    .reduce((s, b) => s.add(Prisma.Decimal.max(b.totalPayable.sub(b.paidAmount), 0)), ZERO);
  const allCancelled = bookings.length > 0 && bookings.every((b) => b.status === 'CANCELLED' || b.status === 'NO_SHOW');
  const status: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'CANCELLED' = allCancelled ? 'CANCELLED' : bookings.length > 0 && outstanding.lte(0) ? 'PAID' : paid.gt(0) ? 'PARTIALLY_PAID' : 'UNPAID';
  return { total, paid, outstanding, status };
}

/** Order total: every booking that still counts (cancelled / no-show visits are not charged here). */
export function orderTotal(bookings: { status: string; totalPayable: Prisma.Decimal }[]): Prisma.Decimal {
  return bookings.filter((b) => b.status !== 'CANCELLED' && b.status !== 'NO_SHOW').reduce((s, b) => s.add(b.totalPayable), ZERO);
}

const orderNotFound = () => new AppException(ErrorCode.ORDER_NOT_FOUND, HttpStatus.NOT_FOUND);

import { HttpStatus, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AuditService } from '../audit/audit.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyFromApi, moneyToApi } from '../common/money.js';
import { pageArgs } from '../common/paging.js';
import { creditLoyaltyIfEarned } from '../loyalty/loyalty-earning.js';
import { earnCommissionIfEligible } from '../commissions/commission-earning.js';
import { Prisma, type Booking, type PaymentLink } from '../generated/prisma/client.js';
import { CustomerNotifier, type CustomerEvent } from '../notifications/customer-notifier.service.js';
import { bookingPaymentStatus, outstandingAmount, PAYABLE_BOOKING_STATUSES, sumAmounts } from '../payments/payment-rules.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { assertInScope, type BranchScope } from '../rbac/access.js';
import { fromDbDate } from '../staff/staff-rules.js';
import { GatewayError, PAYMENT_GATEWAY, type PaymentGateway } from './payment-gateway.js';
import type { CreatePaymentLinkDto, PaymentLinkDto, PaymentLinkQueryDto, PaymentLinkState, PublicPaymentLinkDto } from './payment-links.dto.js';

type Tx = Prisma.TransactionClient;
const DEFAULT_HOURS = 24;
const notFound = () => new AppException(ErrorCode.PAYMENT_LINK_NOT_FOUND, HttpStatus.NOT_FOUND);
const unavailable = (state: string) => new AppException(ErrorCode.PAYMENT_LINK_UNAVAILABLE, HttpStatus.CONFLICT, { state });

export function linkState(l: Pick<PaymentLink, 'status' | 'expiresAt'>, now: Date): PaymentLinkState {
  if (l.status === 'PENDING' && l.expiresAt.getTime() <= now.getTime()) return 'EXPIRED';
  return l.status;
}

/** Payment links: the team makes one for a booking, the customer pays it online, the gateway confirms it. */
@Injectable()
export class PaymentLinksService {
  private readonly logger = new Logger(PaymentLinksService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway | null,
    @Optional() private readonly notifier?: CustomerNotifier,
  ) {}

  private siteUrl(): string {
    const fromEnv = this.config.get<string>('SITE_BASE_URL')?.trim();
    const cors = this.config.get<string>('CORS_ORIGINS')?.split(',')[0]?.trim();
    return (fromEnv || cors || 'http://localhost:3002').replace(/\/+$/, '');
  }
  private apiUrl(): string {
    return (this.config.get<string>('API_BASE_URL')?.trim() || `http://localhost:${this.config.get<string>('PORT') ?? 4000}`).replace(/\/+$/, '');
  }
  private requireGateway(): PaymentGateway {
    if (!this.gateway) throw new AppException(ErrorCode.PAYMENT_GATEWAY_NOT_CONFIGURED, HttpStatus.SERVICE_UNAVAILABLE);
    return this.gateway;
  }

  /** Amount still open on a booking: total - confirmed - pending (manual payments under review). */
  private async open(tx: Tx, booking: Booking): Promise<Prisma.Decimal> {
    const rows = await tx.payment.findMany({ where: { bookingId: booking.id, status: { in: ['PENDING', 'CONFIRMED'] } } });
    return outstandingAmount(booking.totalPayable, sumAmounts(rows.filter((r) => r.status === 'CONFIRMED')), sumAmounts(rows.filter((r) => r.status === 'PENDING')));
  }

  /** An order's payable visits with what each still owes, oldest visit first (rows must already be locked). */
  private async orderOpen(tx: Tx, orderId: string): Promise<{ booking: Booking; open: Prisma.Decimal }[]> {
    const rows = await tx.booking.findMany({ where: { orderId }, orderBy: [{ startsAt: 'asc' }, { id: 'asc' }] });
    const out: { booking: Booking; open: Prisma.Decimal }[] = [];
    for (const b of rows) if (PAYABLE_BOOKING_STATUSES.includes(b.status)) out.push({ booking: b, open: await this.open(tx, b) });
    return out;
  }
  private async lockOrder(tx: Tx, orderId: string): Promise<void> {
    const found = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
    if (found.length === 0) throw new AppException(ErrorCode.ORDER_NOT_FOUND, HttpStatus.NOT_FOUND);
    const ids = (await tx.booking.findMany({ where: { orderId }, select: { id: true }, orderBy: { id: 'asc' } })).map((b) => b.id);
    for (const id of ids) await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${id} FOR UPDATE`;
  }

  /** A link for a whole order (replaces its earlier pending order links). */
  private async createForOrder(actor: AuthUser, dto: CreatePaymentLinkDto, scope: BranchScope | undefined, now: Date): Promise<string> {
    return this.prisma.$transaction(async (tx) => {
      await this.lockOrder(tx, dto.orderId!);
      const visits = await this.orderOpen(tx, dto.orderId!);
      for (const v of visits) assertInScope(scope, v.booking.branchId);
      const open = visits.reduce((s, v) => s.add(v.open), new Prisma.Decimal(0));
      if (open.lte(0)) throw new AppException(ErrorCode.ORDER_NOTHING_OUTSTANDING, HttpStatus.CONFLICT);
      const amount = dto.amount !== undefined ? moneyFromApi(dto.amount) : open;
      if (amount.gt(open)) throw new AppException(ErrorCode.PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING, HttpStatus.CONFLICT, { outstanding: moneyToApi(open) });
      await tx.paymentLink.updateMany({ where: { orderId: dto.orderId!, status: 'PENDING' }, data: { status: 'CANCELLED' } });
      const first = visits.find((v) => v.open.gt(0))!.booking;
      const link = await tx.paymentLink.create({
        data: {
          token: randomBytes(12).toString('base64url'), bookingId: first.id, orderId: dto.orderId!, amount,
          expiresAt: new Date(now.getTime() + (dto.expiresInHours ?? DEFAULT_HOURS) * 3600_000), createdByUserId: actor.id,
        },
      });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'PAYMENT_LINK_CREATED', entityType: 'PAYMENT_LINK', entityId: link.id, after: { orderId: dto.orderId, amount: moneyToApi(amount) } });
      return link.id;
    });
  }

  /** A new link replaces the booking's earlier pending ones (they are cancelled). */
  async create(actor: AuthUser, dto: CreatePaymentLinkDto, scope?: BranchScope, now = new Date()): Promise<PaymentLinkDto> {
    this.requireGateway();
    if (!dto.bookingId === !dto.orderId) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'bookingId', errors: ['exactlyOneOfBookingIdOrOrderId'] }] });
    }
    const id = dto.orderId ? await this.createForOrder(actor, dto, scope, now) : await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${dto.bookingId!} FOR UPDATE`;
      const booking = await tx.booking.findUnique({ where: { id: dto.bookingId! } });
      if (!booking) throw new AppException(ErrorCode.BOOKING_NOT_FOUND, HttpStatus.NOT_FOUND);
      assertInScope(scope, booking.branchId);
      if (!PAYABLE_BOOKING_STATUSES.includes(booking.status)) throw new AppException(ErrorCode.BOOKING_NOT_PAYABLE, HttpStatus.CONFLICT);
      const open = await this.open(tx, booking);
      const amount = dto.amount !== undefined ? moneyFromApi(dto.amount) : open;
      if (open.lte(0)) throw new AppException(ErrorCode.BOOKING_NOT_PAYABLE, HttpStatus.CONFLICT, { reason: 'NOTHING_OUTSTANDING' });
      if (amount.gt(open)) throw new AppException(ErrorCode.PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING, HttpStatus.CONFLICT, { outstanding: moneyToApi(open) });
      await tx.paymentLink.updateMany({ where: { bookingId: booking.id, status: 'PENDING' }, data: { status: 'CANCELLED' } });
      const link = await tx.paymentLink.create({
        data: {
          token: randomBytes(12).toString('base64url'), bookingId: booking.id, amount,
          expiresAt: new Date(now.getTime() + (dto.expiresInHours ?? DEFAULT_HOURS) * 3600_000), createdByUserId: actor.id,
        },
      });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'PAYMENT_LINK_CREATED', entityType: 'PAYMENT_LINK', entityId: link.id, after: { bookingId: booking.id, amount: moneyToApi(amount) } });
      return link.id;
    });
    return (await this.toDtos([await this.prisma.paymentLink.findUniqueOrThrow({ where: { id } })], now))[0]!;
  }

  async list(q: PaymentLinkQueryDto, scope?: BranchScope, now = new Date()): Promise<{ rows: PaymentLinkDto[]; total: number }> {
    const where = await this.where(q, scope, now);
    const [rows, total] = await Promise.all([
      this.prisma.paymentLink.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...pageArgs(q) }),
      this.prisma.paymentLink.count({ where }),
    ]);
    return { rows: await this.toDtos(rows, now), total };
  }

  /** Counts per state, for the page's tabs. */
  async counts(scope?: BranchScope, now = new Date()): Promise<Record<PaymentLinkState, number>> {
    const states: PaymentLinkState[] = ['PENDING', 'PAID', 'EXPIRED', 'CANCELLED'];
    const n = await Promise.all(states.map((status) => this.where({ status }, scope, now).then((where) => this.prisma.paymentLink.count({ where }))));
    return Object.fromEntries(states.map((s, i) => [s, n[i]])) as Record<PaymentLinkState, number>;
  }

  private async where(q: Pick<PaymentLinkQueryDto, 'status' | 'bookingId'>, scope: BranchScope | undefined, now: Date): Promise<Prisma.PaymentLinkWhereInput> {
    const state: Prisma.PaymentLinkWhereInput =
      q.status === 'PENDING' ? { status: 'PENDING', expiresAt: { gt: now } }
        : q.status === 'EXPIRED' ? { status: 'PENDING', expiresAt: { lte: now } }
          : q.status ? { status: q.status } : {};
    // Branch-scoped admin: only links of bookings in her branches.
    const inScope = scope && scope !== 'ALL'
      ? (await this.prisma.booking.findMany({ where: { branchId: { in: [...scope] }, ...(q.bookingId ? { id: q.bookingId } : {}) }, select: { id: true } })).map((b) => b.id)
      : null;
    return { ...state, ...(inScope ? { bookingId: { in: inScope } } : q.bookingId ? { bookingId: q.bookingId } : {}) };
  }

  async cancel(actor: AuthUser, id: string, scope?: BranchScope, now = new Date()): Promise<PaymentLinkDto> {
    await this.prisma.$transaction(async (tx) => {
      const link = await tx.paymentLink.findUnique({ where: { id } });
      if (!link) throw notFound();
      const booking = await tx.booking.findUnique({ where: { id: link.bookingId }, select: { branchId: true } });
      assertInScope(scope, booking?.branchId);
      if (link.status !== 'PENDING') throw unavailable(linkState(link, now));
      await tx.paymentLink.update({ where: { id }, data: { status: 'CANCELLED' } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'PAYMENT_LINK_CANCELLED', entityType: 'PAYMENT_LINK', entityId: id });
    });
    return (await this.toDtos([await this.prisma.paymentLink.findUniqueOrThrow({ where: { id } })], now))[0]!;
  }

  // ───────────── Public (the customer, by token) ─────────────

  async publicView(token: string, now = new Date()): Promise<PublicPaymentLinkDto> {
    const link = await this.prisma.paymentLink.findUnique({ where: { token } });
    if (!link) throw notFound();
    const booking = await this.prisma.booking.findUniqueOrThrow({ where: { id: link.bookingId } });
    const customer = await this.prisma.user.findUnique({ where: { id: booking.customerId }, select: { name: true } });
    return {
      amount: moneyToApi(link.amount), status: linkState(link, now), expiresAt: link.expiresAt.toISOString(),
      serviceNameAr: link.orderId ? await this.orderTitle(link.orderId) : booking.serviceNameAr, date: fromDbDate(booking.date), startTime: booking.startTime,
      customerFirstName: (customer?.name ?? '').trim().split(/\s+/)[0] ?? '',
    };
  }

  /** "طلب #1005: A + B + C" for the pay page and the gateway description. */
  private async orderTitle(orderId: string): Promise<string> {
    const o = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { number: true, bookings: { select: { serviceNameAr: true, status: true }, orderBy: { startsAt: 'asc' } } } });
    const names = o.bookings.filter((b) => PAYABLE_BOOKING_STATUSES.includes(b.status)).map((b) => b.serviceNameAr);
    return `طلب #${o.number + 1000}: ${names.join(' + ')}`;
  }

  /** Starts a gateway charge for the link and returns the gateway's payment page. */
  async checkout(token: string, now = new Date()): Promise<{ redirectUrl: string }> {
    const gateway = this.requireGateway();
    const link = await this.prisma.paymentLink.findUnique({ where: { token } });
    if (!link) throw notFound();
    const state = linkState(link, now);
    if (state !== 'PENDING') throw unavailable(state);
    const booking = await this.prisma.booking.findUniqueOrThrow({ where: { id: link.bookingId } });
    if (link.orderId) {
      const open = (await this.orderOpen(this.prisma, link.orderId)).reduce((s, v) => s.add(v.open), new Prisma.Decimal(0));
      if (link.amount.gt(open)) throw unavailable('BOOKING_CHANGED');
    } else if (!PAYABLE_BOOKING_STATUSES.includes(booking.status) || link.amount.gt(await this.open(this.prisma, booking))) throw unavailable('BOOKING_CHANGED');
    const customer = await this.prisma.user.findUnique({ where: { id: booking.customerId }, select: { name: true, phone: true, email: true } });
    try {
      const charge = await gateway.createCharge({
        amount: moneyToApi(link.amount), linkId: link.id, bookingId: booking.id, description: link.orderId ? await this.orderTitle(link.orderId) : booking.serviceNameAr,
        customer: { name: customer?.name ?? '', phone: customer?.phone ?? null, email: customer?.email ?? null },
        returnUrl: `${this.siteUrl()}/pay/${link.token}/return`,
        webhookUrl: `${this.apiUrl()}/api/v1/webhooks/${gateway.name}`,
      });
      await this.prisma.paymentLink.update({ where: { id: link.id }, data: { lastChargeId: charge.chargeId } });
      return { redirectUrl: charge.redirectUrl };
    } catch (e) {
      if (e instanceof AppException) throw e;
      this.logger.error(`Gateway charge failed for link ${link.id}: ${(e as Error).message}`);
      throw new AppException(ErrorCode.PAYMENT_GATEWAY_ERROR, HttpStatus.BAD_GATEWAY);
    }
  }

  /** After the redirect: asks the gateway about the charge and records the payment if it is paid. */
  async confirmByToken(token: string, chargeId: string, now = new Date()): Promise<PublicPaymentLinkDto> {
    const link = await this.prisma.paymentLink.findUnique({ where: { token } });
    if (!link) throw notFound();
    const paid = await this.settle(link.id, chargeId, now);
    if (!paid) throw new AppException(ErrorCode.PAYMENT_NOT_COMPLETED, HttpStatus.CONFLICT);
    return this.publicView(token, now);
  }

  /** Webhook: the body only says which charge; its state comes from the gateway itself. */
  async onWebhook(chargeId: string, now = new Date()): Promise<void> {
    if (!this.gateway || typeof chargeId !== 'string' || chargeId.length > 100) return;
    const charge = await this.gateway.getCharge(chargeId).catch(() => null);
    if (!charge?.reference) return;
    await this.settle(charge.reference, chargeId, now).catch((e) => this.logger.warn(`Webhook ${chargeId}: ${(e as Error).message}`));
  }

  /**
   * Idempotent: true when the link is paid (now or before). The charge must be CAPTURED, in SAR, for this link's
   * exact amount and carry this link as its reference. A charge paid after the booking was settled some other way is
   * kept as a PENDING online payment for the team to review (it never overpays the booking silently).
   */
  async settle(linkId: string, chargeId: string, now = new Date()): Promise<boolean> {
    const gateway = this.requireGateway();
    const charge = await gateway.getCharge(chargeId).catch((e: unknown) => {
      if (e instanceof GatewayError) throw new AppException(ErrorCode.PAYMENT_GATEWAY_ERROR, HttpStatus.BAD_GATEWAY);
      throw e;
    });
    const event = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM payment_links WHERE id = ${linkId} FOR UPDATE`;
      const link = await tx.paymentLink.findUnique({ where: { id: linkId } });
      if (!link) throw notFound();
      if (link.status === 'PAID') return link.paidChargeId === chargeId ? 'already' : null;
      if (!charge || charge.reference !== link.id || charge.status !== 'CAPTURED' || charge.currency !== 'SAR' || !moneyFromApi(charge.amount).equals(link.amount)) return null;
      if (link.orderId) return this.settleOrder(tx, link, chargeId, now);
      await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${link.bookingId} FOR UPDATE`;
      const booking = await tx.booking.findUniqueOrThrow({ where: { id: link.bookingId } });
      const fits = PAYABLE_BOOKING_STATUSES.includes(booking.status) && link.amount.lte(await this.open(tx, booking));
      const payment = await tx.payment.create({
        data: {
          bookingId: booking.id, customerId: booking.customerId, method: 'ONLINE', amount: link.amount, reference: chargeId,
          status: fits ? 'CONFIRMED' : 'PENDING', reviewedAt: fits ? now : null,
        },
      });
      await tx.paymentLink.update({ where: { id: link.id }, data: { status: 'PAID', paidChargeId: chargeId, paymentId: payment.id, paidAt: now } });
      if (fits) {
        const confirmed = sumAmounts(await tx.payment.findMany({ where: { bookingId: booking.id, status: 'CONFIRMED' } }));
        await tx.booking.update({ where: { id: booking.id }, data: { paidAmount: confirmed, paymentStatus: bookingPaymentStatus(booking.totalPayable, confirmed) } });
        await creditLoyaltyIfEarned(tx, this.audit, booking.id, link.createdByUserId);
        await earnCommissionIfEligible(tx, this.audit, booking.id, link.createdByUserId);
      }
      await this.audit.record(tx, {
        actorUserId: null, action: 'PAYMENT_LINK_PAID', entityType: 'PAYMENT_LINK', entityId: link.id,
        after: { bookingId: booking.id, paymentId: payment.id, chargeId, amount: moneyToApi(link.amount), needsReview: !fits },
      });
      const ev: CustomerEvent = {
        kind: 'PAYMENT_CONFIRMED', customerId: booking.customerId, bookingId: booking.id, paymentId: payment.id, serviceNameAr: booking.serviceNameAr,
        date: fromDbDate(booking.date), startTime: booking.startTime, amount: moneyToApi(link.amount),
      } as CustomerEvent;
      if (fits) await this.notifier?.record(tx, ev);
      return fits ? ev : 'review';
    });
    if (event && typeof event === 'object') await this.notifier?.email(event);
    return event !== null;
  }

  /**
   * Order link paid: split oldest visit first into one CONFIRMED online payment per visit. If the order no longer owes
   * the whole amount, one PENDING payment on the link's visit is kept for the team to review (never overpays).
   */
  private async settleOrder(tx: Tx, link: PaymentLink, chargeId: string, now: Date): Promise<CustomerEvent | 'review'> {
    await this.lockOrder(tx, link.orderId!);
    const visits = await this.orderOpen(tx, link.orderId!);
    const open = visits.reduce((s, v) => s.add(v.open), new Prisma.Decimal(0));
    const fits = link.amount.lte(open);
    const created: { bookingId: string; paymentId: string; amount: Prisma.Decimal }[] = [];
    if (fits) {
      let left = link.amount;
      for (const v of visits) {
        if (left.lte(0)) break;
        if (v.open.lte(0)) continue;
        const share = Prisma.Decimal.min(left, v.open);
        const p = await tx.payment.create({
          data: { bookingId: v.booking.id, customerId: v.booking.customerId, orderId: link.orderId, method: 'ONLINE', amount: share, reference: chargeId, status: 'CONFIRMED', reviewedAt: now },
        });
        const confirmed = sumAmounts(await tx.payment.findMany({ where: { bookingId: v.booking.id, status: 'CONFIRMED' } }));
        await tx.booking.update({ where: { id: v.booking.id }, data: { paidAmount: confirmed, paymentStatus: bookingPaymentStatus(v.booking.totalPayable, confirmed) } });
        await creditLoyaltyIfEarned(tx, this.audit, v.booking.id, link.createdByUserId);
        await earnCommissionIfEligible(tx, this.audit, v.booking.id, link.createdByUserId);
        created.push({ bookingId: v.booking.id, paymentId: p.id, amount: share });
        left = left.sub(share);
      }
    } else {
      const b = await tx.booking.findUniqueOrThrow({ where: { id: link.bookingId } });
      const p = await tx.payment.create({
        data: { bookingId: b.id, customerId: b.customerId, orderId: link.orderId, method: 'ONLINE', amount: link.amount, reference: chargeId, status: 'PENDING' },
      });
      created.push({ bookingId: b.id, paymentId: p.id, amount: link.amount });
    }
    await tx.paymentLink.update({ where: { id: link.id }, data: { status: 'PAID', paidChargeId: chargeId, paymentId: created[0]!.paymentId, paidAt: now } });
    await this.audit.record(tx, {
      actorUserId: null, action: 'PAYMENT_LINK_PAID', entityType: 'PAYMENT_LINK', entityId: link.id,
      after: { orderId: link.orderId, chargeId, amount: moneyToApi(link.amount), needsReview: !fits, shares: created.map((c) => ({ bookingId: c.bookingId, paymentId: c.paymentId, amount: moneyToApi(c.amount) })) },
    });
    if (!fits) return 'review';
    const first = visits.find((v) => v.booking.id === created[0]!.bookingId)!.booking;
    const ev = {
      kind: 'PAYMENT_CONFIRMED', customerId: first.customerId, bookingId: first.id, paymentId: created[0]!.paymentId, serviceNameAr: first.serviceNameAr,
      date: fromDbDate(first.date), startTime: first.startTime, amount: moneyToApi(link.amount),
    } as CustomerEvent;
    await this.notifier?.record(tx, ev);
    return ev;
  }

  private async toDtos(rows: PaymentLink[], now: Date): Promise<PaymentLinkDto[]> {
    const bookings = await this.prisma.booking.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.bookingId))] } }, select: { id: true, customerId: true, serviceNameAr: true } });
    const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(bookings.map((b) => b.customerId))] } }, select: { id: true, name: true, phone: true } });
    const site = this.siteUrl();
    return rows.map((l) => {
      const b = bookings.find((x) => x.id === l.bookingId);
      const u = users.find((x) => x.id === b?.customerId);
      return {
        id: l.id, token: l.token, url: `${site}/pay/${l.token}`, bookingId: l.bookingId, amount: moneyToApi(l.amount), status: linkState(l, now),
        expiresAt: l.expiresAt.toISOString(), paidAt: l.paidAt?.toISOString() ?? null, createdAt: l.createdAt.toISOString(),
        customer: u ? { name: u.name ?? '', phone: u.phone ?? null } : null, serviceNameAr: b?.serviceNameAr ?? '', orderId: l.orderId,
      };
    });
  }
}

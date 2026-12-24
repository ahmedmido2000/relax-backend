import { HttpStatus, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyToApi } from '../common/money.js';
import type { GatewayRefund } from '../generated/prisma/client.js';
import { CustomerNotifier, type CustomerEvent, type RefundDestination } from '../notifications/customer-notifier.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { assertInScope, type BranchScope } from '../rbac/access.js';
import { fromDbDate } from '../staff/staff-rules.js';
import { PAYMENT_GATEWAY, TABBY_GATEWAY, type GatewayRefundResult, type PaymentGateway } from './payment-gateway.js';

/** A claimed refund is not picked up again for this long, so two runs never send it at the same moment. */
const CLAIM_MS = 5 * 60_000;
/** Told to the team after this many unfinished attempts (it keeps being retried). */
const ALERT_AFTER = 5;
const BATCH = 50;
const nextTry = (attempts: number, now: Date) => new Date(now.getTime() + Math.min(attempts * 10, 360) * 60_000);

/**
 * Sends the refunds of cancelled bookings to the card gateway or Tabby. The rows are written by the cancelling
 * transaction, so nothing is lost if this never runs: the jobs pick up whatever is still PENDING.
 */
@Injectable()
export class GatewayRefundsService {
  private readonly logger = new Logger(GatewayRefundsService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway | null,
    @Inject(TABBY_GATEWAY) private readonly tabby: PaymentGateway | null,
    @Optional() private readonly notifier?: CustomerNotifier,
  ) {}

  /** After the cancellation committed. Never throws: the cancellation is done, and the jobs retry. */
  async processBooking(bookingId: string, now = new Date()): Promise<void> {
    try {
      const rows = await this.prisma.gatewayRefund.findMany({ where: { bookingId, status: 'PENDING' }, select: { id: true } });
      for (const { id } of rows) await this.process(id, now);
    } catch (e) {
      this.logger.error(`Refund of booking ${bookingId}: ${(e as Error).message}`);
    }
  }

  /** Jobs: everything unfinished and due. Returns how many finished. */
  async runDue(now = new Date()): Promise<number> {
    const due = await this.prisma.gatewayRefund.findMany({
      where: { status: 'PENDING', nextAttemptAt: { lte: now } }, orderBy: { nextAttemptAt: 'asc' }, take: BATCH, select: { id: true },
    });
    let done = 0;
    for (const { id } of due) {
      try {
        if (await this.process(id, now)) done++;
      } catch (e) {
        this.logger.error(`Refund ${id}: ${(e as Error).message}`);
      }
    }
    return done;
  }

  /** Webhook: the body only names the refund; its state is read from the provider. */
  async onWebhook(providerRefundId: string, now = new Date()): Promise<void> {
    const row = await this.prisma.gatewayRefund.findUnique({ where: { providerRefundId } });
    const gateway = row && this.gatewayOf(row);
    if (row?.status !== 'PENDING' || !gateway?.getRefund) return;
    try {
      await this.apply(row, await gateway.getRefund(providerRefundId), now);
    } catch (e) {
      this.logger.warn(`Refund webhook ${providerRefundId}: ${(e as Error).message}`);
    }
  }

  private gatewayOf(row: Pick<GatewayRefund, 'method'>): PaymentGateway | null {
    return row.method === 'TABBY' ? this.tabby : this.gateway;
  }

  /** True when the refund finished in this call. */
  private async process(id: string, now: Date): Promise<boolean> {
    const claimed = await this.prisma.gatewayRefund.updateMany({
      where: { id, status: 'PENDING', nextAttemptAt: { lte: now } },
      data: { nextAttemptAt: new Date(now.getTime() + CLAIM_MS), attempts: { increment: 1 } },
    });
    if (claimed.count !== 1) return false;
    const row = await this.prisma.gatewayRefund.findUniqueOrThrow({ where: { id } });
    let result: GatewayRefundResult;
    try {
      const gateway = this.gatewayOf(row);
      if (!gateway) throw new Error('payment gateway is not configured');
      const api = (this.config.get<string>('API_BASE_URL')?.trim() || `http://localhost:${this.config.get<string>('PORT') ?? 4000}`).replace(/\/+$/, '');
      result = row.providerRefundId && gateway.getRefund
        ? await gateway.getRefund(row.providerRefundId)
        : await gateway.refund({ chargeId: row.chargeId, amount: moneyToApi(row.amount), key: `${row.id}-${row.round}`, webhookUrl: `${api}/api/v1/webhooks/tap` });
    } catch (e) {
      // Unknown outcome: stays PENDING and is sent again with the same key.
      const message = (e as Error).message;
      this.logger.error(`Refund ${id} (attempt ${row.attempts}): ${message}`);
      await this.prisma.gatewayRefund.updateMany({ where: { id, status: 'PENDING' }, data: { nextAttemptAt: nextTry(row.attempts, now), lastError: message.slice(0, 300) } });
      if (row.attempts === ALERT_AFTER) await this.alertTeam(row, 'لم يكتمل بعد، وما زلنا نعيد المحاولة');
      return false;
    }
    return this.apply(row, result, now);
  }

  /** Writes the provider's answer once (conditional on PENDING), then tells the customer or the team. */
  private async apply(row: GatewayRefund, r: GatewayRefundResult, now: Date): Promise<boolean> {
    if (r.status === 'PENDING') {
      await this.prisma.gatewayRefund.updateMany({
        where: { id: row.id, status: 'PENDING' }, data: { providerRefundId: r.refundId, nextAttemptAt: nextTry(row.attempts, now), lastError: null },
      });
      return false;
    }
    if (r.status === 'FAILED') {
      const reason = (r.reason ?? 'refused').slice(0, 300);
      const changed = await this.prisma.$transaction(async (tx) => {
        const n = await tx.gatewayRefund.updateMany({ where: { id: row.id, status: 'PENDING' }, data: { status: 'FAILED', providerRefundId: r.refundId, lastError: reason } });
        if (n.count !== 1) return false;
        await this.audit.record(tx, { actorUserId: null, action: 'BOOKING_REFUND_FAILED', entityType: 'BOOKING', entityId: row.bookingId, after: { amount: moneyToApi(row.amount), method: row.method, reason } });
        return true;
      });
      if (changed) await this.alertTeam(row, 'رفضته جهة الدفع. أعد المحاولة أو حوّل المبلغ إلى محفظة العميلة من صفحة الاستردادات');
      return changed;
    }
    const event = await this.prisma.$transaction(async (tx) => {
      const n = await tx.gatewayRefund.updateMany({
        where: { id: row.id, status: 'PENDING' }, data: { status: 'SUCCEEDED', providerRefundId: r.refundId ?? row.providerRefundId, completedAt: now, lastError: null },
      });
      if (n.count !== 1) return null;
      await this.audit.record(tx, { actorUserId: null, action: 'BOOKING_REFUNDED_ONLINE', entityType: 'BOOKING', entityId: row.bookingId, after: { amount: moneyToApi(row.amount), method: row.method, refundId: r.refundId } });
      const ev = await this.eventOf(tx, row, row.method as RefundDestination);
      await this.notifier?.record(tx, ev);
      return ev;
    });
    if (event) await this.notifier?.email(event);
    return event !== null;
  }

  private async eventOf(db: Pick<PrismaService, 'booking'>, row: GatewayRefund, refundTo: RefundDestination): Promise<CustomerEvent> {
    const b = await db.booking.findUniqueOrThrow({ where: { id: row.bookingId } });
    return {
      kind: 'PAYMENT_REFUNDED', customerId: row.customerId, bookingId: b.id, paymentId: row.paymentId, serviceNameAr: b.serviceNameAr,
      date: fromDbDate(b.date), startTime: b.startTime, amount: moneyToApi(row.amount), refundTo,
    };
  }

  private async alertTeam(row: GatewayRefund, what: string): Promise<void> {
    const admins = await this.prisma.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } });
    if (!admins.length) return;
    await this.prisma.notification.createMany({
      data: admins.map((a) => ({
        userId: a.id, type: 'REFUND_NEEDS_ATTENTION', titleAr: 'استرجاع مبلغ يحتاج إلى متابعة',
        bodyAr: `استرجاع ${moneyToApi(row.amount)} ر.س عبر ${row.method === 'TABBY' ? 'تابي' : 'البطاقة'} لحجز ملغي: ${what}.`,
        // No bookingId: the order log lists every notice with the visit's id as sent to the customer.
        data: { refundId: row.id },
      })),
    });
  }

  private async scoped(id: string, scope?: BranchScope): Promise<GatewayRefund> {
    const row = await this.prisma.gatewayRefund.findUnique({ where: { id }, include: { booking: { select: { branchId: true } } } });
    if (!row) throw new AppException(ErrorCode.REFUND_NOT_FOUND, HttpStatus.NOT_FOUND);
    assertInScope(scope, row.booking.branchId);
    return row;
  }
  private invalid(status: string) {
    return new AppException(ErrorCode.REFUND_INVALID_STATE, HttpStatus.CONFLICT, { status });
  }

  /**
   * Team: try now. A refused refund gets a new key (the provider would answer the old one with the same refusal); an
   * unfinished one keeps its key, so it can never be paid twice.
   */
  async retry(actor: AuthUser, id: string, scope?: BranchScope, now = new Date()): Promise<{ status: string }> {
    const row = await this.scoped(id, scope);
    if (row.status === 'FAILED') {
      await this.prisma.$transaction(async (tx) => {
        const n = await tx.gatewayRefund.updateMany({
          where: { id, status: 'FAILED', round: row.round }, data: { status: 'PENDING', round: { increment: 1 }, providerRefundId: null, attempts: 0, nextAttemptAt: now },
        });
        if (n.count !== 1) throw this.invalid('CHANGED');
        await this.audit.record(tx, { actorUserId: actor.id, action: 'BOOKING_REFUND_RETRIED', entityType: 'BOOKING', entityId: row.bookingId, after: { amount: moneyToApi(row.amount), method: row.method } });
      });
    } else if (row.status === 'PENDING') {
      // Only once its last attempt is over (lastError set, or the provider is processing it): not while one is running.
      if (row.nextAttemptAt > now && (row.lastError || row.providerRefundId)) {
        await this.prisma.gatewayRefund.updateMany({ where: { id, status: 'PENDING', nextAttemptAt: row.nextAttemptAt }, data: { nextAttemptAt: now } });
      }
    } else throw this.invalid(row.status);
    await this.process(id, now);
    return { status: (await this.prisma.gatewayRefund.findUniqueOrThrow({ where: { id }, select: { status: true } })).status };
  }

  /** Team: a refund the provider refused is credited to the customer's wallet instead, once. */
  async toWallet(actor: AuthUser, id: string, scope?: BranchScope, now = new Date()): Promise<{ status: string }> {
    const row = await this.scoped(id, scope);
    if (row.status !== 'FAILED') throw this.invalid(row.status);
    const event = await this.prisma.$transaction(async (tx) => {
      const n = await tx.gatewayRefund.updateMany({ where: { id, status: 'FAILED' }, data: { status: 'TO_WALLET', completedAt: now } });
      if (n.count !== 1) throw this.invalid('CHANGED');
      // No bookingId: that link is unique and may be taken by the booking's cash part. The refund row holds the booking.
      await tx.walletTransaction.create({
        data: { customerId: row.customerId, type: 'CREDIT_REFUND', amount: row.amount, reason: 'online refund refused, credited to the wallet', createdByUserId: actor.id },
      });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'BOOKING_REFUND_TO_WALLET', entityType: 'BOOKING', entityId: row.bookingId, after: { amount: moneyToApi(row.amount), method: row.method } });
      const ev = await this.eventOf(tx, row, 'WALLET');
      await this.notifier?.record(tx, ev);
      return ev;
    });
    await this.notifier?.email(event);
    return { status: 'TO_WALLET' };
  }
}

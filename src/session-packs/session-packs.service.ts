import { HttpStatus, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyFromApi, moneyToApi } from '../common/money.js';
import { earnCommissionIfEligible } from '../commissions/commission-earning.js';
import { Prisma, type SessionPack, type SessionPlan } from '../generated/prisma/client.js';
import { creditLoyaltyIfEarned } from '../loyalty/loyalty-earning.js';
import { bookingPaymentStatus } from '../payments/payment-rules.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { bookingNumbers, bookingReference } from '../bookings/booking-number.js';
import { assertInScope, branchScope, type BranchScope } from '../rbac/access.js';

export interface SessionPlanDto { id: string; nameAr: string; serviceId: string; serviceNameAr: string | null; sessions: number; price: number; validityDays: number; active: boolean; perSession: number }
export interface SessionPackDto {
  id: string; customerId: string; customerName: string | null; planId: string; serviceId: string; nameAr: string;
  sessionsTotal: number; sessionsUsed: number; remaining: number; price: number; paidMethod: string; reference: string | null;
  expiresAt: string; expired: boolean; cancelledAt: string | null; createdAt: string;
  uses: { bookingId: string; bookingRef: string; at: string; reversed: boolean }[];
}

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const err = (code: (typeof ErrorCode)[keyof typeof ErrorCode], status: HttpStatus, details?: Record<string, unknown>) => new AppException(code, status, details);

/** Prepaid session packs: sell N sessions of a service, then pay bookings of that service with a session. */
@Injectable()
export class SessionPacksService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  /** Plans are sold in every branch, so changing them needs access to all branches. */
  private assertAllBranches(actor: AuthUser): void {
    if (branchScope(actor.access, 'payments:confirm') !== 'ALL') throw err(ErrorCode.BRANCH_SCOPE_FORBIDDEN, HttpStatus.FORBIDDEN);
  }

  /** A pack has no branch: a branch-scoped caller sees packs she sold and packs of customers with a booking in her branches. */
  private async packInScopeWhere(actor: AuthUser | undefined, permission: 'payments:read' | 'payments:confirm'): Promise<Prisma.SessionPackWhereInput> {
    const scope = branchScope(actor?.access, permission);
    if (scope === 'ALL') return {};
    const customers = await this.prisma.booking.findMany({ where: { branchId: { in: [...scope] } }, distinct: ['customerId'], select: { customerId: true } });
    return { OR: [{ soldByUserId: actor!.id }, { customerId: { in: customers.map((c) => c.customerId) } }] };
  }

  // ───── Plans ─────

  async plans(): Promise<SessionPlanDto[]> {
    const rows = await this.prisma.sessionPlan.findMany({ orderBy: [{ active: 'desc' }, { createdAt: 'desc' }], include: { service: { select: { nameAr: true } } } });
    return rows.map((r) => this.planDto(r, r.service.nameAr));
  }

  private planDto(r: SessionPlan, serviceNameAr: string | null): SessionPlanDto {
    return {
      id: r.id, nameAr: r.nameAr, serviceId: r.serviceId, serviceNameAr, sessions: r.sessions, price: moneyToApi(r.price),
      validityDays: r.validityDays, active: r.active, perSession: moneyToApi(r.price.div(r.sessions).toDecimalPlaces(2)),
    };
  }

  async createPlan(actor: AuthUser, dto: { nameAr: string; serviceId: string; sessions: number; price: number; validityDays: number }): Promise<SessionPlanDto> {
    this.assertAllBranches(actor);
    const service = await this.prisma.service.findUnique({ where: { id: dto.serviceId }, select: { nameAr: true } });
    if (!service) throw err(ErrorCode.SERVICE_NOT_FOUND, HttpStatus.NOT_FOUND);
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await tx.sessionPlan.create({ data: { nameAr: dto.nameAr, serviceId: dto.serviceId, sessions: dto.sessions, price: moneyFromApi(dto.price), validityDays: dto.validityDays } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'SESSION_PLAN_CREATED', entityType: 'SESSION_PACK', entityId: r.id, after: dto });
      return r;
    });
    return this.planDto(row, service.nameAr);
  }

  /** Price, sessions and validity apply to future sales only (sold packs keep their snapshot). */
  async updatePlan(actor: AuthUser, id: string, dto: { nameAr?: string; sessions?: number; price?: number; validityDays?: number; active?: boolean }): Promise<SessionPlanDto> {
    this.assertAllBranches(actor);
    const row = await this.prisma.$transaction(async (tx) => {
      const before = await tx.sessionPlan.findUnique({ where: { id } });
      if (!before) throw err(ErrorCode.SESSION_PLAN_NOT_FOUND, HttpStatus.NOT_FOUND);
      const r = await tx.sessionPlan.update({ where: { id }, data: { ...dto, price: dto.price === undefined ? undefined : moneyFromApi(dto.price) }, include: { service: { select: { nameAr: true } } } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'SESSION_PLAN_UPDATED', entityType: 'SESSION_PACK', entityId: id, after: dto });
      return r;
    });
    return this.planDto(row, row.service.nameAr);
  }

  // ───── Packs ─────

  async packs(q: { customerId?: string }, now = new Date(), actor?: AuthUser): Promise<SessionPackDto[]> {
    const rows = await this.prisma.sessionPack.findMany({
      where: { customerId: q.customerId, ...(await this.packInScopeWhere(actor, 'payments:read')) }, orderBy: { createdAt: 'desc' }, take: 300,
      include: { customer: { select: { name: true } }, uses: { orderBy: { createdAt: 'asc' } } },
    });
    const numbers = await bookingNumbers(this.prisma, rows.flatMap((r) => r.uses.map((u) => u.bookingId)));
    return rows.map((r) => this.packDto(r, r.customer.name, r.uses, now, numbers));
  }

  private packDto(r: SessionPack, customerName: string | null, uses: { bookingId: string; createdAt: Date; reversedAt: Date | null }[], now: Date, numbers: Map<string, number>): SessionPackDto {
    return {
      id: r.id, customerId: r.customerId, customerName, planId: r.planId, serviceId: r.serviceId, nameAr: r.nameAr,
      sessionsTotal: r.sessionsTotal, sessionsUsed: r.sessionsUsed, remaining: r.sessionsTotal - r.sessionsUsed, price: moneyToApi(r.price),
      paidMethod: r.paidMethod, reference: r.reference, expiresAt: r.expiresAt.toISOString(), expired: r.expiresAt <= now,
      cancelledAt: r.cancelledAt?.toISOString() ?? null, createdAt: r.createdAt.toISOString(),
      uses: uses.map((u) => ({ bookingId: u.bookingId, bookingRef: bookingReference(u.bookingId, numbers), at: u.createdAt.toISOString(), reversed: u.reversedAt !== null })),
    };
  }

  private async one(id: string, now = new Date()): Promise<SessionPackDto> {
    const r = await this.prisma.sessionPack.findUnique({ where: { id }, include: { customer: { select: { name: true } }, uses: { orderBy: { createdAt: 'asc' } } } });
    if (!r) throw err(ErrorCode.SESSION_PACK_NOT_FOUND, HttpStatus.NOT_FOUND);
    return this.packDto(r, r.customer.name, r.uses, now, await bookingNumbers(this.prisma, r.uses.map((u) => u.bookingId)));
  }

  /** Sells a plan to a customer; the payment for the pack itself is taken outside (cash, card terminal, transfer). */
  async sell(actor: AuthUser, dto: { customerId: string; planId: string; paidMethod: 'CASH' | 'CARD' | 'BANK_TRANSFER'; reference?: string }, now = new Date()): Promise<SessionPackDto> {
    const [plan, customer] = await Promise.all([
      this.prisma.sessionPlan.findUnique({ where: { id: dto.planId } }),
      this.prisma.user.findUnique({ where: { id: dto.customerId }, select: { role: true } }),
    ]);
    if (!plan || !plan.active) throw err(ErrorCode.SESSION_PLAN_NOT_FOUND, HttpStatus.NOT_FOUND);
    if (!customer || customer.role !== 'CLIENT') throw err(ErrorCode.CUSTOMER_NOT_FOUND, HttpStatus.NOT_FOUND);
    const id = await this.prisma.$transaction(async (tx) => {
      const r = await tx.sessionPack.create({
        data: {
          customerId: dto.customerId, planId: plan.id, serviceId: plan.serviceId, nameAr: plan.nameAr, sessionsTotal: plan.sessions, price: plan.price,
          paidMethod: dto.paidMethod, reference: dto.reference?.trim() || null, expiresAt: new Date(now.getTime() + plan.validityDays * 86_400_000), soldByUserId: actor.id,
        },
      });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'SESSION_PACK_SOLD', entityType: 'SESSION_PACK', entityId: r.id, after: { customerId: dto.customerId, planId: plan.id, price: moneyToApi(plan.price), paidMethod: dto.paidMethod } });
      return r.id;
    });
    return this.one(id, now);
  }

  /** Stops a pack (no more sessions can be used). Used sessions stay used; refunding the money is done outside. */
  async cancel(actor: AuthUser, id: string): Promise<SessionPackDto> {
    const pack = await this.prisma.sessionPack.findFirst({ where: { id, ...(await this.packInScopeWhere(actor, 'payments:confirm')) }, select: { id: true } });
    if (!pack) throw err(ErrorCode.SESSION_PACK_NOT_FOUND, HttpStatus.NOT_FOUND);
    await this.prisma.$transaction(async (tx) => {
      const changed = await tx.sessionPack.updateMany({ where: { id, cancelledAt: null }, data: { cancelledAt: new Date() } });
      if (changed.count !== 1) throw err(ErrorCode.SESSION_PACK_NOT_FOUND, HttpStatus.NOT_FOUND);
      await this.audit.record(tx, { actorUserId: actor.id, action: 'SESSION_PACK_CANCELLED', entityType: 'SESSION_PACK', entityId: id });
    });
    return this.one(id);
  }

  /** Active packs of the booking's customer that can pay it (same service, sessions left, not expired). */
  async usableFor(bookingId: string, now = new Date(), scope?: BranchScope): Promise<SessionPackDto[]> {
    const b = await this.prisma.booking.findUnique({ where: { id: bookingId }, select: { customerId: true, serviceId: true, packageId: true, branchId: true } });
    if (!b) throw err(ErrorCode.BOOKING_NOT_FOUND, HttpStatus.NOT_FOUND);
    assertInScope(scope, b.branchId);
    if (b.packageId) return [];
    return (await this.packs({ customerId: b.customerId }, now)).filter((p) => p.serviceId === b.serviceId && !p.cancelledAt && !p.expired && p.remaining > 0);
  }

  /**
   * Pays the booking's service part with one session: a CONFIRMED SESSION_PACK payment of min(service price after
   * discount, outstanding). Locks the booking then the pack. Restored automatically if the booking is cancelled.
   */
  async use(actor: AuthUser, packId: string, bookingId: string, now = new Date()): Promise<SessionPackDto> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM session_packs WHERE id = ${packId} FOR UPDATE`;
      const [b, pack] = await Promise.all([tx.booking.findUnique({ where: { id: bookingId } }), tx.sessionPack.findUnique({ where: { id: packId } })]);
      if (!b) throw err(ErrorCode.BOOKING_NOT_FOUND, HttpStatus.NOT_FOUND);
      assertInScope(branchScope(actor.access, 'payments:confirm'), b.branchId);
      if (!pack) throw err(ErrorCode.SESSION_PACK_NOT_FOUND, HttpStatus.NOT_FOUND);
      const why =
        pack.customerId !== b.customerId ? 'OTHER_CUSTOMER'
        : pack.serviceId !== b.serviceId || b.packageId ? 'OTHER_SERVICE'
        : pack.cancelledAt ? 'CANCELLED'
        : pack.expiresAt <= now ? 'EXPIRED'
        : pack.sessionsUsed >= pack.sessionsTotal ? 'NO_SESSIONS_LEFT'
        : ['CANCELLED', 'NO_SHOW'].includes(b.status) ? 'BOOKING_CLOSED'
        : null;
      if (why) throw err(ErrorCode.SESSION_PACK_NOT_USABLE, HttpStatus.CONFLICT, { reason: why });
      if (await tx.sessionPackUse.findFirst({ where: { bookingId, reversedAt: null } })) throw err(ErrorCode.SESSION_PACK_NOT_USABLE, HttpStatus.CONFLICT, { reason: 'ALREADY_USED' });
      const payments = await tx.payment.findMany({ where: { bookingId, status: { in: ['CONFIRMED', 'PENDING'] } }, select: { amount: true, status: true } });
      const confirmed = payments.filter((p) => p.status === 'CONFIRMED').reduce((s, p) => s.add(p.amount), D(0));
      const pending = payments.filter((p) => p.status === 'PENDING').reduce((s, p) => s.add(p.amount), D(0));
      const open = b.totalPayable.sub(confirmed).sub(pending);
      const servicePart = Prisma.Decimal.max(D(b.servicePrice).sub(b.discountAmount), D(0));
      const amount = Prisma.Decimal.min(servicePart, open);
      if (amount.lte(0)) throw err(ErrorCode.SESSION_PACK_NOT_USABLE, HttpStatus.CONFLICT, { reason: 'NOTHING_TO_PAY' });
      const payment = await tx.payment.create({
        data: { bookingId, customerId: b.customerId, method: 'SESSION_PACK', amount, reference: `PACK-${pack.id.slice(-6).toUpperCase()}`, status: 'CONFIRMED', reviewedAt: now, reviewedByUserId: actor.id },
      });
      await tx.sessionPackUse.create({ data: { packId, bookingId, paymentId: payment.id } });
      await tx.sessionPack.update({ where: { id: packId }, data: { sessionsUsed: { increment: 1 } } });
      const paid = confirmed.add(amount);
      await tx.booking.update({ where: { id: bookingId }, data: { paidAmount: paid, paymentStatus: bookingPaymentStatus(b.totalPayable, paid) } });
      await this.audit.record(tx, { actorUserId: actor.id, action: 'SESSION_PACK_USED', entityType: 'SESSION_PACK', entityId: packId, after: { bookingId, paymentId: payment.id, amount: moneyToApi(amount) } });
      await creditLoyaltyIfEarned(tx, this.audit, bookingId, actor.id);
      await earnCommissionIfEligible(tx, this.audit, bookingId, actor.id);
    });
    return this.one(packId, now);
  }
}

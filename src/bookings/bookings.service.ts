import { zoneFeeFor } from '../delivery-zones/delivery-zones.service.js';
import { randomInt } from 'node:crypto';
import { AccountService } from '../account/account.service.js';
import { pageArgs } from '../common/paging.js';
import type { AddressDto } from '../account/dto/account.dto.js';
import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { AdminNotifier } from '../notifications/admin-notifier.service.js';
import { CustomerNotifier, type CustomerEvent, type CustomerEventKind } from '../notifications/customer-notifier.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AuditService } from '../audit/audit.service.js';
import { ORDER_NUMBER_OFFSET, orderNumbers } from './booking-number.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { clockTime, toInstant } from '../availability/availability-engine.js';
import { AvailabilityService } from '../availability/availability.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyFromApi, moneyToApi } from '../common/money.js';
import { BOOKING_CANCELLED_PAYMENT_REASON, onlineMethodOf, refundAmount, refundCancelledBooking, splitRefund, type RefundResult } from './refund.js';
import { GatewayRefundsService } from '../payment-links/gateway-refunds.service.js';
import { Prisma, type Booking, type BookingAddon } from '../generated/prisma/client.js';
import type { BookingSource, BookingStatus } from '../generated/prisma/enums.js';
import { normalizeSaudiMobile, phoneSearchTerm } from '../account/dto/account.dto.js';
import { BookingSettingsService } from './booking-settings.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { calculateOrderPricing, type AutomaticDiscountDefinition, type PricingBreakdown } from '../pricing/pricing-engine.js';
import { bookingPaymentStatus } from '../payments/payment-rules.js';
import { creditLoyaltyIfEarned } from '../loyalty/loyalty-earning.js';
import { earnCommissionIfEligible } from '../commissions/commission-earning.js';
import { assertInScope, scopedBranchFilter, type BranchScope } from '../rbac/access.js';
import { assertCouponApplied, couponNotApplicable, loadAutomaticDiscounts, loadCoupon, type LoadedCoupon } from './booking-coupons.js';
import { fromDbDate, toDbDate, toMinutes } from '../staff/staff-rules.js';
import {
  ACTIVE_BOOKING_STATUSES,
  canCustomerCancel, canCustomerReschedule,
  checkAdminTransition,
  checkStaffTransition,
  customerCancellationFeePercent,
} from './booking-rules.js';
import type {
  AdminBookingDto,
  AdminBookingQueryDto,
  AdminCreateBookingDto,
  AdminMoveBookingDto,
  BookingQuoteDto,
  CreateBookingDto,
  BookingRefundDto, CancelPreviewDto, CustomerBookingDto,
  CustomerContactDto,
  StaffBookingDto,
  VisitAddressDto,
  BookingGiftDto,
} from './dto/booking.dto.js';

/** Default VAT (backend AGENTS.md: settings.vatRate, default 0.15) until the settings table exists. */
export const VAT_RATE = 0.15;

type Db = Prisma.TransactionClient | PrismaService;

/** Every visit is at the customer's home, so a customer's booking needs a saved address or one typed for the visit. */
export function assertVisitAddress(dto: Pick<CreateBookingDto, 'addressId' | 'visitAddress'>): void {
  if (!dto.addressId && !dto.visitAddress) throw new AppException(ErrorCode.ADDRESS_REQUIRED, HttpStatus.BAD_REQUEST);
}

/**
 * Batch 3b: a customer may hold at most this many active (PENDING or CONFIRMED) upcoming bookings, and never two
 * active bookings that overlap in time (even with different staff). Checked under a lock on the customer's row.
 */
export const MAX_ACTIVE_BOOKINGS_PER_CUSTOMER = 3;

/** Rejection reason recorded on pending payment requests when their booking is cancelled. */
export { BOOKING_CANCELLED_PAYMENT_REASON };
type BookingRow = Booking & { /** Number of its order; null for bookings made before orders. */ orderNumber: number | null; addons: BookingAddon[]; refunds: BookingRefundDto[]; /** Confirmed online payments, only while it can still be cancelled. */ onlinePaid: Prisma.Decimal[]; onlineTo: 'CARD' | 'TABBY'; sessionPaid: Prisma.Decimal };

/** Address typed for one visit, kept on the booking only. */
type VisitAddressSnapshot = Omit<AddressDto, 'id' | 'isDefault' | 'createdAt'>;

/** Dashboard: how an admin-entered booking differs from a site booking. */
export interface CreateOptions {
  source?: BookingSource;
  createdByUserId?: string;
  /** Only this specialist (must be free). */
  staffId?: string;
  confirm?: boolean;
  /** Dashboard only: service / package price (SAR, VAT-inclusive) set by the admin instead of the catalog price. */
  servicePrice?: number;
  /** Dashboard only: book opts.staffId at this time even if the schedule says she is not free. */
  overrideAvailability?: boolean;
  /**
   * Stage 8 (orders): run inside the caller's transaction (all bookings of one order commit or roll back together).
   * Emails are then not sent here: they are pushed to afterCommit for the caller to send once it has committed.
   */
  tx?: Prisma.TransactionClient;
  orderId?: string;
  afterCommit?: (() => Promise<void>)[];
}

/** 4 random digits (crypto), e.g. "0473". */
export function newCompletionCode(): string {
  return String(randomInt(0, 10_000)).padStart(4, '0');
}

/** Internal: the request key was already used; the caller returns the existing booking. */
class ReplayedRequest extends Error {}


/**
 * P4 bookings. Creation: P3 availability gives the candidate staff; then, in ONE transaction, each candidate's staff
 * row is locked (SELECT ... FOR UPDATE, in id order) and their active bookings on that date are re-checked before the
 * insert, so two concurrent requests for the same staff time run one after the other and the second one sees the
 * first booking. Prices are recalculated with the P1 engine from current catalog data; the client sends no amounts.
 */
@Injectable()
export class BookingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: AvailabilityService,
    private readonly audit: AuditService,
    /** P7: customer notifications (in-app inside the transaction, email after commit). Optional for unit tests. */
    @Optional() private readonly notifier?: CustomerNotifier,
    /** Site: saved addresses (optional for unit tests). */
    @Optional() private readonly account?: AccountService,
    /** New website booking alerts for the team (optional for unit tests). */
    @Optional() private readonly adminNotifier?: AdminNotifier,
    /** In-app notices to the assigned specialist (her portal). Optional for unit tests. */
    @Optional() private readonly staffNotifications?: NotificationsService,
    /** Dashboard booking options (customer choice of specialist). Optional for unit tests (choice off). */
    @Optional() private readonly bookingSettings?: BookingSettingsService,
    /** Sends refunds of online payments to the card gateway or Tabby. Optional for unit tests. */
    @Optional() private readonly gatewayRefunds?: GatewayRefundsService,
  ) {}

  /** Tells the specialist (if she has a portal account) about a change to one of her bookings, in the same transaction. */
  private async notifyStaff(tx: Prisma.TransactionClient, staffId: string | null, kind: StaffNoticeKind, b: Pick<Booking, 'id' | 'serviceNameAr' | 'date' | 'startTime'>): Promise<void> {
    if (!staffId || !this.staffNotifications) return;
    const staff = await tx.staff.findUnique({ where: { id: staffId }, select: { userId: true } });
    if (!staff?.userId) return;
    await this.staffNotifications.notify(tx, staff.userId, staffNotice(kind, b.id, b.serviceNameAr, fromDbDate(b.date), b.startTime));
  }

  /**
   * Strict branch daily limit (management decision 2026-12-17): the branch row is locked (after the customer and coupon
   * rows, before any staff row) and its active bookings that day are counted in this transaction, so two simultaneous
   * bookings at different specialists can never go past the limit. `excludeId` = the booking being moved.
   */
  private async assertBranchRoom(tx: Prisma.TransactionClient, branchId: string, date: string, excludeId?: string): Promise<void> {
    const rows = await tx.$queryRaw<{ max_daily_bookings: number | null }[]>`SELECT max_daily_bookings FROM branches WHERE id = ${branchId} FOR UPDATE`;
    const max = rows[0]?.max_daily_bookings;
    if (max == null) return;
    const taken = await tx.booking.count({
      where: { branchId, date: toDbDate(date), status: { in: [...ACTIVE_BOOKING_STATUSES] }, ...(excludeId ? { id: { not: excludeId } } : {}) },
    });
    if (taken >= max) throw slotUnavailable();
  }

  /** Moved booking: same specialist → "time changed"; another one → the old one loses it, the new one gets it. */
  private async staffMoveNotices(tx: Prisma.TransactionClient, before: Booking, newStaffId: string, after: Booking): Promise<void> {
    const timeChanged = before.startTime !== after.startTime || before.date.getTime() !== after.date.getTime();
    if (newStaffId === before.staffId) {
      if (timeChanged) await this.notifyStaff(tx, newStaffId, 'RESCHEDULED', after);
      return;
    }
    await this.notifyStaff(tx, before.staffId, 'REMOVED', before);
    await this.notifyStaff(tx, newStaffId, 'ASSIGNED', after);
  }

  /** The address typed for one visit, in the shape of a saved address (the district is linked when the city has it). */
  private async typedAddress(branchId: string, typed: VisitAddressDto): Promise<VisitAddressSnapshot | null> {
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId }, select: { cityId: true, city: { select: { nameAr: true } } } });
    if (!branch) return null; // the availability check right after this refuses the unknown branch
    const name = typed.neighborhood?.trim() || null;
    const known = name ? await this.prisma.neighborhood.findFirst({ where: { cityId: branch.cityId, nameAr: name }, select: { id: true } }) : null;
    return {
      labelAr: '', cityId: branch.cityId, cityNameAr: branch.city.nameAr, neighborhoodId: known?.id ?? null, neighborhoodNameAr: name,
      details: typed.details, mapUrl: null, latitude: null, longitude: null,
    };
  }

  /** Catalog data for a request (prices from the current catalog; the client never sends amounts). */
  private async catalog(dto: CreateBookingDto, customerId?: string) {
    const branch = await this.prisma.branch.findUniqueOrThrow({ where: { id: dto.branchId }, include: { city: true } });
    // Stage 6: an address with coordinates inside one of the branch's delivery zones takes that zone's fee;
    // otherwise the city's delivery fee applies as before.
    const point = dto.addressId && customerId
      ? await this.prisma.customerAddress.findFirst({ where: { id: dto.addressId, customerId }, select: { latitude: true, longitude: true } })
      : null;
    const deliveryFee = (await zoneFeeFor(this.prisma, branch.id, point?.latitude?.toNumber(), point?.longitude?.toNumber())) ?? branch.city.deliveryFee;
    const start = toMinutes(dto.startTime);
    const endOf = (minutes: number) => {
      const end = start + minutes;
      return { end, endTime: clockTime(end) };
    };
    if (dto.packageId) {
      // Slice 2: one visit at the package's own price and duration (availability already validated it).
      const pkg = await this.prisma.servicePackage.findUniqueOrThrow({ where: { id: dto.packageId }, include: { items: { orderBy: { sortOrder: 'asc' } } } });
      const first = pkg.items[0]!;
      return {
        service: { id: first.serviceId, nameAr: pkg.nameAr, price: pkg.price },
        packageId: pkg.id as string | null,
        branch,
        addons: [] as { id: string; nameAr: string; price: Prisma.Decimal; durationMinutes: number }[],
        extras: [] as ExtraService[],
        durationMinutes: pkg.durationMinutes,
        start,
        ...endOf(pkg.durationMinutes),
        discountable: new Prisma.Decimal(pkg.price),
        deliveryFee,
      };
    }
    const found = await this.prisma.service.findUniqueOrThrow({ where: { id: dto.serviceId }, include: { addons: true } });
    // Management (2026-12-17): the branch's own price, when set, replaces the service price.
    const branchPrice = await this.prisma.serviceBranchPrice.findUnique({ where: { serviceId_branchId: { serviceId: found.id, branchId: branch.id } }, select: { price: true } });
    const service = branchPrice ? { ...found, price: branchPrice.price } : found;
    const addons = (dto.addonIds ?? []).map((id) => service.addons.find((a) => a.id === id)!);
    // Checkout: more services in the same visit, each at its branch price when set (availability validated them).
    const extraIds = dto.extraServiceIds ?? [];
    const extraRows = extraIds.length ? await this.prisma.service.findMany({ where: { id: { in: [...new Set(extraIds)] } }, select: { id: true, nameAr: true, price: true, durationMinutes: true } }) : [];
    const extraPrices = extraIds.length
      ? await this.prisma.serviceBranchPrice.findMany({ where: { branchId: branch.id, serviceId: { in: [...new Set(extraIds)] } }, select: { serviceId: true, price: true } })
      : [];
    const extras: ExtraService[] = extraIds.map((id) => {
      const r = extraRows.find((x) => x.id === id)!;
      return { serviceId: r.id, nameAr: r.nameAr, price: extraPrices.find((p) => p.serviceId === id)?.price ?? r.price, durationMinutes: r.durationMinutes };
    });
    const durationMinutes = service.durationMinutes + addons.reduce((sum, a) => sum + a.durationMinutes, 0) + extras.reduce((sum, e) => sum + e.durationMinutes, 0);
    const discountable = extras.reduce((sum, e) => sum.add(e.price), addons.reduce((sum, a) => sum.add(a.price), new Prisma.Decimal(service.price)));
    return { service, packageId: null as string | null, branch, addons, extras, durationMinutes, start, ...endOf(durationMinutes), discountable, deliveryFee };
  }

  /** Packages are already discounted bundles: no coupon or automatic discount on top (one discount per order). */
  private assertDiscountsAllowed(dto: CreateBookingDto): void {
    if (dto.packageId && dto.couponCode) throw couponNotApplicable('NOT_SELECTED', { packageBooking: true });
  }


  /**
   * P1 engine pricing. Candidates: the optional coupon (F2) and the active automatic discounts (F4). The engine keeps
   * exactly one discount (the larger amount; coupon wins ties; the oldest automatic discount wins ties among them).
   * It applies to the services and add-ons only (the delivery fee is never discounted) and VAT is derived after it.
   * A requested coupon that the engine does not select is refused (COUPON_NOT_APPLICABLE), never silently dropped.
   */
  private price(
    cat: Awaited<ReturnType<BookingsService['catalog']>>,
    coupon: LoadedCoupon | null,
    automaticDiscounts: AutomaticDiscountDefinition[],
    now: Date,
  ): PricingBreakdown {
    const priced = calculateOrderPricing({
      evaluatedAt: now,
      vatRate: VAT_RATE,
      // AGENTS.md: prices are VAT-inclusive; delivery fee is added before VAT is derived; discounts come first.
      discountable: { amount: moneyToApi(cat.discountable), taxable: true },
      deliveryFee: { amount: moneyToApi(cat.deliveryFee), taxable: true },
      discountTaxTreatment: 'REDUCES_TAXABLE_BASE',
      coupon: coupon ? { definition: coupon.definition, usage: coupon.usage } : null,
      automaticDiscounts,
    });
    if (!priced.ok) throw new AppException(ErrorCode.INTERNAL_ERROR, HttpStatus.INTERNAL_SERVER_ERROR);
    assertCouponApplied(priced.breakdown, coupon);
    return priced.breakdown;
  }

  /**
   * F2: price preview for exactly what POST /bookings would create (same validation, same engine, same coupon rules).
   * Read-only: no row is written or locked and no coupon use is reserved, so the booking re-checks everything.
   */
  async quote(customer: AuthUser, dto: CreateBookingDto, now: Date = new Date()): Promise<BookingQuoteDto> {
    const query = { serviceId: dto.serviceId, packageId: dto.packageId, branchId: dto.branchId, date: dto.date, addonIds: dto.addonIds ?? [], extraServiceIds: dto.extraServiceIds ?? [], startTime: dto.startTime };
    this.assertDiscountsAllowed(dto);
    if ((await this.availability.staffAvailableAt(query, now)).length === 0) throw slotUnavailable();
    const cat = await this.catalog(dto, customer.id);
    const coupon = dto.couponCode ? await loadCoupon(this.prisma, dto.couponCode, customer.id, false) : null;
    if (dto.couponCode && !coupon) throw couponNotApplicable('NOT_FOUND');
    const p = this.price(cat, coupon, cat.packageId ? [] : await loadAutomaticDiscounts(this.prisma, { serviceIds: [cat.service.id, ...cat.extras.map((e) => e.serviceId)], date: dto.date, startTime: dto.startTime }), now);
    return { endTime: cat.endTime, durationMinutes: cat.durationMinutes, pricing: toPricingDto(p, coupon?.row.code ?? null) };
  }

  async create(customer: Pick<AuthUser, 'id'> & Partial<AuthUser>, dto: CreateBookingDto, now: Date = new Date(), opts: CreateOptions = {}): Promise<CustomerBookingDto> {
    // Slice 2: a retry with the same request key returns the booking it already created (lost response, double tap).
    const requestKey = dto.requestId ?? null;
    const replay = async (): Promise<CustomerBookingDto | null> => {
      if (!requestKey) return null;
      const prior = await this.prisma.booking.findUnique({ where: { customerId_requestKey: { customerId: customer.id, requestKey } } });
      return prior ? toCustomerDto(await this.withAddons(this.prisma, prior)) : null;
    };
    const earlier = await replay();
    if (earlier) return earlier;
    // Site: the saved address must be the caller's and in the branch's city; the booking keeps a copy of it.
    let address: { id: string | null; snapshot: AddressDto | VisitAddressSnapshot } | null = null;
    if (dto.addressId) {
      if (!this.account) throw new AppException(ErrorCode.ADDRESS_NOT_FOUND, HttpStatus.NOT_FOUND);
      address = await this.account.addressSnapshot(customer.id, dto.addressId);
      const branch = await this.prisma.branch.findUnique({ where: { id: dto.branchId }, select: { cityId: true } });
      if (branch && branch.cityId !== address.snapshot.cityId) throw new AppException(ErrorCode.ADDRESS_CITY_MISMATCH, HttpStatus.BAD_REQUEST);
    } else if (dto.visitAddress) {
      const snapshot = await this.typedAddress(dto.branchId, dto.visitAddress);
      address = snapshot && { id: null, snapshot };
    }
    this.assertDiscountsAllowed(dto);
    // Management (2026-12-17): a customer may pick the specialist only when the dashboard allows it.
    if (dto.staffId && !opts.createdByUserId) {
      if (!this.bookingSettings) throw new AppException(ErrorCode.STAFF_CHOICE_DISABLED, HttpStatus.FORBIDDEN);
      await this.bookingSettings.assertStaffChoiceAllowed();
    }
    opts = { ...opts, staffId: opts.staffId ?? dto.staffId };
    const query = { serviceId: dto.serviceId, packageId: dto.packageId, branchId: dto.branchId, date: dto.date, addonIds: dto.addonIds ?? [], extraServiceIds: dto.extraServiceIds ?? [], startTime: dto.startTime };
    // Validates service + category, add-ons, branch + city, date window, schedules, holidays and existing bookings.
    const override = !!opts.overrideAvailability;
    if (override) {
      // The admin overrides the schedule: only this specialist, who must exist, be active and work in this branch.
      const s = opts.staffId ? await this.prisma.staff.findUnique({ where: { id: opts.staffId }, select: { active: true, branchId: true } }) : null;
      if (!s || !s.active || (s.branchId && s.branchId !== dto.branchId)) throw new AppException(ErrorCode.STAFF_NOT_FOUND, HttpStatus.NOT_FOUND);
    }
    const candidates = override
      ? [opts.staffId!]
      : [...(await this.availability.staffAvailableAt(query, now))].sort().filter((id) => !opts.staffId || id === opts.staffId);
    if (candidates.length === 0) throw slotUnavailable();

    const listed = await this.catalog(dto, customer.id);
    const priceOverride = opts.servicePrice !== undefined && !new Prisma.Decimal(opts.servicePrice).equals(listed.service.price) ? new Prisma.Decimal(opts.servicePrice) : null;
    const cat = priceOverride
      ? {
          ...listed,
          service: { ...listed.service, price: priceOverride },
          discountable: listed.extras.reduce((sum, e) => sum.add(e.price), listed.addons.reduce((sum, a) => sum.add(a.price), priceOverride)),
        }
      : listed;
    const { service, branch, addons, extras, durationMinutes, start, end, endTime } = cat;
    const startsAt = new Date(toInstant(dto.date, start));
    const endsAt = new Date(toInstant(dto.date, end));

    let booking: Awaited<ReturnType<typeof this.prisma.booking.create>>;
    const run = <T,>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> => (opts.tx ? fn(opts.tx) : this.prisma.$transaction(fn));
    try {
    booking = await run(async (tx) => {
      // Lock order, always: customer row -> coupon row (F2) -> staff rows (id order). Batch 3b: the customer row is
      // locked first, so concurrent requests of the same customer are checked one after the other.
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${customer.id} FOR UPDATE`;
      // Same key committed by a concurrent request while this one waited for the lock: return that booking.
      if (requestKey && (await tx.booking.findUnique({ where: { customerId_requestKey: { customerId: customer.id, requestKey } }, select: { id: true } }))) {
        throw new ReplayedRequest();
      }
      const own = await tx.booking.findMany({
        where: { customerId: customer.id, status: { in: [...ACTIVE_BOOKING_STATUSES] }, endsAt: { gte: now } },
        select: { startsAt: true, endsAt: true },
      });
      if (own.some((b) => b.startsAt.getTime() < endsAt.getTime() && startsAt.getTime() < b.endsAt.getTime())) {
        throw new AppException(ErrorCode.BOOKING_CUSTOMER_OVERLAP, HttpStatus.CONFLICT);
      }
      if (own.filter((b) => b.startsAt.getTime() > now.getTime()).length >= MAX_ACTIVE_BOOKINGS_PER_CUSTOMER) {
        throw new AppException(ErrorCode.BOOKING_LIMIT_REACHED, HttpStatus.CONFLICT, { max: MAX_ACTIVE_BOOKINGS_PER_CUSTOMER });
      }
      // F2: the coupon row is locked, then its active redemptions are counted and the price is computed, all inside
      // this transaction: concurrent bookings with the same coupon count one after the other, so the total and
      // per-customer limits hold. Nothing from the quote or the client is reused.
      const coupon = dto.couponCode ? await loadCoupon(tx, dto.couponCode, customer.id, true) : null;
      if (dto.couponCode && !coupon) throw couponNotApplicable('NOT_FOUND');
      // F4: active automatic discounts are read in the same transaction (no usage limits, so no lock is needed).
      const p = this.price(cat, coupon, cat.packageId ? [] : await loadAutomaticDiscounts(tx, { serviceIds: [cat.service.id, ...cat.extras.map((e) => e.serviceId)], date: dto.date, startTime: dto.startTime }), now);
      await this.assertBranchRoom(tx, branch.id, dto.date, undefined);
      for (const staffId of candidates) {
        await tx.$queryRaw`SELECT id FROM staff WHERE id = ${staffId} FOR UPDATE`;
        // Batch 3c: re-check the staff member's availability under the lock. Time-off, exceptions, weekly shifts and
        // deactivation are written under the same staff lock, so a change committed after the pre-check is seen here,
        // and a later one waits for this booking (and then refuses to strand it).
        if (!override && !(await this.availability.staffAvailableAt(query, now)).includes(staffId)) continue;
        const taken = await tx.booking.findMany({
          where: { staffId, status: { in: [...ACTIVE_BOOKING_STATUSES] }, startsAt: { lt: endsAt }, endsAt: { gt: startsAt } },
          select: { id: true },
        });
        if (!override && taken.length > 0) continue;
        const created = await tx.booking.create({
          data: {
            customerId: customer.id,
            orderId: opts.orderId ?? null,
            branchId: branch.id,
            serviceId: service.id,
            packageId: cat.packageId,
            requestKey,
            staffId,
            date: toDbDate(dto.date),
            startTime: dto.startTime,
            endTime,
            startsAt,
            endsAt,
            durationMinutes,
            status: opts.confirm ? 'CONFIRMED' : 'PENDING', // manual payment: confirmed by an admin (AGENTS.md)
            stageId: (await tx.orderStage.findFirst({ where: { isStart: true }, select: { id: true } }))?.id ?? null, // dashboard start stage
            source: opts.source ?? 'WEBSITE',
            createdByUserId: opts.createdByUserId ?? null,
            completionCode: newCompletionCode(),
            availabilityOverridden: override,
            paidAmount: new Prisma.Decimal(0),
            // P5: updated only by confirmed payments; a booking with nothing to pay starts as paid.
            paymentStatus: bookingPaymentStatus(moneyFromApi(p.totalPayable), new Prisma.Decimal(0)),
            serviceNameAr: visitName(service, extras),
            servicePrice: service.price,
            extraServices: extras.length
              ? (extras.map((e) => ({ ...e, price: moneyToApi(e.price) })) as unknown as Prisma.InputJsonValue)
              : undefined,
            discountableAmount: moneyFromApi(p.discountableAmount),
            discountAmount: moneyFromApi(p.discountAmount),
            discountSource: p.discount?.source ?? null,
            discountReference: p.discount?.reference ?? null,
            deliveryFee: moneyFromApi(p.deliveryFee),
            vatRate: new Prisma.Decimal(p.vatRate),
            vatAmount: moneyFromApi(p.vatAmount),
            totalPayable: moneyFromApi(p.totalPayable),
            pricingBreakdown: p as unknown as Prisma.InputJsonValue,
            customerNotes: dto.notes?.trim() || null,
            preferredPaymentMethod: 'paymentMethod' in dto ? dto.paymentMethod ?? null : null,
            gift: 'gift' in dto && dto.gift ? ({ ...dto.gift, recipientPhone: normalizeSaudiMobile(dto.gift.recipientPhone) } as unknown as Prisma.InputJsonValue) : undefined,
            addressId: address?.id ?? null,
            addressSnapshot: address ? (address.snapshot as unknown as Prisma.InputJsonValue) : undefined,
          },
        });
        if (addons.length > 0) {
          await tx.bookingAddon.createMany({
            data: addons.map((a) => ({ bookingId: created.id, addonId: a.id, nameAr: a.nameAr, price: a.price, durationMinutes: a.durationMinutes })),
          });
        }
        if (coupon) {
          await tx.couponRedemption.create({
            data: { couponId: coupon.row.id, bookingId: created.id, customerId: customer.id, discountAmount: moneyFromApi(p.discountAmount) },
          });
        }
        await this.audit.record(tx, {
          actorUserId: opts.createdByUserId ?? customer.id,
          action: 'BOOKING_CREATED',
          entityType: 'BOOKING',
          entityId: created.id,
          after: {
            status: created.status,
            source: created.source,
            ...(opts.createdByUserId ? { customerId: customer.id } : {}),
            totalPayable: p.totalPayable,
            ...(priceOverride ? { servicePrice: moneyToApi(priceOverride), listPrice: moneyToApi(listed.service.price) } : {}),
            ...(coupon ? { couponCode: coupon.row.code, discountAmount: p.discountAmount } : {}),
            ...(p.discount?.source === 'AUTOMATIC' ? { automaticDiscountId: p.discount.reference, discountAmount: p.discountAmount } : {}),
          },
        });
        await this.notifier?.record(tx, bookingEvent(opts.confirm ? 'BOOKING_CONFIRMED' : 'BOOKING_CREATED', created));
        await this.notifyStaff(tx, created.staffId, 'ASSIGNED', created);
        if (!opts.createdByUserId) await this.adminNotifier?.record(tx, bookingEvent('BOOKING_CREATED', created));
        return created;
      }
      throw slotUnavailable();
    });
    } catch (err) {
      if (err instanceof ReplayedRequest) return (await replay())!;
      throw err;
    }
    const created = booking;
    const emails = async () => {
      await this.notifier?.email(bookingEvent(opts.confirm ? 'BOOKING_CONFIRMED' : 'BOOKING_CREATED', created)); // P7: only after the commit
      if (!opts.createdByUserId) await this.adminNotifier?.email(bookingEvent('BOOKING_CREATED', created));
    };
    if (opts.tx) opts.afterCommit?.push(emails);
    else await emails();
    return toCustomerDto(await this.withAddons(opts.tx ?? this.prisma, booking));
  }

  // ───────────── Customer ─────────────

  async listOwn(customerId: string): Promise<CustomerBookingDto[]> {
    const rows = await this.prisma.booking.findMany({ where: { customerId }, orderBy: { startsAt: 'desc' }, take: 100 });
    return (await this.withAddonsMany(rows)).map(toCustomerDto);
  }

  async getOwn(customerId: string, id: string): Promise<CustomerBookingDto> {
    return toCustomerDto(await this.withAddons(this.prisma, await this.findOwned(customerId, id)));
  }

  /** Policy: only PENDING/CONFIRMED and before the start; fee 0/50/100 % recorded for the payments slice. */
  async cancelOwn(customer: AuthUser, id: string, reason: string | undefined, now: Date = new Date()): Promise<CustomerBookingDto> {
    const booking = await this.findOwned(customer.id, id);
    const fee = customerCancellationFeePercent(booking.startsAt, now);
    if (!canCustomerCancel(booking.status) || fee === null) throw new AppException(ErrorCode.BOOKING_CANNOT_CANCEL, HttpStatus.CONFLICT);
    let event: CustomerEvent = { ...bookingEvent('BOOKING_CANCELLED', booking), feePercent: fee };
    await this.prisma.$transaction(async (tx) => {
      const changed = await tx.booking.updateMany({
        where: { id, customerId: customer.id, status: booking.status },
        data: { status: 'CANCELLED', cancelledAt: now, cancelledByUserId: customer.id, cancellationReason: reason || null, cancellationFeePercent: fee },
      });
      if (changed.count !== 1) throw new AppException(ErrorCode.BOOKING_CANNOT_CANCEL, HttpStatus.CONFLICT);
      await this.rejectPendingPayments(tx, customer.id, id, now);
      const couponReleased = await releaseCouponRedemption(tx, id, now);
      event = { ...event, ...refundEvent(await refundCancelledBooking(tx, this.audit, id, fee, customer.id)) };
      await this.audit.record(tx, {
        actorUserId: customer.id,
        action: 'BOOKING_CANCELLED_BY_CUSTOMER',
        entityType: 'BOOKING',
        entityId: id,
        before: { status: booking.status },
        after: { status: 'CANCELLED', cancellationFeePercent: fee, ...(couponReleased ? { couponReleased } : {}) },
      });
      await this.notifier?.record(tx, event);
      await this.notifyStaff(tx, booking.staffId, 'CANCELLED', booking);
    });
    await this.notifier?.email(event);
    await this.gatewayRefunds?.processBooking(id);
    return this.getOwn(customer.id, id);
  }

  /**
   * Slice 3: the customer moves her own booking to another free time (same service or package, add-ons, branch and
   * price snapshot). Allowed while it is still free to cancel (>= 12 h before the current start). Same locks and
   * re-checks as creation; the current staff member is kept when free at the new time, otherwise another qualified one.
   */
  async rescheduleOwn(customer: AuthUser, id: string, dto: { date: string; startTime: string }, now: Date = new Date()): Promise<CustomerBookingDto> {
    const booking = await this.withAddons(this.prisma, await this.findOwned(customer.id, id));
    if (!canCustomerReschedule(booking.status, booking.startsAt, now)) throw new AppException(ErrorCode.BOOKING_CANNOT_RESCHEDULE, HttpStatus.CONFLICT);
    const query = {
      ...(booking.packageId ? { packageId: booking.packageId } : { serviceId: booking.serviceId }),
      branchId: booking.branchId, date: dto.date, startTime: dto.startTime,
      addonIds: booking.addons.map((a) => a.addonId), extraServiceIds: extraServiceIdsOf(booking), excludeBookingId: id,
    };
    const ordered = (ids: string[]) => [...ids].sort((a, b) => (a === booking.staffId ? -1 : b === booking.staffId ? 1 : a.localeCompare(b)));
    const candidates = ordered(await this.availability.staffAvailableAt(query, now));
    if (candidates.length === 0) throw slotUnavailable();
    const start = toMinutes(dto.startTime);
    const end = start + booking.durationMinutes;
    const endTime = clockTime(end);
    const startsAt = new Date(toInstant(dto.date, start));
    const endsAt = new Date(toInstant(dto.date, end));
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${customer.id} FOR UPDATE`;
      const own = await tx.booking.findMany({
        where: { customerId: customer.id, id: { not: id }, status: { in: [...ACTIVE_BOOKING_STATUSES] }, endsAt: { gte: now } },
        select: { startsAt: true, endsAt: true },
      });
      if (own.some((b) => b.startsAt.getTime() < endsAt.getTime() && startsAt.getTime() < b.endsAt.getTime())) {
        throw new AppException(ErrorCode.BOOKING_CUSTOMER_OVERLAP, HttpStatus.CONFLICT);
      }
      await this.assertBranchRoom(tx, booking.branchId, dto.date, id);
      for (const staffId of candidates) {
        await tx.$queryRaw`SELECT id FROM staff WHERE id = ${staffId} FOR UPDATE`;
        if (!(await this.availability.staffAvailableAt(query, now)).includes(staffId)) continue;
        const taken = await tx.booking.findMany({
          where: { staffId, id: { not: id }, status: { in: [...ACTIVE_BOOKING_STATUSES] }, startsAt: { lt: endsAt }, endsAt: { gt: startsAt } },
          select: { id: true },
        });
        if (taken.length > 0) continue;
        const changed = await tx.booking.updateMany({
          where: { id, customerId: customer.id, status: booking.status, startsAt: booking.startsAt },
          data: { staffId, date: toDbDate(dto.date), startTime: dto.startTime, endTime, startsAt, endsAt, reminderSentAt: null, dayReminderSentAt: null, pendingAlertSentAt: null },
        });
        if (changed.count !== 1) throw new AppException(ErrorCode.BOOKING_CANNOT_RESCHEDULE, HttpStatus.CONFLICT);
        await this.audit.record(tx, {
          actorUserId: customer.id,
          action: 'BOOKING_RESCHEDULED_BY_CUSTOMER',
          entityType: 'BOOKING',
          entityId: id,
          before: { date: booking.startsAt.toISOString(), staffChanged: false },
          after: { date: startsAt.toISOString(), staffChanged: staffId !== booking.staffId },
        });
        await this.staffMoveNotices(tx, booking, staffId, { ...booking, date: toDbDate(dto.date), startTime: dto.startTime });
        return;
      }
      throw slotUnavailable();
    });
    return this.getOwn(customer.id, id);
  }

  // ───────────── Admin ─────────────

  /** W2-F4: `scope` = the caller's branch scope (undefined / 'ALL' = every branch). */
  async list(query: AdminBookingQueryDto, scope?: BranchScope): Promise<AdminBookingDto[]> {
    if (query.sort === 'number_asc' || query.sort === 'number_desc') return this.listByNumber(query, query.sort === 'number_asc' ? 'asc' : 'desc', scope);
    const rows = await this.prisma.booking.findMany({ where: this.adminWhere(query, scope), orderBy: query.sort === 'newest' ? [{ createdAt: 'desc' }, { id: 'desc' }] : [{ startsAt: 'asc' }, { id: 'asc' }], ...pageArgs(query) });
    return this.toAdminDtos(rows);
  }

  /** By booking number; bookings without one (made before orders) always come last, newest first. */
  private async listByNumber(query: AdminBookingQueryDto, dir: 'asc' | 'desc', scope?: BranchScope): Promise<AdminBookingDto[]> {
    const where = this.adminWhere(query, scope);
    const { skip, take } = pageArgs(query);
    const numbered: Prisma.BookingWhereInput = { AND: [where, { orderId: { not: null } }] };
    const rows = await this.prisma.booking.findMany({ where: numbered, orderBy: [{ order: { number: dir } }, { startsAt: 'asc' }, { id: 'asc' }], skip, take });
    if (rows.length < take) {
      const total = await this.prisma.booking.count({ where: numbered });
      rows.push(...(await this.prisma.booking.findMany({
        where: { AND: [where, { orderId: null }] }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: Math.max(0, skip - total), take: take - rows.length,
      })));
    }
    return this.toAdminDtos(rows);
  }

  /** Total rows matching the same filters as `list` (for paging). */
  count(query: AdminBookingQueryDto, scope?: BranchScope): Promise<number> {
    return this.prisma.booking.count({ where: this.adminWhere(query, scope) });
  }

  private adminWhere(query: AdminBookingQueryDto, scope?: BranchScope): Prisma.BookingWhereInput {
    const term = query.q?.trim();
    const date = query.date
      ? toDbDate(query.date)
      : query.from || query.to
        ? { ...(query.from ? { gte: toDbDate(query.from) } : {}), ...(query.to ? { lte: toDbDate(query.to) } : {}) }
        : undefined;
    return {
        status: query.status,
        branchId: scopedBranchFilter(scope, query.branchId),
        date,
        staffId: query.staffId,
        customerId: query.customerId,
        source: query.source,
        ...(query.stageId === 'none' ? { stageId: null } : query.stageId ? { stageId: query.stageId } : {}),
        ...(query.kind === 'PACKAGE' ? { packageId: { not: null } } : query.kind === 'SERVICE' ? { packageId: null } : {}),
        ...(term
          ? { OR: [
              { customer: { OR: [{ name: { contains: term, mode: 'insensitive' } }, { email: { contains: term, mode: 'insensitive' } }, { phone: { contains: phoneSearchTerm(term) ?? term } }] } },
              ...(/^#?\d{1,9}$/.test(term) ? [{ order: { number: Number(term.replace('#', '')) - ORDER_NUMBER_OFFSET } }] : []),
            ] }
          : {}),
    };
  }

  private async toAdminDtos(rows: Booking[]): Promise<AdminBookingDto[]> {
    const contacts = await this.customerContacts(rows.map((r) => r.customerId));
    const staff = await this.prisma.staff.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.staffId))] } }, select: { id: true, nameAr: true } });
    const names = new Map(staff.map((s) => [s.id, s.nameAr]));
    return (await this.withAddonsMany(rows)).map((b) => toAdminDto(b, contacts.get(b.customerId) ?? null, names.get(b.staffId) ?? null));
  }

  /**
   * Dashboard: a booking entered by an admin (phone, WhatsApp, Instagram, walk-in). Same availability, limits and
   * price as the site; the customer is an existing CLIENT or is found / created by phone (no password: she can't
   * sign in with it until she registers).
   */
  async adminCreate(actor: AuthUser, dto: AdminCreateBookingDto, now: Date = new Date(), scope?: BranchScope): Promise<AdminBookingDto> {
    assertInScope(scope, dto.branchId);
    const customerId = await this.resolveAdminCustomer(actor, dto);
    const { customerId: _c, newCustomer: _n, staffId, source, confirm, servicePrice, overrideAvailability, ...booking } = dto;
    if (overrideAvailability && !staffId) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'staffId', errors: ['requiredWithOverrideAvailability'] }] });
    }
    if (dto.addressId && !this.account) throw new AppException(ErrorCode.ADDRESS_NOT_FOUND, HttpStatus.NOT_FOUND);
    const created = await this.create({ id: customerId }, booking, now, { source, createdByUserId: actor.id, staffId, confirm, servicePrice, overrideAvailability });
    return this.get(created.id);
  }

  /** Dashboard: an existing active CLIENT, or one found / created by phone (no password). */
  async resolveAdminCustomer(actor: AuthUser, dto: Pick<AdminCreateBookingDto, 'customerId' | 'newCustomer' | 'source'>): Promise<string> {
    if (!!dto.customerId === !!dto.newCustomer) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'customerId', errors: ['exactlyOneOfCustomerIdOrNewCustomer'] }] });
    }
    let customerId: string;
    if (dto.customerId) {
      const c = await this.prisma.user.findUnique({ where: { id: dto.customerId }, select: { role: true, active: true } });
      if (!c || c.role !== 'CLIENT' || !c.active) throw new AppException(ErrorCode.CUSTOMER_NOT_FOUND, HttpStatus.NOT_FOUND);
      customerId = dto.customerId;
    } else {
      const phone = normalizeSaudiMobile(dto.newCustomer!.phone);
      const existing = await this.prisma.user.findUnique({ where: { phone }, select: { id: true, role: true, active: true } });
      if (existing && (existing.role !== 'CLIENT' || !existing.active)) throw new AppException(ErrorCode.PHONE_TAKEN, HttpStatus.CONFLICT);
      customerId = existing?.id ?? (await this.prisma.$transaction(async (tx) => {
        const u = await tx.user.create({ data: { name: dto.newCustomer!.name, phone, role: 'CLIENT' }, select: { id: true } });
        await this.audit.record(tx, { actorUserId: actor.id, action: 'CUSTOMER_CREATED_BY_ADMIN', entityType: 'USER', entityId: u.id, after: { source: dto.source } });
        return u;
      })).id;
    }
    return customerId;
  }

  /**
   * Dashboard: move an active booking (new date / time) and/or give it to another specialist. The new specialist and
   * time go through the same availability checks (the booking itself does not block its own time) under staff locks.
   */
  async adminMove(actor: AuthUser, id: string, dto: AdminMoveBookingDto, now: Date = new Date(), scope?: BranchScope): Promise<AdminBookingDto> {
    const booking = await this.prisma.booking.findUnique({ where: { id } });
    if (!booking) throw notFound();
    assertInScope(scope, booking.branchId);
    if (!['PENDING', 'CONFIRMED'].includes(booking.status)) {
      throw new AppException(ErrorCode.BOOKING_INVALID_TRANSITION, HttpStatus.CONFLICT, { from: booking.status, reason: 'NOT_MOVABLE' });
    }
    if (!dto.date && !dto.startTime && !dto.staffId) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'date', errors: ['nothingToChange'] }] });
    }
    const date = dto.date ?? fromDbDate(booking.date);
    const startTime = dto.startTime ?? booking.startTime;
    const addons = await this.prisma.bookingAddon.findMany({ where: { bookingId: id } });
    const query = {
      ...(booking.packageId ? { packageId: booking.packageId } : { serviceId: booking.serviceId }),
      branchId: booking.branchId, date, startTime, addonIds: addons.map((a) => a.addonId), extraServiceIds: extraServiceIdsOf(booking), excludeBookingId: id,
    };
    const timeChanged = date !== fromDbDate(booking.date) || startTime !== booking.startTime;
    const pick = (ids: string[]) =>
      dto.staffId ? ids.filter((x) => x === dto.staffId) : [...ids].sort((a, b) => (a === booking.staffId ? -1 : b === booking.staffId ? 1 : a.localeCompare(b)));
    const candidates = pick(await this.availability.staffAvailableAt(query, now));
    // A chosen specialist who is not free gets her own code: another time or another specialist would work.
    const refused = () => (dto.staffId ? new AppException(ErrorCode.STAFF_NOT_AVAILABLE, HttpStatus.CONFLICT) : slotUnavailable());
    if (candidates.length === 0) throw refused();
    const start = toMinutes(startTime);
    const end = start + booking.durationMinutes;
    const startsAt = new Date(toInstant(date, start));
    const endsAt = new Date(toInstant(date, end));
    let newStaffId = booking.staffId;
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${booking.customerId} FOR UPDATE`;
      const own = await tx.booking.findMany({
        where: { customerId: booking.customerId, id: { not: id }, status: { in: [...ACTIVE_BOOKING_STATUSES] }, endsAt: { gte: now } },
        select: { startsAt: true, endsAt: true },
      });
      if (own.some((b) => b.startsAt.getTime() < endsAt.getTime() && startsAt.getTime() < b.endsAt.getTime())) {
        throw new AppException(ErrorCode.BOOKING_CUSTOMER_OVERLAP, HttpStatus.CONFLICT);
      }
      await this.assertBranchRoom(tx, booking.branchId, date, id);
      for (const staffId of candidates) {
        await tx.$queryRaw`SELECT id FROM staff WHERE id = ${staffId} FOR UPDATE`;
        if (!(await this.availability.staffAvailableAt(query, now)).includes(staffId)) continue;
        const taken = await tx.booking.findMany({
          where: { staffId, id: { not: id }, status: { in: [...ACTIVE_BOOKING_STATUSES] }, startsAt: { lt: endsAt }, endsAt: { gt: startsAt } },
          select: { id: true },
        });
        if (taken.length > 0) continue;
        const changed = await tx.booking.updateMany({
          where: { id, status: booking.status, startsAt: booking.startsAt, staffId: booking.staffId },
          data: { staffId, date: toDbDate(date), startTime, endTime: clockTime(end), startsAt, endsAt, reminderSentAt: null, dayReminderSentAt: null, pendingAlertSentAt: null },
        });
        if (changed.count !== 1) throw new AppException(ErrorCode.BOOKING_INVALID_TRANSITION, HttpStatus.CONFLICT, { reason: 'CHANGED_CONCURRENTLY' });
        newStaffId = staffId;
        await this.audit.record(tx, {
          actorUserId: actor.id,
          action: 'BOOKING_REASSIGNED',
          entityType: 'BOOKING',
          entityId: id,
          before: { staffId: booking.staffId, startsAt: booking.startsAt.toISOString() },
          after: { staffId, startsAt: startsAt.toISOString(), ...(dto.reason ? { reason: dto.reason } : {}) },
        });
        const moved = { ...booking, date: toDbDate(date), startTime };
        await this.notifier?.record(tx, bookingEvent(timeChanged ? 'BOOKING_RESCHEDULED' : 'BOOKING_STAFF_CHANGED', moved));
        await this.staffMoveNotices(tx, booking, staffId, moved);
        return;
      }
      throw refused();
    });
    if (timeChanged || newStaffId !== booking.staffId) {
      await this.notifier?.email(bookingEvent(timeChanged ? 'BOOKING_RESCHEDULED' : 'BOOKING_STAFF_CHANGED', { ...booking, date: toDbDate(date), startTime }));
    }
    return this.get(id);
  }

  async get(id: string, scope?: BranchScope): Promise<AdminBookingDto> {
    const row = await this.prisma.booking.findUnique({ where: { id } });
    if (!row) throw notFound();
    assertInScope(scope, row.branchId);
    return (await this.toAdminDtos([row]))[0]!;
  }

  /** Admin views only: customer name, email and phone by user id (missing accounts are simply absent). */
  private async customerContacts(ids: string[]): Promise<Map<string, CustomerContactDto>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const users = await this.prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, email: true, phone: true } });
    return new Map(users.map((u) => [u.id, { name: u.name, email: u.email ?? null, phone: u.phone ?? null }]));
  }

  /** Allowed admin transitions only; the update is conditional on the status read, so concurrent changes conflict. */
  async updateStatus(actor: AuthUser, id: string, to: BookingStatus, reason: string | undefined, now: Date = new Date(), scope?: BranchScope): Promise<AdminBookingDto> {
    const row = await this.prisma.booking.findUnique({ where: { id } });
    if (!row) throw notFound();
    assertInScope(scope, row.branchId); // W2-F4: 403 for a booking of another branch
    const problem = checkAdminTransition(row.status, to, row.startsAt, now);
    if (problem) throw new AppException(ErrorCode.BOOKING_INVALID_TRANSITION, HttpStatus.CONFLICT, { from: row.status, to, reason: problem });
    let event: CustomerEvent | null = null;
    await this.prisma.$transaction(async (tx) => {
      const cancel = to === 'CANCELLED'
        ? { cancelledAt: now, cancelledByUserId: actor.id, cancellationReason: reason || null, cancellationFeePercent: 0 }
        : {};
      const changed = await tx.booking.updateMany({ where: { id, status: row.status }, data: { status: to, ...cancel } });
      if (changed.count !== 1) throw new AppException(ErrorCode.BOOKING_INVALID_TRANSITION, HttpStatus.CONFLICT, { reason: 'CHANGED_CONCURRENTLY' });
      if (to === 'CANCELLED') await this.rejectPendingPayments(tx, actor.id, id, now);
      const couponReleased = to === 'CANCELLED' && (await releaseCouponRedemption(tx, id, now));
      // A cancellation by the team costs the customer nothing: everything paid goes back to her.
      const refunded = to === 'CANCELLED' ? await refundCancelledBooking(tx, this.audit, id, 0, actor.id) : null;
      // F5: points when the booking is now COMPLETED and already PAID (else the payment confirmation credits them).
      if (to === 'COMPLETED') await creditLoyaltyIfEarned(tx, this.audit, id, actor.id);
      // W2-F3: the staff commission, same rule (COMPLETED and PAID), same transaction.
      if (to === 'COMPLETED') await earnCommissionIfEligible(tx, this.audit, id, actor.id);
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'BOOKING_STATUS_CHANGED',
        entityType: 'BOOKING',
        entityId: id,
        before: { status: row.status },
        after: { status: to, ...(couponReleased ? { couponReleased } : {}) },
      });
      const kind = CUSTOMER_EVENT_FOR_STATUS[to];
      event = kind ? { ...bookingEvent(kind, row), ...(refunded ? refundEvent(refunded) : {}) } : null;
      if (event) await this.notifier?.record(tx, event);
      if (to === 'CANCELLED') await this.notifyStaff(tx, row.staffId, 'CANCELLED', row);
      if (to === 'CONFIRMED') await this.notifyStaff(tx, row.staffId, 'CONFIRMED', row);
    });
    if (event) await this.notifier?.email(event);
    if (to === 'CANCELLED') await this.gatewayRefunds?.processBooking(id);
    return this.get(id);
  }

  /**
   * Jobs: cancel a booking that is still PENDING, with no user acting (audit actor null). Same side effects as an admin
   * cancellation (pending payments rejected, coupon released, customer told). Returns false when the booking changed
   * meanwhile (no longer PENDING), so concurrent admin actions win.
   */
  async systemCancelPending(id: string, reason: string, now: Date = new Date()): Promise<boolean> {
    const row = await this.prisma.booking.findUnique({ where: { id } });
    if (!row || row.status !== 'PENDING') return false;
    const done = await this.prisma.$transaction(async (tx) => {
      const changed = await tx.booking.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'CANCELLED', cancelledAt: now, cancelledByUserId: null, cancellationReason: reason, cancellationFeePercent: 0 },
      });
      if (changed.count !== 1) return false;
      await this.rejectPendingPayments(tx, null, id, now);
      const couponReleased = await releaseCouponRedemption(tx, id, now);
      const refunded = await refundCancelledBooking(tx, this.audit, id, 0, null);
      await this.audit.record(tx, {
        actorUserId: null,
        action: 'BOOKING_EXPIRED',
        entityType: 'BOOKING',
        entityId: id,
        before: { status: 'PENDING' },
        after: { status: 'CANCELLED', reason, ...(couponReleased ? { couponReleased } : {}) },
      });
      await this.notifier?.record(tx, { ...bookingEvent('BOOKING_EXPIRED', row), reason, ...refundEvent(refunded) });
      await this.notifyStaff(tx, row.staffId, 'CANCELLED', row);
      return true;
    });
    if (done) {
      await this.notifier?.email({ ...bookingEvent('BOOKING_EXPIRED', row), reason });
      await this.gatewayRefunds?.processBooking(id);
    }
    return done;
  }

  // ───────────── Staff (own assigned bookings only) ─────────────

  async listForStaff(userId: string): Promise<StaffBookingDto[]> {
    const staffId = await this.ownStaffId(userId);
    const all = await this.prisma.booking.findMany({ where: { staffId }, orderBy: { startsAt: 'asc' }, take: 200 });
    // Requests she declined stay assigned to her until the admin reassigns them: hide them while still PENDING.
    const pendingIds = all.filter((b) => b.status === 'PENDING').map((b) => b.id);
    const declined = pendingIds.length
      ? new Set((await this.prisma.auditLog.findMany({
          where: { action: 'BOOKING_STAFF_DECLINED', actorUserId: userId, entityId: { in: pendingIds } },
          select: { entityId: true },
        })).map((a) => a.entityId))
      : new Set<string | null>();
    const rows = all.filter((b) => !(b.status === 'PENDING' && declined.has(b.id)));
    return this.toStaffDtos(await this.withAddonsMany(rows));
  }

  async getForStaff(userId: string, id: string): Promise<StaffBookingDto> {
    const staffId = await this.ownStaffId(userId);
    const row = await this.prisma.booking.findUnique({ where: { id } });
    // Another staff member's booking answers exactly like a missing one.
    if (!row || row.staffId !== staffId) throw notFound();
    return (await this.toStaffDtos([await this.withAddons(this.prisma, row)]))[0]!;
  }

  /**
   * Staff transitions (STAFF_TRANSITIONS) on the caller's own booking; COMPLETED / NO_SHOW only after its start time. The update is conditional on
   * the booking still being this staff member's CONFIRMED booking, so concurrent admin/staff changes conflict (409).
   */
  async updateStatusAsStaff(actor: AuthUser, id: string, to: BookingStatus, now: Date = new Date(), completionCode?: string): Promise<StaffBookingDto> {
    const staffId = await this.ownStaffId(actor.id);
    const row = await this.prisma.booking.findUnique({ where: { id } });
    if (!row || row.staffId !== staffId) throw notFound();
    // The customer's code closes the visit (when the dashboard asks for it). Old bookings without a code are not blocked.
    if (to === 'COMPLETED' && row.completionCode && this.bookingSettings && (await this.bookingSettings.get()).requireCompletionCode && completionCode !== row.completionCode) {
      throw new AppException(ErrorCode.COMPLETION_CODE_INVALID, HttpStatus.CONFLICT);
    }
    const problem = checkStaffTransition(row.status, to, row.startsAt, now);
    if (problem) throw new AppException(ErrorCode.BOOKING_INVALID_TRANSITION, HttpStatus.CONFLICT, { from: row.status, to, reason: problem });
    await this.prisma.$transaction(async (tx) => {
      const changed = await tx.booking.updateMany({ where: { id, staffId, status: row.status }, data: { status: to } });
      if (changed.count !== 1) throw new AppException(ErrorCode.BOOKING_INVALID_TRANSITION, HttpStatus.CONFLICT, { reason: 'CHANGED_CONCURRENTLY' });
      // F5: same rule for staff completion.
      if (to === 'COMPLETED') await creditLoyaltyIfEarned(tx, this.audit, id, actor.id);
      // W2-F3: the staff commission, same rule (COMPLETED and PAID), same transaction.
      if (to === 'COMPLETED') await earnCommissionIfEligible(tx, this.audit, id, actor.id);
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'BOOKING_STATUS_CHANGED',
        entityType: 'BOOKING',
        entityId: id,
        before: { status: row.status },
        after: { status: to, byStaff: true },
      });
      const kind = CUSTOMER_EVENT_FOR_STATUS[to];
      if (kind) await this.notifier?.record(tx, bookingEvent(kind, row));
    });
    const kind = CUSTOMER_EVENT_FOR_STATUS[to];
    if (kind) await this.notifier?.email(bookingEvent(kind, row));
    return this.getForStaff(actor.id, id);
  }

  /**
   * The assigned specialist declines a booking before it starts (PENDING or CONFIRMED): it goes back to PENDING so
   * the admin reassigns and confirms it; admins are notified. The customer is not notified (the booking stays).
   * Errors: BOOKING_NOT_FOUND, BOOKING_INVALID_TRANSITION (409: other status, already started, or changed meanwhile).
   */
  async declineAsStaff(actor: AuthUser, id: string, reason: string | undefined, now: Date = new Date()): Promise<StaffBookingDto> {
    const staffId = await this.ownStaffId(actor.id);
    const row = await this.prisma.booking.findUnique({ where: { id } });
    if (!row || row.staffId !== staffId) throw notFound();
    if (!['PENDING', 'CONFIRMED'].includes(row.status) || now.getTime() >= row.startsAt.getTime()) {
      throw new AppException(ErrorCode.BOOKING_INVALID_TRANSITION, HttpStatus.CONFLICT, { from: row.status, reason: 'CANNOT_DECLINE' });
    }
    const staff = await this.prisma.staff.findUnique({ where: { id: staffId }, select: { nameAr: true } });
    const text = reason?.trim().slice(0, 300) || null;
    await this.prisma.$transaction(async (tx) => {
      const changed = await tx.booking.updateMany({ where: { id, staffId, status: row.status }, data: { status: 'PENDING' } });
      if (changed.count !== 1) throw new AppException(ErrorCode.BOOKING_INVALID_TRANSITION, HttpStatus.CONFLICT, { reason: 'CHANGED_CONCURRENTLY' });
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'BOOKING_STAFF_DECLINED',
        entityType: 'BOOKING',
        entityId: id,
        before: { status: row.status },
        after: { status: 'PENDING', reason: text },
      });
      await this.adminNotifier?.recordStaffDecline(tx, {
        bookingId: id, serviceNameAr: row.serviceNameAr, date: fromDbDate(row.date), startTime: row.startTime, staffNameAr: staff?.nameAr ?? '', reason: text,
      });
      // The customer learns her booking is being moved to another specialist (no reason, no staff name).
      await tx.notification.create({ data: {
        userId: row.customerId, type: 'CUSTOMER_BOOKING_REASSIGNING',
        titleAr: 'بنرتّب أخصائية لحجزك',
        bodyAr: `حجز ${row.serviceNameAr} يوم ${fromDbDate(row.date)} الساعة ${row.startTime} لا يزال قائماً، ونرتّب له أخصائية. سنبلغك فور تأكيده.`,
        data: { bookingId: id },
      } });
    });
    return this.getForStaff(actor.id, id);
  }

  /** The caller's active staff profile; unlinked or inactive profiles are refused like the other /me staff routes. */
  private async ownStaffId(userId: string): Promise<string> {
    const staff = await this.prisma.staff.findUnique({ where: { userId } });
    if (!staff || !staff.active) throw new AppException(ErrorCode.STAFF_PROFILE_NOT_FOUND, HttpStatus.FORBIDDEN);
    return staff.id;
  }

  /** Staff view: the customer's name and phone only (no ids, prices or payment data). */
  private async toStaffDtos(rows: BookingRow[]): Promise<StaffBookingDto[]> {
    const ids = [...new Set(rows.map((r) => r.customerId))];
    const customers = ids.length
      ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, phone: true } })
      : [];
    return rows.map((b) => {
      const c = customers.find((u) => u.id === b.customerId);
      return {
        id: b.id,
        orderNumber: b.orderNumber,
        status: b.status,
        date: fromDbDate(b.date),
        startTime: b.startTime,
        endTime: b.endTime,
        startsAt: b.startsAt.toISOString(),
        endsAt: b.endsAt.toISOString(),
        durationMinutes: b.durationMinutes,
        serviceNameAr: b.serviceNameAr,
        branchId: b.branchId,
        addons: b.addons.map((a) => ({ nameAr: a.nameAr, durationMinutes: a.durationMinutes })),
        customerNotes: b.customerNotes,
        address: (b.addressSnapshot as Record<string, unknown> | null) ?? null,
        customer: { name: c?.name ?? '', phone: c?.phone ?? null },
        totalPayable: moneyToApi(b.totalPayable),
        amountDue: Math.max(0, moneyToApi(b.totalPayable.minus(b.paidAmount))),
        paymentStatus: b.paymentStatus,
      };
    });
  }

  // ───────────── Helpers ─────────────

  /**
   * A cancelled booking keeps no pending payment request: each PENDING one is rejected (conditional update, audited)
   * in the cancellation transaction. Payment confirmation locks the booking row first, so it either sees the
   * cancellation (409 BOOKING_NOT_PAYABLE) or commits before it (then the payment is no longer PENDING here).
   */
  private async rejectPendingPayments(tx: Prisma.TransactionClient, actorUserId: string | null, bookingId: string, now: Date): Promise<void> {
    const pending = await tx.payment.findMany({ where: { bookingId, status: 'PENDING' }, select: { id: true } });
    for (const { id } of pending) {
      const changed = await tx.payment.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'REJECTED', reviewedAt: now, reviewedByUserId: null, rejectionReason: BOOKING_CANCELLED_PAYMENT_REASON },
      });
      if (changed.count !== 1) continue;
      await this.audit.record(tx, {
        actorUserId,
        action: 'PAYMENT_REJECTED',
        entityType: 'PAYMENT',
        entityId: id,
        before: { status: 'PENDING' },
        after: { status: 'REJECTED', bookingId, reason: 'BOOKING_CANCELLED' },
      });
    }
  }

  private async findOwned(customerId: string, id: string): Promise<Booking> {
    const row = await this.prisma.booking.findUnique({ where: { id } });
    // Another customer's booking answers exactly like a missing one.
    if (!row || row.customerId !== customerId) throw notFound();
    return row;
  }

  private async withAddons(db: Db, row: Booking): Promise<BookingRow> {
    return (await this.withAddonsMany([row], db))[0]!;
  }

  private async withAddonsMany(rows: Booking[], db: Db = this.prisma): Promise<BookingRow[]> {
    const addons = rows.length
      ? await db.bookingAddon.findMany({ where: { bookingId: { in: rows.map((r) => r.id) } } })
      : [];
    const numbers = await orderNumbers(db, rows.map((r) => r.orderId));
    const cancelled = rows.filter((r) => r.status === 'CANCELLED').map((r) => r.id);
    const [wallet, online] = cancelled.length
      ? await Promise.all([
        db.walletTransaction.findMany({ where: { bookingId: { in: cancelled } }, select: { bookingId: true, amount: true } }),
        db.gatewayRefund.findMany({ where: { bookingId: { in: cancelled } }, orderBy: { createdAt: 'asc' }, select: { bookingId: true, amount: true, method: true, status: true } }),
      ])
      : [[], []];
    const open = rows.filter((r) => canCustomerCancel(r.status) && r.paidAmount.gt(0)).map((r) => r.id);
    const paid = open.length
      ? await db.payment.findMany({ where: { bookingId: { in: open }, status: 'CONFIRMED', method: { in: ['ONLINE', 'SESSION_PACK'] } }, orderBy: { createdAt: 'asc' }, select: { bookingId: true, amount: true, method: true, reference: true } })
      : [];
    return rows.map((r) => {
      const own = paid.filter((p) => p.bookingId === r.id);
      const byGateway = own.filter((p) => p.method === 'ONLINE' && p.reference);
      return {
        ...r,
        orderNumber: (r.orderId ? numbers.get(r.orderId) : null) ?? null,
        addons: addons.filter((a) => a.bookingId === r.id),
        refunds: [
          ...online.filter((o) => o.bookingId === r.id).map((o): BookingRefundDto => ({
            amount: moneyToApi(o.amount), destination: o.status === 'TO_WALLET' ? 'WALLET' : o.method as 'CARD' | 'TABBY', status: o.status === 'TO_WALLET' ? 'SUCCEEDED' : o.status,
          })),
          ...wallet.filter((w) => w.bookingId === r.id).map((w): BookingRefundDto => ({ amount: moneyToApi(w.amount), destination: 'WALLET', status: 'SUCCEEDED' })),
        ],
        onlinePaid: byGateway.map((p) => p.amount),
        onlineTo: byGateway[0] ? onlineMethodOf(byGateway[0].reference!) : 'CARD',
        sessionPaid: own.filter((p) => p.method === 'SESSION_PACK').reduce((s, p) => s.add(p.amount), new Prisma.Decimal(0)),
      };
    });
  }
}

/** P7: admin status changes that the customer is told about (NO_SHOW is not notified). */
const CUSTOMER_EVENT_FOR_STATUS: Partial<Record<BookingStatus, CustomerEventKind>> = {
  CONFIRMED: 'BOOKING_CONFIRMED',
  CANCELLED: 'BOOKING_CANCELLED',
  COMPLETED: 'BOOKING_COMPLETED',
  ON_THE_WAY: 'BOOKING_ON_THE_WAY',
};

type StaffNoticeKind = 'ASSIGNED' | 'CONFIRMED' | 'RESCHEDULED' | 'REMOVED' | 'CANCELLED';

/** Specialist portal notice (Arabic + English); type STAFF_BOOKING_<kind>, data.bookingId. */
function staffNotice(kind: StaffNoticeKind, bookingId: string, service: string, date: string, time: string) {
  const copy: Record<StaffNoticeKind, [string, string, string, string]> = {
    ASSIGNED: ['حجز جديد في جدولك', `لديك جلسة ${service} يوم ${date} الساعة ${time}.`, 'New booking in your schedule', `You have a ${service} session on ${date} at ${time}.`],
    CONFIRMED: ['تم تأكيد حجز', `تأكدت جلسة ${service} يوم ${date} الساعة ${time}.`, 'Booking confirmed', `Your ${service} session on ${date} at ${time} is confirmed.`],
    RESCHEDULED: ['تغيّر موعد حجز', `أصبح موعد جلسة ${service} يوم ${date} الساعة ${time}.`, 'Booking time changed', `Your ${service} session is now on ${date} at ${time}.`],
    REMOVED: ['حجز نُقل إلى أخصائية أخرى', `جلسة ${service} يوم ${date} الساعة ${time} لم تعد في جدولك.`, 'Booking moved to another specialist', `The ${service} session on ${date} at ${time} is no longer in your schedule.`],
    CANCELLED: ['تم إلغاء حجز', `أُلغيت جلسة ${service} يوم ${date} الساعة ${time}.`, 'Booking cancelled', `The ${service} session on ${date} at ${time} was cancelled.`],
  };
  const [titleAr, bodyAr, titleEn, bodyEn] = copy[kind];
  return { type: `STAFF_BOOKING_${kind}`, titleAr, bodyAr, titleEn, bodyEn, data: { bookingId } };
}

function bookingEvent(kind: CustomerEventKind, b: Booking): CustomerEvent {
  return { kind, customerId: b.customerId, bookingId: b.id, serviceNameAr: b.serviceNameAr, date: fromDbDate(b.date), startTime: b.startTime };
}

/** The refund part of a cancellation notice. */
const refundEvent = (r: RefundResult): Pick<CustomerEvent, 'refunded' | 'refundedOnline' | 'refundTo'> =>
  ({ refunded: moneyToApi(r.wallet), refundedOnline: moneyToApi(r.online), refundTo: r.onlineTo });

/**
 * F2: a cancelled booking gives its coupon use back (releasedAt), in the cancellation transaction, so it no longer
 * counts toward the coupon's limits. COMPLETED / NO_SHOW keep it. Returns whether a redemption was released.
 */
async function releaseCouponRedemption(tx: Prisma.TransactionClient, bookingId: string, now: Date): Promise<boolean> {
  const released = await tx.couponRedemption.updateMany({ where: { bookingId, releasedAt: null }, data: { releasedAt: now } });
  return released.count > 0;
}

/** Customer-facing pricing (also the quote); couponCode is the applied coupon, null when none. */
function toPricingDto(p: PricingBreakdown, couponCode: string | null): BookingQuoteDto['pricing'] {
  return {
    discountableAmount: p.discountableAmount,
    discountAmount: p.discountAmount,
    discountSource: p.discount?.source ?? null,
    couponCode,
    deliveryFee: p.deliveryFee,
    vatRate: p.vatRate,
    vatAmount: p.vatAmount,
    totalPayable: p.totalPayable,
  };
}

const notFound = () => new AppException(ErrorCode.BOOKING_NOT_FOUND, HttpStatus.NOT_FOUND);
type ExtraService = { serviceId: string; nameAr: string; price: Prisma.Decimal; durationMinutes: number };
/** Services added to the visit at checkout, as stored on the booking (empty for older bookings). */
function extraServicesOf(b: Pick<Booking, 'extraServices'>): { serviceId: string; nameAr: string; price: number; durationMinutes: number }[] {
  return Array.isArray(b.extraServices) ? (b.extraServices as unknown as { serviceId: string; nameAr: string; price: number; durationMinutes: number }[]) : [];
}
/** "A ×2 + B": each service once, in order, with its quantity when it repeats. */
function visitName(main: { id: string; nameAr: string }, extras: { serviceId: string; nameAr: string }[]): string {
  const order: { id: string; nameAr: string; n: number }[] = [];
  for (const s of [main, ...extras.map((e) => ({ id: e.serviceId, nameAr: e.nameAr }))]) {
    const hit = order.find((o) => o.id === s.id);
    if (hit) hit.n++;
    else order.push({ ...s, n: 1 });
  }
  return order.map((o) => (o.n > 1 ? `${o.nameAr} ×${o.n}` : o.nameAr)).join(' + ');
}
const extraServiceIdsOf = (b: Pick<Booking, 'extraServices'>) => extraServicesOf(b).map((e) => e.serviceId);
const slotUnavailable = () => new AppException(ErrorCode.BOOKING_SLOT_UNAVAILABLE, HttpStatus.CONFLICT);

function toCustomerDto(b: BookingRow): CustomerBookingDto {
  return {
    id: b.id,
    orderId: b.orderId ?? null,
    orderNumber: b.orderNumber,
    completionCode: b.completionCode ?? null,
    packageId: b.packageId ?? null,
    status: b.status,
    date: fromDbDate(b.date),
    startTime: b.startTime,
    endTime: b.endTime,
    startsAt: b.startsAt.toISOString(),
    endsAt: b.endsAt.toISOString(),
    durationMinutes: b.durationMinutes,
    serviceId: b.serviceId,
    serviceNameAr: b.serviceNameAr,
    branchId: b.branchId,
    addons: b.addons.map((a) => ({ id: a.addonId, nameAr: a.nameAr, price: moneyToApi(a.price), durationMinutes: a.durationMinutes })),
    extraServices: extraServicesOf(b),
    pricing: {
      discountableAmount: moneyToApi(b.discountableAmount),
      discountAmount: moneyToApi(b.discountAmount),
      discountSource: b.discountSource,
      couponCode: b.discountSource === 'COUPON' ? b.discountReference : null,
      deliveryFee: moneyToApi(b.deliveryFee),
      vatRate: Number(b.vatRate),
      vatAmount: moneyToApi(b.vatAmount),
      totalPayable: moneyToApi(b.totalPayable),
    },
    customerNotes: b.customerNotes,
    preferredPaymentMethod: b.preferredPaymentMethod,
    gift: (b.gift as unknown as BookingGiftDto | null) ?? null,
    address: (b.addressSnapshot as Record<string, unknown> | null) ?? null,
    cancelledAt: b.cancelledAt ? b.cancelledAt.toISOString() : null,
    cancellationFeePercent: b.cancellationFeePercent,
    paymentStatus: b.paymentStatus,
    paidAmount: moneyToApi(b.paidAmount),
    remainingAmount: moneyToApi(Prisma.Decimal.max(b.totalPayable.minus(b.paidAmount), 0)),
    refundedAmount: b.refundedAmount ? moneyToApi(b.refundedAmount) : null,
    refunds: b.refunds,
    cancelPreview: cancelPreview(b, new Date()),
    createdAt: b.createdAt.toISOString(),
  };
}

/** What cancelling now would cost and return, so the confirmation can say it before the customer commits. */
function cancelPreview(b: BookingRow, now: Date): CancelPreviewDto | null {
  const fee = customerCancellationFeePercent(b.startsAt, now);
  if (!canCustomerCancel(b.status) || fee === null) return null;
  // Same arithmetic as refundCancelledBooking: a prepaid session goes back to its pack, not back as money.
  const total = refundAmount(b.paidAmount.sub(b.sessionPaid), fee);
  const split = splitRefund(total, b.onlinePaid, fee);
  return { feePercent: fee, refund: moneyToApi(total), wallet: moneyToApi(split.wallet), online: moneyToApi(total.sub(split.wallet)), onlineTo: b.onlineTo };
}

function toAdminDto(b: BookingRow, customer: CustomerContactDto | null, staffName: string | null): AdminBookingDto {
  return {
    ...toCustomerDto(b),
    source: b.source,
    createdByUserId: b.createdByUserId,
    staffName,
    customerId: b.customerId,
    staffId: b.staffId,
    cancelledByUserId: b.cancelledByUserId,
    cancellationReason: b.cancellationReason,
    stageId: b.stageId ?? null,
    availabilityOverridden: b.availabilityOverridden ?? false,
    pricingBreakdown: b.pricingBreakdown,
    customer,
  };
}

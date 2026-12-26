import { HttpStatus, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { Prisma, type Review } from '../generated/prisma/client.js';
import { bookingNumbers } from '../bookings/booking-number.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type {
  AdminReviewDto,
  AdminReviewQueryDto,
  CreateReviewDto,
  PublicReviewDto,
  PublicReviewQueryDto,
  ReviewDto,
  StaffRatingDto,
  UpdateReviewDto,
} from './dto/review.dto.js';
import {
  canModerate,
  editWindowOpen,
  editWindowStart,
  normalizeComment,
  publicFirstName,
  ratingSummary,
  type ReviewModerationTarget,
} from './review-rules.js';

type Tx = Prisma.TransactionClient;

/**
 * W2-F2 reviews (service rating only).
 * - A customer reviews their own booking once, only when it is COMPLETED and PAID (checked under the booking row lock;
 *   the unique booking_id index is the final guard). New reviews are PENDING and never touch the rating cache.
 * - The customer may edit for 7 days while the review is not PUBLISHED (one conditional update, so an edit can never
 *   slip into a review that an admin is publishing at the same moment). An edited HIDDEN review goes back to PENDING
 *   for re-moderation (moderatedAt / moderatedByUserId cleared).
 * - Admins move a review to PUBLISHED or HIDDEN. Each change locks the service row, changes the status with a
 *   compare-and-set, and recomputes Service.rating / reviewsCount from all PUBLISHED reviews in the same transaction
 *   (never incremented), so concurrent moderation of one service runs in order and the cache stays consistent.
 * - Public reads return PUBLISHED reviews with the customer's first name only.
 */
@Injectable()
export class ReviewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // ───────────── Customer ─────────────

  async create(customer: AuthUser, bookingId: string, dto: CreateReviewDto, now: Date = new Date()): Promise<ReviewDto> {
    try {
      const review = await this.prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
        if (locked.length === 0) throw bookingNotFound();
        const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId } });
        if (booking.customerId !== customer.id) throw bookingNotFound(); // same answer as a missing booking
        if (booking.status !== 'COMPLETED') throw new AppException(ErrorCode.REVIEW_BOOKING_NOT_COMPLETED, HttpStatus.CONFLICT);
        if (booking.paymentStatus !== 'PAID') throw new AppException(ErrorCode.REVIEW_BOOKING_NOT_PAID, HttpStatus.CONFLICT);
        if (await tx.review.findUnique({ where: { bookingId } })) throw alreadyExists();
        return tx.review.create({
          data: {
            bookingId,
            customerId: customer.id,
            serviceId: booking.serviceId, // from the booking, never from the request
            staffId: booking.staffId,
            rating: dto.rating,
            comment: normalizeComment(dto.comment),
            status: 'PENDING',
          },
        });
      });
      return toReviewDto(review, now);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw alreadyExists();
      throw e;
    }
  }

  async update(customer: AuthUser, id: string, dto: UpdateReviewDto, now: Date = new Date()): Promise<ReviewDto> {
    if (dto.rating === undefined && dto.comment === undefined) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'rating', errors: ['rating or comment required'] }] });
    }
    // Every edit (re)enters moderation: PENDING stays PENDING, HIDDEN goes back to PENDING with the moderation cleared.
    // Neither status is counted in the rating cache, so the cache is not touched.
    const data: Prisma.ReviewUpdateManyMutationInput = { updatedAt: now, status: 'PENDING', moderatedAt: null, moderatedByUserId: null };
    if (dto.rating !== undefined) data.rating = dto.rating;
    if (dto.comment !== undefined) data.comment = normalizeComment(dto.comment);
    const changed = await this.prisma.review.updateMany({
      where: { id, customerId: customer.id, status: { not: 'PUBLISHED' }, createdAt: { gte: editWindowStart(now) } },
      data,
    });
    if (changed.count !== 1) {
      const existing = await this.prisma.review.findUnique({ where: { id } });
      if (!existing || existing.customerId !== customer.id) throw reviewNotFound();
      if (existing.status === 'PUBLISHED') throw new AppException(ErrorCode.REVIEW_NOT_EDITABLE, HttpStatus.CONFLICT);
      throw new AppException(ErrorCode.REVIEW_EDIT_WINDOW_CLOSED, HttpStatus.CONFLICT);
    }
    return toReviewDto(await this.prisma.review.findUniqueOrThrow({ where: { id } }), now);
  }

  async listMine(customer: AuthUser, now: Date = new Date()): Promise<ReviewDto[]> {
    const rows = await this.prisma.review.findMany({ where: { customerId: customer.id }, orderBy: { createdAt: 'desc' }, take: 200 });
    return rows.map((r) => toReviewDto(r, now));
  }

  // ───────────── Admin ─────────────

  async list(query: AdminReviewQueryDto, now: Date = new Date()): Promise<AdminReviewDto[]> {
    const rows = await this.prisma.review.findMany({
      where: { status: query.status, serviceId: query.serviceId, staffId: query.staffId },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const [names, services, numbers] = await Promise.all([this.userNames(rows), this.serviceNames(rows), bookingNumbers(this.prisma, rows.map((r) => r.bookingId))]);
    return rows.map((r) => toAdminDto(r, names.get(r.customerId) ?? null, services.get(r.serviceId) ?? null, now, numbers));
  }

  async moderate(actor: AuthUser, id: string, status: ReviewModerationTarget, now: Date = new Date()): Promise<AdminReviewDto> {
    const found = await this.prisma.review.findUnique({ where: { id } });
    if (!found) throw reviewNotFound();
    await this.prisma.$transaction(async (tx) => {
      await this.lockService(tx, found.serviceId);
      const current = await tx.review.findUniqueOrThrow({ where: { id } });
      if (!canModerate(current.status, status)) throw invalidTransition();
      // Compare-and-set on the status read under the service lock: a concurrent change makes this a conflict.
      const changed = await tx.review.updateMany({
        where: { id, status: current.status },
        data: { status, moderatedAt: now, moderatedByUserId: actor.id, updatedAt: now },
      });
      if (changed.count !== 1) throw invalidTransition();
      const cache = await this.recomputeServiceRating(tx, current.serviceId);
      // First publication: the specialist hears about it (her rating page shows the review).
      if (status === 'PUBLISHED' && current.status !== 'PUBLISHED' && current.staffId) {
        const staff = await tx.staff.findUnique({ where: { id: current.staffId }, select: { userId: true } });
        if (staff?.userId) {
          await tx.notification.create({ data: {
            userId: staff.userId, type: 'STAFF_REVIEW_PUBLISHED',
            titleAr: 'تقييم جديد لك', bodyAr: `قيّم أحد العملاء جلسته بـ ${current.rating} من 5.`, data: { reviewId: id },
          } });
        }
      }
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: status === 'PUBLISHED' ? 'REVIEW_PUBLISHED' : 'REVIEW_HIDDEN',
        entityType: 'REVIEW',
        entityId: id,
        before: { status: current.status },
        after: { status, serviceId: current.serviceId, serviceRating: Number(cache.rating), serviceReviewsCount: cache.reviewsCount },
      });
    });
    const r = await this.prisma.review.findUniqueOrThrow({ where: { id } });
    const [names, services, numbers] = await Promise.all([this.userNames([r]), this.serviceNames([r]), bookingNumbers(this.prisma, [r.bookingId])]);
    return toAdminDto(r, names.get(r.customerId) ?? null, services.get(r.serviceId) ?? null, now, numbers);
  }

  // ───────────── Public ─────────────

  async listPublic(query: PublicReviewQueryDto): Promise<PublicReviewDto[]> {
    const rows = await this.prisma.review.findMany({
      where: { status: 'PUBLISHED', serviceId: query.serviceId },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const [names, services] = await Promise.all([this.userNames(rows), this.serviceNames(rows)]);
    return rows.map((r) => ({
      id: r.id,
      serviceId: r.serviceId,
      serviceNameAr: services.get(r.serviceId) ?? null,
      customerFirstName: publicFirstName(names.get(r.customerId)),
      rating: r.rating,
      comment: r.comment,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /**
   * Staff portal: the caller's own PUBLISHED reviews (approved by the admin) and their average. Customer full
   * name included (the specialist served her). Errors: STAFF_PROFILE_NOT_FOUND (403).
   */
  async listOwnAsStaff(userId: string): Promise<{ average: number | null; count: number; items: { id: string; rating: number; comment: string | null; serviceNameAr: string | null; customerName: string; sessionDate: string | null; createdAt: string }[] }> {
    const staff = await this.prisma.staff.findUnique({ where: { userId }, select: { id: true, active: true } });
    if (!staff || !staff.active) throw new AppException(ErrorCode.STAFF_PROFILE_NOT_FOUND, HttpStatus.FORBIDDEN);
    const where = { staffId: staff.id, status: 'PUBLISHED' as const };
    const [rows, agg] = await Promise.all([
      this.prisma.review.findMany({ where, orderBy: { createdAt: 'desc' }, take: 100, include: { booking: { select: { date: true } } } }),
      this.prisma.review.aggregate({ where, _avg: { rating: true }, _count: { _all: true } }),
    ]);
    const [names, services] = await Promise.all([this.userNames(rows), this.serviceNames(rows)]);
    return {
      average: agg._avg.rating === null ? null : Math.round(agg._avg.rating * 10) / 10,
      count: agg._count._all,
      items: rows.map((r) => ({
        id: r.id,
        rating: r.rating,
        comment: r.comment,
        serviceNameAr: services.get(r.serviceId) ?? null,
        customerName: names.get(r.customerId)?.trim() || publicFirstName(undefined),
        sessionDate: r.booking?.date ? r.booking.date.toISOString().slice(0, 10) : null,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  // ───────────── Internals ─────────────

  /** Service.rating / reviewsCount from all PUBLISHED reviews of the service (caller holds the service row lock). */
  /** Dashboard: average rating per specialist (all reviews, any status, and published ones only). */
  async staffSummary(): Promise<StaffRatingDto[]> {
    const [all, published, staff] = await Promise.all([
      this.prisma.review.groupBy({ by: ['staffId'], where: { staffId: { not: null } }, _avg: { rating: true }, _count: { _all: true } }),
      this.prisma.review.groupBy({ by: ['staffId'], where: { staffId: { not: null }, status: 'PUBLISHED' }, _avg: { rating: true }, _count: { _all: true } }),
      this.prisma.staff.findMany({ select: { id: true, nameAr: true } }),
    ]);
    const pub = new Map(published.map((p) => [p.staffId, p]));
    const names = new Map(staff.map((s) => [s.id, s.nameAr]));
    const round = (n: number | null) => (n == null ? null : Math.round(n * 10) / 10);
    return all
      .map((a) => ({
        staffId: a.staffId!,
        nameAr: names.get(a.staffId!) ?? '',
        average: round(a._avg.rating),
        count: a._count._all,
        publishedAverage: round(pub.get(a.staffId)?._avg.rating ?? null),
        publishedCount: pub.get(a.staffId)?._count._all ?? 0,
      }))
      .sort((x, y) => (y.average ?? 0) - (x.average ?? 0));
  }

  private async recomputeServiceRating(tx: Tx, serviceId: string) {
    const published = await tx.review.findMany({ where: { serviceId, status: 'PUBLISHED' }, select: { rating: true } });
    const cache = ratingSummary(published.map((p) => p.rating));
    await tx.service.update({ where: { id: serviceId }, data: { rating: cache.rating, reviewsCount: cache.reviewsCount } });
    return cache;
  }

  private async lockService(tx: Tx, serviceId: string): Promise<void> {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM services WHERE id = ${serviceId} FOR UPDATE`;
    if (locked.length === 0) throw new AppException(ErrorCode.SERVICE_NOT_FOUND, HttpStatus.NOT_FOUND);
  }

  private async userNames(rows: Review[]): Promise<Map<string, string>> {
    const ids = [...new Set(rows.map((r) => r.customerId))];
    if (ids.length === 0) return new Map();
    const users = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  private async serviceNames(rows: Review[]): Promise<Map<string, string>> {
    const ids = [...new Set(rows.map((r) => r.serviceId))];
    if (ids.length === 0) return new Map();
    const services = await this.prisma.service.findMany({ where: { id: { in: ids } }, select: { id: true, nameAr: true } });
    return new Map(services.map((s) => [s.id, s.nameAr]));
  }
}

const bookingNotFound = () => new AppException(ErrorCode.BOOKING_NOT_FOUND, HttpStatus.NOT_FOUND);
const reviewNotFound = () => new AppException(ErrorCode.REVIEW_NOT_FOUND, HttpStatus.NOT_FOUND);
const alreadyExists = () => new AppException(ErrorCode.REVIEW_ALREADY_EXISTS, HttpStatus.CONFLICT);
const invalidTransition = () => new AppException(ErrorCode.REVIEW_INVALID_TRANSITION, HttpStatus.CONFLICT);

function toReviewDto(r: Review, now: Date): ReviewDto {
  return {
    id: r.id,
    bookingId: r.bookingId,
    serviceId: r.serviceId,
    rating: r.rating,
    comment: r.comment,
    status: r.status,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    editable: r.status !== 'PUBLISHED' && editWindowOpen(r.createdAt, now),
  };
}

function toAdminDto(r: Review, customerName: string | null, serviceNameAr: string | null, now: Date, numbers: Map<string, number>): AdminReviewDto {
  return {
    ...toReviewDto(r, now),
    orderNumber: numbers.get(r.bookingId) ?? null,
    customerId: r.customerId,
    customerName,
    serviceNameAr,
    staffId: r.staffId,
    moderatedAt: r.moderatedAt ? r.moderatedAt.toISOString() : null,
    moderatedByUserId: r.moderatedByUserId,
  };
}

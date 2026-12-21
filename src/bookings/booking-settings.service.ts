import { HttpStatus, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AvailabilityService } from '../availability/availability.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface BookingSettingsDto {
  allowStaffChoice: boolean;
  /** The specialist must enter the customer's 4-digit code to mark the visit completed. */
  requireCompletionCode: boolean;
}

/** A specialist the customer may pick: name and rating only (management: no photo). */
export interface StaffOptionDto {
  id: string;
  nameAr: string;
  nameEn: string | null;
  /** Average of published reviews of her sessions (1..5, one decimal); null = no reviews yet. */
  rating: number | null;
  reviewsCount: number;
}

const ID = 'default';
const CACHE_MS = 15_000;

@Injectable()
export class BookingSettingsService {
  private cache: { at: number; value: BookingSettingsDto } | null = null;

  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly availability: AvailabilityService) {}

  async get(): Promise<BookingSettingsDto> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.value;
    const row = await this.prisma.bookingSettings.findUnique({ where: { id: ID } });
    const value = { allowStaffChoice: row?.allowStaffChoice ?? false, requireCompletionCode: row?.requireCompletionCode ?? false };
    this.cache = { at: Date.now(), value };
    return value;
  }

  async set(actor: AuthUser, input: Partial<BookingSettingsDto>): Promise<BookingSettingsDto> {
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.bookingSettings.findUnique({ where: { id: ID } });
      const data = {
        ...(input.allowStaffChoice !== undefined ? { allowStaffChoice: input.allowStaffChoice } : {}),
        ...(input.requireCompletionCode !== undefined ? { requireCompletionCode: input.requireCompletionCode } : {}),
        updatedByUserId: actor.id,
      };
      await tx.bookingSettings.upsert({ where: { id: ID }, create: { id: ID, ...data }, update: data });
      await this.audit.record(tx, {
        actorUserId: actor.id, action: 'BOOKING_SETTINGS_UPDATED', entityType: 'BOOKING_SETTINGS', entityId: ID,
        before: { allowStaffChoice: before?.allowStaffChoice ?? false, requireCompletionCode: before?.requireCompletionCode ?? false },
        after: {
          allowStaffChoice: input.allowStaffChoice ?? before?.allowStaffChoice ?? false,
          requireCompletionCode: input.requireCompletionCode ?? before?.requireCompletionCode ?? false,
        },
      });
    });
    this.cache = null;
    return this.get();
  }

  /** Throws STAFF_CHOICE_DISABLED (403) when customers may not pick a specialist. */
  async assertStaffChoiceAllowed(): Promise<void> {
    if (!(await this.get()).allowStaffChoice) throw new AppException(ErrorCode.STAFF_CHOICE_DISABLED, HttpStatus.FORBIDDEN);
  }

  /** Specialists free at that exact time (same checks as booking), with name and rating. */
  async staffOptions(query: { serviceId?: string; packageId?: string; branchId: string; date: string; startTime: string; addonIds?: string[]; extraServiceIds?: string[] }, now = new Date()): Promise<StaffOptionDto[]> {
    await this.assertStaffChoiceAllowed();
    const ids = await this.availability.staffAvailableAt({ ...query, addonIds: query.addonIds ?? [] }, now);
    if (ids.length === 0) return [];
    const [staff, ratings] = await Promise.all([
      this.prisma.staff.findMany({ where: { id: { in: ids } }, select: { id: true, nameAr: true, nameEn: true } }),
      this.prisma.review.groupBy({ by: ['staffId'], where: { staffId: { in: ids }, status: 'PUBLISHED' }, _avg: { rating: true }, _count: { _all: true } }),
    ]);
    const byStaff = new Map(ratings.map((r) => [r.staffId, r]));
    return staff
      .map((s) => {
        const r = byStaff.get(s.id);
        const avg = r?._avg.rating;
        return { id: s.id, nameAr: s.nameAr, nameEn: s.nameEn, rating: avg == null ? null : Math.round(Number(avg) * 10) / 10, reviewsCount: r?._count._all ?? 0 };
      })
      .sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || b.reviewsCount - a.reviewsCount || a.nameAr.localeCompare(b.nameAr, 'ar'));
  }
}

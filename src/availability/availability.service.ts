import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { BUSINESS_TIMEZONE, findShiftOverlap, fromDbDate, isLocalDate, isValidShift, toDbDate, weekdayOf } from '../staff/staff-rules.js';
import {
  BUSINESS_UTC_OFFSET,
  blockedIntervalOnDate,
  computeDayAvailability,
  staffForSlot,
  toInstant,
  type DayAvailabilityInput,
  type Interval,
  type TimeRange,
} from './availability-engine.js';
import type { AvailabilityResponseDto, BranchHoursRangeDto } from './dto/availability.dto.js';

/** Defaults for the beta (not business decisions stored in settings yet). */
export const SLOT_INTERVAL_MINUTES = 30;
export const MIN_LEAD_MINUTES = 60;
export const MAX_DAYS_AHEAD = 60;

/**
 * Busy time of staff members on a local date (existing bookings). There is no bookings table before P4, so the bound
 * implementation returns nothing; P4 replaces it with real bookings (and re-checks inside the booking transaction).
 */
export interface StaffBusySource {
  busyIntervals(staffIds: string[], date: string, excludeBookingId?: string): Promise<Map<string, Interval[]>>;
}
export const STAFF_BUSY_SOURCE = Symbol('STAFF_BUSY_SOURCE');
export class NoBookingsBusySource implements StaffBusySource {
  async busyIntervals(): Promise<Map<string, Interval[]>> {
    return new Map();
  }
}

export interface AvailabilityQuery {
  /** Exactly one of serviceId / packageId (slice 2: a package is one visit with its own duration). */
  serviceId?: string;
  packageId?: string;
  branchId: string;
  date: string;
  addonIds?: string[];
  /** Checkout: more services in the same visit (one specialist who does all of them; minutes added). Not with a package. */
  extraServiceIds?: string[];
  /** Slice 3 (reschedule): the booking being moved does not block its own new time. */
  excludeBookingId?: string;
}

/** P3: customer availability from staff schedules, time off, holidays, branch hours and (later) bookings. */
@Injectable()
export class AvailabilityService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(STAFF_BUSY_SOURCE) private readonly busy: StaffBusySource,
  ) {}

  /** Public slots for one service at one branch on one local date. Never reveals staff identities. */
  async getSlots(query: AvailabilityQuery, now: Date = new Date()): Promise<AvailabilityResponseDto> {
    const { input } = await this.buildDayInput(query, now);
    const day = computeDayAvailability(input);
    if (day.status === 'PAST_DATE' || day.status === 'BEYOND_HORIZON') {
      throw new AppException(ErrorCode.INVALID_DATE_RANGE, HttpStatus.BAD_REQUEST, { reason: day.status, maxDaysAhead: MAX_DAYS_AHEAD });
    }
    return {
      date: query.date,
      timezone: BUSINESS_TIMEZONE,
      utcOffset: BUSINESS_UTC_OFFSET,
      serviceId: query.serviceId ?? null,
      packageId: query.packageId ?? null,
      branchId: query.branchId,
      durationMinutes: input.durationMinutes,
      slotIntervalMinutes: SLOT_INTERVAL_MINUTES,
      status: day.status,
      slots: day.slots.map((s) => ({
        startTime: s.startTime,
        endTime: s.endTime,
        startsAt: s.startsAt,
        endsAt: s.endsAt,
        availableStaffCount: s.staffIds.length,
      })),
    };
  }

  /**
   * For the booking flow (P4): staff ids that can take exactly this start time, after re-validating service, add-ons,
   * branch and date. Must be re-run inside the booking transaction once bookings exist.
   */
  async staffAvailableAt(query: AvailabilityQuery & { startTime: string }, now: Date = new Date()): Promise<string[]> {
    const { input } = await this.buildDayInput(query, now);
    const status = computeDayAvailability(input).status;
    if (status === 'PAST_DATE' || status === 'BEYOND_HORIZON') {
      throw new AppException(ErrorCode.INVALID_DATE_RANGE, HttpStatus.BAD_REQUEST, { reason: status, maxDaysAhead: MAX_DAYS_AHEAD });
    }
    return staffForSlot(input, query.startTime);
  }

  // ───────────── Admin: branch hours ─────────────

  async getBranchHours(branchId: string): Promise<BranchHoursRangeDto[]> {
    await this.assertBranchExists(branchId);
    const rows = await this.prisma.branchHours.findMany({ where: { branchId }, orderBy: [{ weekday: 'asc' }, { startTime: 'asc' }] });
    return rows.map((r) => ({ weekday: r.weekday, startTime: r.startTime, endTime: r.endTime }));
  }

  /** Full replacement (same validation as staff weekly shifts). [] removes the branch-level limit. */
  async setBranchHours(branchId: string, hours: BranchHoursRangeDto[]): Promise<BranchHoursRangeDto[]> {
    await this.assertBranchExists(branchId);
    if (!hours.every(isValidShift)) throw new AppException(ErrorCode.SCHEDULE_INVALID_TIME_RANGE, HttpStatus.BAD_REQUEST);
    const overlap = findShiftOverlap(hours);
    if (overlap) throw new AppException(ErrorCode.SCHEDULE_SHIFT_OVERLAP, HttpStatus.BAD_REQUEST, { indexes: overlap });
    await this.prisma.$transaction(async (tx) => {
      await tx.branchHours.deleteMany({ where: { branchId } });
      if (hours.length > 0) await tx.branchHours.createMany({ data: hours.map((h) => ({ branchId, ...h })) });
    });
    return this.getBranchHours(branchId);
  }

  // ───────────── Data loading ─────────────

  private async assertBranchExists(branchId: string): Promise<void> {
    if (!(await this.prisma.branch.count({ where: { id: branchId } }))) {
      throw new AppException(ErrorCode.BRANCH_NOT_FOUND, HttpStatus.NOT_FOUND);
    }
  }

  /**
   * What is being booked: a service (+ its active add-ons) or a package (slice 2: public package, its own duration, no
   * add-ons). Same visibility rules as the catalog: inactive services or categories make it unavailable.
   */
  async resolveOffer(query: Pick<AvailabilityQuery, 'serviceId' | 'packageId' | 'addonIds' | 'extraServiceIds'>): Promise<{ serviceIds: string[]; durationMinutes: number }> {
    if (Boolean(query.serviceId) === Boolean(query.packageId)) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { reason: 'SERVICE_OR_PACKAGE' });
    }
    const extraIds = query.extraServiceIds ?? [];
    // Quantity: a service may repeat (the main one too); each repeat adds its minutes. Not with a package.
    if (extraIds.length > 0 && query.packageId) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, { fields: [{ field: 'extraServiceIds', errors: ['invalid'] }] });
    }
    if (query.packageId) {
      if ((query.addonIds ?? []).length > 0) throw new AppException(ErrorCode.ADDON_NOT_FOUND, HttpStatus.BAD_REQUEST);
      const pkg = await this.prisma.servicePackage.findUnique({
        where: { id: query.packageId },
        include: { items: { orderBy: { sortOrder: 'asc' }, include: { service: { include: { category: true } } } } },
      });
      if (!pkg || !pkg.active || pkg.items.length === 0 || pkg.items.some((i) => !i.service.active || !i.service.category?.active)) {
        throw new AppException(ErrorCode.PACKAGE_NOT_FOUND, HttpStatus.NOT_FOUND);
      }
      return { serviceIds: pkg.items.map((i) => i.serviceId), durationMinutes: pkg.durationMinutes };
    }
    // Service: public visibility rule (service AND its category active). Add-ons must be active add-ons of it.
    const service = await this.prisma.service.findUnique({ where: { id: query.serviceId }, include: { category: true, addons: true } });
    if (!service || !service.active || !service.category?.active) throw new AppException(ErrorCode.SERVICE_NOT_FOUND, HttpStatus.NOT_FOUND);
    const addonIds = query.addonIds ?? [];
    const addons = addonIds.map((id) => service.addons.find((a) => a.id === id && a.active));
    if (addons.some((a) => !a)) throw new AppException(ErrorCode.ADDON_NOT_FOUND, HttpStatus.BAD_REQUEST);
    const uniqueExtra = [...new Set(extraIds)];
    const extraRows = uniqueExtra.length
      ? await this.prisma.service.findMany({ where: { id: { in: uniqueExtra }, active: true, category: { active: true } }, select: { id: true, durationMinutes: true } })
      : [];
    if (extraRows.length !== uniqueExtra.length) throw new AppException(ErrorCode.SERVICE_NOT_FOUND, HttpStatus.NOT_FOUND);
    const extraMinutes = extraIds.reduce((sum, id) => sum + extraRows.find((e) => e.id === id)!.durationMinutes, 0);
    return {
      // Unique ids: the specialist must do each service once (repeats need no other skill).
      serviceIds: [...new Set([service.id, ...extraIds])],
      durationMinutes: service.durationMinutes + addons.reduce((sum, a) => sum + (a?.durationMinutes ?? 0), 0) + extraMinutes,
    };
  }

  private async buildDayInput(query: AvailabilityQuery, now: Date): Promise<{ input: DayAvailabilityInput }> {
    if (!isLocalDate(query.date)) throw new AppException(ErrorCode.INVALID_DATE_RANGE, HttpStatus.BAD_REQUEST, { reason: 'INVALID_DATE' });

    const { serviceIds, durationMinutes } = await this.resolveOffer(query);

    // Branch: visitor rule (branch AND its city active).
    const branch = await this.prisma.branch.findUnique({ where: { id: query.branchId }, include: { city: true } });
    if (!branch || !branch.active || !branch.city?.active) throw new AppException(ErrorCode.BRANCH_NOT_FOUND, HttpStatus.NOT_FOUND);

    const day = toDbDate(query.date);
    const weekday = weekdayOf(query.date);
    const holiday = await this.prisma.holiday.count({
      where: { active: true, startDate: { lte: day }, endDate: { gte: day }, OR: [{ branchId: null }, { branchId: branch.id }] },
    });
    // Blocked periods of this branch or of all branches overlapping the local day (no new bookings inside them).
    const dayStart = new Date(toInstant(query.date, 0));
    const dayEnd = new Date(toInstant(query.date, 24 * 60));
    const blockedRows = await this.prisma.blockedPeriod.findMany({
      where: { cancelledAt: null, startsAt: { lt: dayEnd }, endsAt: { gt: dayStart }, OR: [{ branchId: null }, { branchId: branch.id }] },
    });
    const blocked = blockedRows.map((b) => blockedIntervalOnDate(query.date, b.startsAt, b.endsAt)).filter((i): i is Interval => i !== null);
    const hourRows = await this.prisma.branchHours.findMany({ where: { branchId: branch.id } });
    const branchHours: TimeRange[] | null = hourRows.length === 0
      ? null
      : hourRows.filter((h) => h.weekday === weekday).map((h) => ({ startTime: h.startTime, endTime: h.endTime }));

    // Staff: active, assigned to this branch, performing this service (for a package: every service in it).
    const performers = await this.prisma.staffService.findMany({ where: { serviceId: { in: serviceIds } } });
    const counts = new Map<string, number>();
    for (const p of performers) counts.set(p.staffId, (counts.get(p.staffId) ?? 0) + 1);
    const qualified = [...counts].filter(([, n]) => n === serviceIds.length).map(([id]) => id);
    const staffRows = await this.prisma.staff.findMany({
      where: { id: { in: qualified }, branchId: branch.id, active: true },
    });
    // Dashboard: daily limits. A full branch offers nobody; a specialist at her own limit is left out.
    const branchFull = branch.maxDailyBookings != null && (await this.prisma.booking.count({
      where: {
        branchId: branch.id, date: day, status: { in: ['PENDING', 'CONFIRMED', 'ON_THE_WAY', 'IN_PROGRESS'] },
        ...(query.excludeBookingId ? { id: { not: query.excludeBookingId } } : {}),
      },
    })) >= branch.maxDailyBookings;
    const allStaffIds = branchFull ? [] : staffRows.map((s) => s.id);
    const [shifts, exceptions, timeOff, busy] = await Promise.all([
      this.prisma.staffWeeklyShift.findMany({ where: { staffId: { in: allStaffIds }, weekday } }),
      this.prisma.staffScheduleException.findMany({ where: { staffId: { in: allStaffIds }, date: day, cancelledAt: null } }),
      this.prisma.staffTimeOff.findMany({ where: { staffId: { in: allStaffIds }, cancelledAt: null, startDate: { lte: day }, endDate: { gte: day } } }),
      this.busy.busyIntervals(allStaffIds, query.date, query.excludeBookingId),
    ]);
    const limitOf = new Map(staffRows.map((s) => [s.id, s.maxDailyBookings]));
    const staffIds = allStaffIds.filter((id) => {
      const max = limitOf.get(id);
      return max == null || (busy.get(id) ?? []).length < max;
    });

    return {
      input: {
        date: query.date,
        now,
        durationMinutes,
        slotIntervalMinutes: SLOT_INTERVAL_MINUTES,
        minLeadMinutes: MIN_LEAD_MINUTES,
        maxDaysAhead: MAX_DAYS_AHEAD,
        branchHours,
        holiday: holiday > 0,
        blocked,
        staff: staffIds.map((id) => ({
          staffId: id,
          shifts: shifts.filter((s) => s.staffId === id).map((s) => ({ startTime: s.startTime, endTime: s.endTime })),
          exception: exceptions.find((e) => e.staffId === id) ?? null,
          timeOff: timeOff
            .filter((t) => t.staffId === id)
            .map((t) => ({ startDate: fromDbDate(t.startDate), endDate: fromDbDate(t.endDate), startTime: t.startTime, endTime: t.endTime })),
          busy: (busy.get(id) ?? []).filter((i) => i.end > i.start),
        })),
      },
    };
  }
}

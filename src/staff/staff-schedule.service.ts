import { HttpStatus, Injectable } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AuditService } from '../audit/audit.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { optionalText } from '../common/validation.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CreateScheduleExceptionDto, CreateTimeOffDto, SetWeeklyScheduleDto } from './dto/staff.dto.js';
import {
  BUSINESS_TIMEZONE,
  checkRange,
  findShiftOverlap,
  fromDbDate,
  isLocalDate,
  isValidShift,
  rangesOverlap,
  riyadhToday,
  toDbDate,
  toMinutes,
  type Shift,
} from './staff-rules.js';
import { lockStaff, StaffService } from './staff.service.js';
import { activeFutureBookings, bookingsInRange, bookingsStranded, loadPlan, staffBookingConflict } from './staff-booking-conflicts.js';

export interface ShiftDto {
  id: string;
  weekday: number;
  startTime: string;
  endTime: string;
}
export interface ScheduleExceptionDto {
  id: string;
  date: string;
  dayOff: boolean;
  startTime: string | null;
  endTime: string | null;
  note: string | null;
  cancelled: boolean;
}
export interface TimeOffDto {
  id: string;
  kind: 'LEAVE' | 'BLOCKED';
  startDate: string;
  endDate: string;
  startTime: string | null;
  endTime: string | null;
  reason: string | null;
  cancelled: boolean;
}
export interface HolidayRefDto {
  id: string;
  nameAr: string;
  nameEn: string | null;
  branchId: string | null;
  startDate: string;
  endDate: string;
}
export interface StaffScheduleDto {
  staffId: string;
  timezone: string;
  from: string;
  weeklyShifts: ShiftDto[];
  exceptions: ScheduleExceptionDto[];
  timeOff: TimeOffDto[];
  holidays: HolidayRefDto[];
}

const shiftOrder = (a: ShiftDto, b: ShiftDto) => a.weekday - b.weekday || toMinutes(a.startTime) - toMinutes(b.startTime);

/**
 * W2 schedules (ADMIN manages; the staff member reads their own): weekly shifts (several per weekday, no overlap),
 * date exceptions, leave / blocked time (no overlapping active records) and the holidays that apply. Records are
 * cancelled, never deleted. Times/dates are Asia/Riyadh local values. Booking conflicts are W4.
 */
@Injectable()
export class StaffScheduleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly staff: StaffService,
  ) {}

  /** Schedule from `from` (default: today in Riyadh): weekly shifts + active exceptions/time off/holidays ending on or after it. */
  async getSchedule(staffId: string, from?: string): Promise<StaffScheduleDto> {
    const staff = await this.prisma.staff.findUnique({ where: { id: staffId }, select: { id: true, branchId: true } });
    if (!staff) throw new AppException(ErrorCode.STAFF_NOT_FOUND, HttpStatus.NOT_FOUND);
    return this.buildSchedule(staff.id, staff.branchId, from);
  }

  /** The caller's own schedule (STAFF). */
  async getOwnSchedule(userId: string, from?: string): Promise<StaffScheduleDto> {
    const own = await this.staff.ownRow(userId);
    return this.buildSchedule(own.id, own.branchId, from);
  }

  private async buildSchedule(staffId: string, branchId: string | null, from?: string): Promise<StaffScheduleDto> {
    if (from !== undefined && !isLocalDate(from)) throw new AppException(ErrorCode.INVALID_DATE_RANGE, HttpStatus.BAD_REQUEST);
    const start = from ?? riyadhToday();
    const fromDate = toDbDate(start);
    const [shifts, exceptions, timeOff, holidays] = await Promise.all([
      this.prisma.staffWeeklyShift.findMany({ where: { staffId } }),
      this.prisma.staffScheduleException.findMany({
        where: { staffId, cancelledAt: null, date: { gte: fromDate } },
        orderBy: { date: 'asc' },
      }),
      this.prisma.staffTimeOff.findMany({
        where: { staffId, cancelledAt: null, endDate: { gte: fromDate } },
        orderBy: { startDate: 'asc' },
      }),
      this.prisma.holiday.findMany({
        where: { active: true, endDate: { gte: fromDate }, OR: [{ branchId: null }, ...(branchId ? [{ branchId }] : [])] },
        orderBy: { startDate: 'asc' },
      }),
    ]);
    return {
      staffId,
      timezone: BUSINESS_TIMEZONE,
      from: start,
      weeklyShifts: shifts.map(toShiftDto).sort(shiftOrder),
      exceptions: exceptions.map(toExceptionDto),
      timeOff: timeOff.map(toTimeOffDto),
      holidays: holidays.map((h) => ({
        id: h.id,
        nameAr: h.nameAr,
        nameEn: h.nameEn,
        branchId: h.branchId,
        startDate: fromDbDate(h.startDate),
        endDate: fromDbDate(h.endDate),
      })),
    };
  }

  /** Replaces the whole weekly schedule. Several shifts per weekday; overlapping shifts are rejected. */
  /**
   * `workScheduleId`: the shared schedule these shifts come from (linked), or null when an admin edits her own hours
   * (which unlinks her from any shared schedule). Undefined = leave the link as it is.
   */
  async setWeekly(actor: AuthUser, staffId: string, dto: SetWeeklyScheduleDto, workScheduleId?: string | null): Promise<ShiftDto[]> {
    const shifts: Shift[] = dto.shifts.map((s) => ({ weekday: s.weekday, startTime: s.startTime, endTime: s.endTime }));
    const invalid = shifts.findIndex((s) => !isValidShift(s));
    if (invalid >= 0) {
      throw new AppException(ErrorCode.SCHEDULE_INVALID_TIME_RANGE, HttpStatus.BAD_REQUEST, { index: invalid });
    }
    const overlap = findShiftOverlap(shifts);
    if (overlap) throw new AppException(ErrorCode.SCHEDULE_SHIFT_OVERLAP, HttpStatus.BAD_REQUEST, { indexes: overlap });

    return this.prisma.$transaction(async (tx) => {
      const staff = await lockStaff(tx, staffId);
      const bookings = await activeFutureBookings(tx, staffId, new Date());
      if (bookings.length > 0) {
        const plan = await loadPlan(tx, staffId);
        const stranded = bookingsStranded(bookings, plan, { ...plan, shifts }, (d) => !plan.exceptions.has(d));
        if (stranded.length > 0) throw staffBookingConflict(stranded);
      }
      const before = (await tx.staffWeeklyShift.findMany({ where: { staffId } })).map(toShiftDto).sort(shiftOrder);
      await tx.staffWeeklyShift.deleteMany({ where: { staffId } });
      if (shifts.length > 0) await tx.staffWeeklyShift.createMany({ data: shifts.map((s) => ({ staffId, ...s })) });
      if (workScheduleId !== undefined) await tx.staff.update({ where: { id: staffId }, data: { workScheduleId } });
      const after = (await tx.staffWeeklyShift.findMany({ where: { staffId } })).map(toShiftDto).sort(shiftOrder);
      const strip = (l: ShiftDto[]) => l.map(({ weekday, startTime, endTime }) => ({ weekday, startTime, endTime }));
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'STAFF_WEEKLY_SCHEDULE_SET',
        entityType: 'STAFF',
        entityId: staffId,
        before: { shifts: strip(before) },
        after: { shifts: strip(after) },
      });
      await this.notifications.notify(tx, staff.userId, {
        type: 'STAFF_SCHEDULE_CHANGED',
        titleAr: 'تحديث جدول العمل',
        bodyAr: 'قامت الإدارة بتحديث جدول عملك الأسبوعي.',
        data: { staffId },
      });
      return after;
    });
  }

  /** One active exception per date: a day off, or custom hours for that date. */
  async createException(actor: AuthUser, staffId: string, dto: CreateScheduleExceptionDto): Promise<ScheduleExceptionDto> {
    if (!isLocalDate(dto.date)) throw new AppException(ErrorCode.INVALID_DATE_RANGE, HttpStatus.BAD_REQUEST);
    const hasTimes = dto.startTime != null || dto.endTime != null;
    if (dto.dayOff ? hasTimes : !isValidShift({ weekday: 0, startTime: dto.startTime ?? '', endTime: dto.endTime ?? '' })) {
      throw new AppException(ErrorCode.SCHEDULE_INVALID_TIME_RANGE, HttpStatus.BAD_REQUEST);
    }
    return this.prisma.$transaction(async (tx) => {
      const staff = await lockStaff(tx, staffId);
      const date = toDbDate(dto.date);
      const taken = await tx.staffScheduleException.findFirst({ where: { staffId, date, cancelledAt: null }, select: { id: true } });
      if (taken) throw new AppException(ErrorCode.SCHEDULE_EXCEPTION_DATE_TAKEN, HttpStatus.CONFLICT, { exceptionId: taken.id });
      // A day off strands every booking of that date; custom hours strand bookings outside them.
      const plan = await loadPlan(tx, staffId);
      const changed = { dayOff: dto.dayOff, startTime: dto.startTime ?? null, endTime: dto.endTime ?? null };
      const after = { ...plan, exceptions: new Map(plan.exceptions).set(dto.date, changed) };
      const stranded = bookingsStranded(await activeFutureBookings(tx, staffId, new Date()), plan, after, (d) => d === dto.date);
      if (stranded.length > 0) throw staffBookingConflict(stranded);
      const row = await tx.staffScheduleException.create({
        data: {
          staffId,
          date,
          dayOff: dto.dayOff,
          startTime: dto.dayOff ? null : dto.startTime,
          endTime: dto.dayOff ? null : dto.endTime,
          note: optionalText(dto.note) ?? null,
        },
      });
      const out = toExceptionDto(row);
      await this.audit.record(tx, { actorUserId: actor.id, action: 'STAFF_EXCEPTION_CREATED', entityType: 'STAFF', entityId: staffId, after: out });
      await this.notifications.notify(tx, staff.userId, {
        type: 'STAFF_SCHEDULE_EXCEPTION',
        titleAr: 'تعديل على جدولك',
        bodyAr: dto.dayOff ? `يوم ${dto.date} إجازة من جدولك.` : `ساعات عملك يوم ${dto.date}: ${dto.startTime}–${dto.endTime}.`,
        data: { staffId, exceptionId: row.id, date: dto.date },
      });
      return out;
    });
  }

  async cancelException(actor: AuthUser, staffId: string, exceptionId: string): Promise<ScheduleExceptionDto> {
    return this.prisma.$transaction(async (tx) => {
      const staff = await lockStaff(tx, staffId);
      const row = await tx.staffScheduleException.findFirst({ where: { id: exceptionId, staffId } });
      if (!row) throw new AppException(ErrorCode.SCHEDULE_EXCEPTION_NOT_FOUND, HttpStatus.NOT_FOUND);
      if (row.cancelledAt) throw new AppException(ErrorCode.ALREADY_CANCELLED, HttpStatus.CONFLICT);
      // Batch 3c: the date falls back to the weekly schedule; refuse if that leaves an active booking uncovered.
      const date = fromDbDate(row.date);
      const bookings = await activeFutureBookings(tx, staffId, new Date());
      if (bookings.length > 0) {
        const plan = await loadPlan(tx, staffId);
        const exceptions = new Map(plan.exceptions);
        exceptions.delete(date);
        const stranded = bookingsStranded(bookings, plan, { ...plan, exceptions }, (d) => d === date);
        if (stranded.length > 0) throw staffBookingConflict(stranded);
      }
      const updated = await tx.staffScheduleException.update({ where: { id: exceptionId }, data: { cancelledAt: new Date() } });
      const out = toExceptionDto(updated);
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'STAFF_EXCEPTION_CANCELLED',
        entityType: 'STAFF',
        entityId: staffId,
        before: toExceptionDto(row),
        after: out,
      });
      await this.notifications.notify(tx, staff.userId, {
        type: 'STAFF_SCHEDULE_EXCEPTION_CANCELLED',
        titleAr: 'إلغاء تعديل على جدولك',
        bodyAr: `أُلغي التعديل الخاص بيوم ${out.date}، ويعود جدولك المعتاد.`,
        data: { staffId, exceptionId, date: out.date },
      });
      return out;
    });
  }

  /** LEAVE = whole days; BLOCKED = whole days or a time range on one day. Overlapping active records are rejected. */
  async createTimeOff(actor: AuthUser, staffId: string, dto: CreateTimeOffDto): Promise<TimeOffDto> {
    const range = { startDate: dto.startDate, endDate: dto.endDate, startTime: dto.startTime ?? null, endTime: dto.endTime ?? null };
    const problem = checkRange(range, dto.kind === 'BLOCKED');
    if (problem) throw new AppException(ErrorCode[problem], HttpStatus.BAD_REQUEST);
    return this.prisma.$transaction(async (tx) => {
      const staff = await lockStaff(tx, staffId);
      const candidates = await tx.staffTimeOff.findMany({
        where: {
          staffId,
          cancelledAt: null,
          startDate: { lte: toDbDate(dto.endDate) },
          endDate: { gte: toDbDate(dto.startDate) },
        },
      });
      const conflicts = candidates.filter((c) => rangesOverlap(range, toRange(c)));
      if (conflicts.length > 0) {
        throw new AppException(ErrorCode.TIME_OFF_OVERLAP, HttpStatus.CONFLICT, { conflictingIds: conflicts.map((c) => c.id) });
      }
      const stranded = bookingsInRange(await activeFutureBookings(tx, staffId, new Date()), range, await loadPlan(tx, staffId));
      if (stranded.length > 0) throw staffBookingConflict(stranded);
      const row = await tx.staffTimeOff.create({
        data: {
          staffId,
          kind: dto.kind,
          startDate: toDbDate(dto.startDate),
          endDate: toDbDate(dto.endDate),
          startTime: range.startTime,
          endTime: range.endTime,
          reason: optionalText(dto.reason) ?? null,
        },
      });
      const out = toTimeOffDto(row);
      await this.audit.record(tx, { actorUserId: actor.id, action: 'STAFF_TIME_OFF_CREATED', entityType: 'STAFF', entityId: staffId, after: out });
      await this.notifications.notify(tx, staff.userId, {
        type: dto.kind === 'LEAVE' ? 'STAFF_LEAVE_ADDED' : 'STAFF_BLOCKED_TIME_ADDED',
        titleAr: dto.kind === 'LEAVE' ? 'إجازة جديدة' : 'وقت محجوب جديد',
        bodyAr:
          dto.kind === 'LEAVE'
            ? `تم تسجيل إجازة لك من ${dto.startDate} إلى ${dto.endDate}.`
            : `تم حجب وقت من جدولك: ${dto.startDate}${range.startTime ? ` ${range.startTime}–${range.endTime}` : ''}${dto.endDate !== dto.startDate ? ` إلى ${dto.endDate}` : ''}.`,
        data: { staffId, timeOffId: row.id },
      });
      return out;
    });
  }

  async cancelTimeOff(actor: AuthUser, staffId: string, timeOffId: string): Promise<TimeOffDto> {
    return this.prisma.$transaction(async (tx) => {
      const staff = await lockStaff(tx, staffId);
      const row = await tx.staffTimeOff.findFirst({ where: { id: timeOffId, staffId } });
      if (!row) throw new AppException(ErrorCode.TIME_OFF_NOT_FOUND, HttpStatus.NOT_FOUND);
      if (row.cancelledAt) throw new AppException(ErrorCode.ALREADY_CANCELLED, HttpStatus.CONFLICT);
      const updated = await tx.staffTimeOff.update({ where: { id: timeOffId }, data: { cancelledAt: new Date() } });
      const out = toTimeOffDto(updated);
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'STAFF_TIME_OFF_CANCELLED',
        entityType: 'STAFF',
        entityId: staffId,
        before: toTimeOffDto(row),
        after: out,
      });
      await this.notifications.notify(tx, staff.userId, {
        type: 'STAFF_TIME_OFF_CANCELLED',
        titleAr: row.kind === 'LEAVE' ? 'إلغاء إجازة' : 'إلغاء وقت محجوب',
        bodyAr: `أُلغي ${row.kind === 'LEAVE' ? 'الإجازة' : 'الوقت المحجوب'} من ${out.startDate} إلى ${out.endDate}.`,
        data: { staffId, timeOffId },
      });
      return out;
    });
  }
}

function toShiftDto(s: { id: string; weekday: number; startTime: string; endTime: string }): ShiftDto {
  return { id: s.id, weekday: s.weekday, startTime: s.startTime, endTime: s.endTime };
}

function toExceptionDto(e: {
  id: string;
  date: Date;
  dayOff: boolean;
  startTime: string | null;
  endTime: string | null;
  note: string | null;
  cancelledAt: Date | null;
}): ScheduleExceptionDto {
  return {
    id: e.id,
    date: fromDbDate(e.date),
    dayOff: e.dayOff,
    startTime: e.startTime,
    endTime: e.endTime,
    note: e.note,
    cancelled: e.cancelledAt !== null,
  };
}

function toRange(t: { startDate: Date; endDate: Date; startTime: string | null; endTime: string | null }) {
  return { startDate: fromDbDate(t.startDate), endDate: fromDbDate(t.endDate), startTime: t.startTime, endTime: t.endTime };
}

function toTimeOffDto(t: {
  id: string;
  kind: 'LEAVE' | 'BLOCKED';
  startDate: Date;
  endDate: Date;
  startTime: string | null;
  endTime: string | null;
  reason: string | null;
  cancelledAt: Date | null;
}): TimeOffDto {
  return { id: t.id, kind: t.kind, ...toRange(t), reason: t.reason, cancelled: t.cancelledAt !== null };
}

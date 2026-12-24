import { HttpStatus } from '@nestjs/common';
import { ACTIVE_BOOKING_STATUSES } from '../bookings/booking-rules.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import type { Prisma } from '../generated/prisma/client.js';
import { staffWorkingIntervals } from '../availability/availability-engine.js';
import { addDays, endMinutes, fromDbDate, rangesOverlap, toMinutes, weekdayOf, type DateTimeRange, type Shift } from './staff-rules.js';

/**
 * Batch 3c: schedule / time-off / deactivation changes must not strand an active booking. All checks run inside the
 * writer's transaction after lockStaff() (SELECT ... FOR UPDATE on the staff row): booking creation takes the same
 * lock and re-checks availability under it, so the two can never commit conflicting data.
 */
export interface BookingSlot {
  id: string;
  date: string;
  startTime: string;
  endTime: string;
}

/** Active (PENDING / CONFIRMED) bookings of the staff member that have not ended yet, in start order. */
export async function activeFutureBookings(tx: Prisma.TransactionClient, staffId: string, now: Date): Promise<BookingSlot[]> {
  const rows = await tx.booking.findMany({
    where: { staffId, status: { in: [...ACTIVE_BOOKING_STATUSES] }, endsAt: { gte: now } },
    select: { id: true, date: true, startTime: true, endTime: true },
    orderBy: { startsAt: 'asc' },
  });
  return rows.map((r) => ({ id: r.id, date: fromDbDate(r.date), startTime: r.startTime, endTime: r.endTime }));
}

/** 409 STAFF_BOOKING_CONFLICT: reassign or cancel these bookings first (the client shows the Arabic message). */
export function staffBookingConflict(bookings: BookingSlot[]): AppException {
  return new AppException(ErrorCode.STAFF_BOOKING_CONFLICT, HttpStatus.CONFLICT, {
    bookings: bookings.map((b) => ({ id: b.id, date: b.date, startTime: b.startTime, endTime: b.endTime })),
  });
}

/** Active exceptions by local date: they replace that day's weekly hours. */
export type ExceptionMap = Map<string, { dayOff: boolean; startTime: string | null; endTime: string | null }>;
export interface WorkPlan {
  shifts: Shift[];
  exceptions: ExceptionMap;
}

export async function loadPlan(tx: Prisma.TransactionClient, staffId: string): Promise<WorkPlan> {
  const [shifts, exceptions] = await Promise.all([
    tx.staffWeeklyShift.findMany({ where: { staffId }, select: { weekday: true, startTime: true, endTime: true } }),
    tx.staffScheduleException.findMany({ where: { staffId, cancelledAt: null }, select: { date: true, dayOff: true, startTime: true, endTime: true } }),
  ]);
  return { shifts, exceptions: new Map(exceptions.map((e) => [fromDbDate(e.date), { dayOff: e.dayOff, startTime: e.startTime, endTime: e.endTime }])) };
}

/** The visit lies inside the work day that starts `offset` days from its own date (-1 = the evening before). */
function coveredBy(b: BookingSlot, plan: WorkPlan, offset: number): boolean {
  const date = addDays(b.date, offset);
  const weekday = weekdayOf(date);
  const start = toMinutes(b.startTime) - offset * 1440;
  const end = endMinutes(b.startTime, b.endTime) - offset * 1440;
  return staffWorkingIntervals({ staffId: '', shifts: plan.shifts.filter((s) => s.weekday === weekday), exception: plan.exceptions.get(date) ?? null, timeOff: [], busy: [] }, date)
    .some((i) => i.start <= start && end <= i.end);
}

export const isCovered = (b: BookingSlot, plan: WorkPlan): boolean => coveredBy(b, plan, 0) || coveredBy(b, plan, -1);

/**
 * Bookings a time-off range would strand. Hours off: whatever they overlap. Whole days: the work days themselves, so a
 * visit at 00:00 at the end of the evening before a leave stays, and one after midnight on its last evening does not.
 */
export function bookingsInRange(bookings: BookingSlot[], range: DateTimeRange, plan: WorkPlan): BookingSlot[] {
  if (range.startTime) return bookings.filter((b) => rangesOverlap({ startDate: b.date, endDate: b.date, startTime: b.startTime, endTime: b.endTime }, range));
  return bookings.filter((b) => {
    const workDate = !coveredBy(b, plan, 0) && coveredBy(b, plan, -1) ? addDays(b.date, -1) : b.date;
    return range.startDate <= workDate && workDate <= range.endDate;
  });
}

/**
 * Bookings a schedule change would leave outside working hours. `always` = dates the change is about: there a booking
 * must fit the new hours; elsewhere only a booking that fitted before and no longer does counts.
 */
export function bookingsStranded(bookings: BookingSlot[], before: WorkPlan, after: WorkPlan, always: (date: string) => boolean): BookingSlot[] {
  return bookings.filter((b) => !isCovered(b, after) && (always(b.date) || isCovered(b, before)));
}

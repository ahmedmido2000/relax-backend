/**
 * P4 pure booking rules (no Nest/Prisma/clock): status transitions, the customer cancellation policy and overlaps.
 * Payment status is not part of these rules (P5).
 */
import type { BookingStatus } from '../generated/prisma/enums.js';

/** Statuses that hold the staff member's time. */
export const ACTIVE_BOOKING_STATUSES: readonly BookingStatus[] = ['PENDING', 'CONFIRMED', 'ON_THE_WAY', 'IN_PROGRESS'];

/** Statuses the customer may still cancel or move herself (before the specialist sets off). */
export const CUSTOMER_CHANGEABLE_STATUSES: readonly BookingStatus[] = ['PENDING', 'CONFIRMED'];

/**
 * Admin transitions. PENDING -> CONFIRMED | CANCELLED; CONFIRMED -> ON_THE_WAY | IN_PROGRESS | COMPLETED | NO_SHOW |
 * CANCELLED; ON_THE_WAY -> IN_PROGRESS | NO_SHOW | CANCELLED; IN_PROGRESS -> COMPLETED.
 * COMPLETED, CANCELLED and NO_SHOW are final.
 */
const ADMIN_TRANSITIONS: Record<BookingStatus, readonly BookingStatus[]> = {
  PENDING: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['ON_THE_WAY', 'IN_PROGRESS', 'COMPLETED', 'NO_SHOW', 'CANCELLED'],
  ON_THE_WAY: ['IN_PROGRESS', 'NO_SHOW', 'CANCELLED'],
  IN_PROGRESS: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
  NO_SHOW: [],
};

export type TransitionProblem = 'INVALID_TRANSITION' | 'NOT_STARTED_YET' | 'TIME_PASSED' | null;

/** Admin status change check. COMPLETED and NO_SHOW are only possible once the booking start time has passed. */
export function checkAdminTransition(from: BookingStatus, to: BookingStatus, startsAt: Date, now: Date): TransitionProblem {
  if (!ADMIN_TRANSITIONS[from].includes(to)) return 'INVALID_TRANSITION';
  // A request nobody confirmed before its start time cannot be confirmed afterwards (only cancelled).
  if (from === 'PENDING' && to === 'CONFIRMED' && now.getTime() >= startsAt.getTime()) return 'TIME_PASSED';
  // A session the staff member already marked as started may be finished at any time (she can start early).
  if ((to === 'COMPLETED' || to === 'NO_SHOW') && from !== 'IN_PROGRESS' && now.getTime() < startsAt.getTime()) return 'NOT_STARTED_YET';
  return null;
}

/**
 * Staff transitions on their own assigned bookings: CONFIRMED -> ON_THE_WAY -> IN_PROGRESS -> COMPLETED, and
 * NO_SHOW from CONFIRMED or ON_THE_WAY. ON_THE_WAY only from 3 hours before the start, IN_PROGRESS from 1 hour before,
 * COMPLETED and NO_SHOW only once the start time has passed.
 * Staff never confirm, cancel or touch PENDING / final bookings.
 */
const STAFF_TRANSITIONS: Partial<Record<BookingStatus, readonly BookingStatus[]>> = {
  CONFIRMED: ['ON_THE_WAY', 'IN_PROGRESS', 'COMPLETED', 'NO_SHOW'],
  ON_THE_WAY: ['IN_PROGRESS', 'NO_SHOW'],
  IN_PROGRESS: ['COMPLETED'],
};
/** Earliest a staff member may set off or start, so a visit days away cannot be closed (and paid commission) today. */
export const STAFF_ON_THE_WAY_MAX_EARLY_MINUTES = 180;
export const STAFF_START_MAX_EARLY_MINUTES = 60;

export function checkStaffTransition(from: BookingStatus, to: BookingStatus, startsAt: Date, now: Date): TransitionProblem {
  if (!(STAFF_TRANSITIONS[from] ?? []).includes(to)) return 'INVALID_TRANSITION';
  const minutesLeft = (startsAt.getTime() - now.getTime()) / 60_000;
  if (to === 'ON_THE_WAY' && minutesLeft > STAFF_ON_THE_WAY_MAX_EARLY_MINUTES) return 'NOT_STARTED_YET';
  if (to === 'IN_PROGRESS' && minutesLeft > STAFF_START_MAX_EARLY_MINUTES) return 'NOT_STARTED_YET';
  // A session the staff member already marked as started may be finished at any time (she can start early).
  if ((to === 'COMPLETED' || to === 'NO_SHOW') && from !== 'IN_PROGRESS' && now.getTime() < startsAt.getTime()) return 'NOT_STARTED_YET';
  return null;
}

/**
 * Customer cancellation policy (backend AGENTS.md business defaults): >= 12 h before the start: no fee;
 * 3-12 h: 50 %; < 3 h: 100 %. After the start time the customer can no longer cancel (null).
 * Only PENDING or CONFIRMED bookings can be cancelled. Admin-initiated cancellation never carries a fee.
 */
export function customerCancellationFeePercent(startsAt: Date, now: Date): number | null {
  const hours = (startsAt.getTime() - now.getTime()) / 3_600_000;
  if (hours <= 0) return null;
  if (hours >= 12) return 0;
  if (hours >= 3) return 50;
  return 100;
}

/** Slice 3: a customer may move an active booking herself only while it is still free to cancel (>= 12 h ahead). */
export const CUSTOMER_RESCHEDULE_MIN_HOURS = 12;
export function canCustomerReschedule(status: BookingStatus, startsAt: Date, now: Date): boolean {
  return CUSTOMER_CHANGEABLE_STATUSES.includes(status) && startsAt.getTime() - now.getTime() >= CUSTOMER_RESCHEDULE_MIN_HOURS * 3_600_000;
}

export const canCustomerCancel = (status: BookingStatus): boolean => CUSTOMER_CHANGEABLE_STATUSES.includes(status);

/** Half-open minute intervals on one local day overlap (touching bookings do not). */
export function minutesOverlap(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end;
}

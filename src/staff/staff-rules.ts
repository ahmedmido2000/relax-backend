/**
 * W2 pure staff/schedule rules (no Nest/Prisma), unit-tested in scripts/staff-rules.test.ts.
 *
 * Business timezone: Asia/Riyadh (UTC+3, no DST). Times are local "HH:mm" strings; dates are local calendar dates
 * "YYYY-MM-DD" stored in Postgres DATE columns. Weekdays: 0 = Sunday … 6 = Saturday (JavaScript getUTCDay of the
 * local date). A shift belongs to the day it starts on and may end after midnight: an end at or before the start is on
 * the next day (16:00-01:00), at most until LATEST_OVERNIGHT_END. "24:00" may also end a shift.
 */
export const BUSINESS_TIMEZONE = 'Asia/Riyadh';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const END_TIME = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MINUTES = 24 * 60;

export const isTime = (v: unknown): v is string => typeof v === 'string' && TIME.test(v);
export const isEndTime = (v: unknown): v is string => typeof v === 'string' && END_TIME.test(v);

/** "HH:mm" -> minutes since midnight. */
export function toMinutes(time: string): number {
  const [h = 0, m = 0] = time.split(':').map(Number);
  return h * 60 + m;
}

/** Latest end of a shift that runs past midnight; a later one is most likely swapped times (18:00-10:00). */
export const LATEST_OVERNIGHT_END = '06:00';

/** End of a range in minutes since the midnight it starts after: an end at or before the start is on the next day. */
export function endMinutes(startTime: string, endTime: string): number {
  const end = toMinutes(endTime);
  return end <= toMinutes(startTime) ? end + DAY_MINUTES : end;
}

/** Start < end on one day, or an end after midnight up to LATEST_OVERNIGHT_END. */
export function isWorkRange(startTime: unknown, endTime: unknown): boolean {
  if (!isTime(startTime) || !isEndTime(endTime) || startTime === endTime) return false;
  return toMinutes(startTime) < toMinutes(endTime) || toMinutes(endTime) <= toMinutes(LATEST_OVERNIGHT_END);
}

/** A real calendar date in "YYYY-MM-DD" form (rejects 2026-02-30). */
export function isLocalDate(v: unknown): v is string {
  if (typeof v !== 'string' || !DATE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** "YYYY-MM-DD" -> Date at UTC midnight (what Prisma stores in a DATE column). */
export function toDbDate(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

/** DATE column value -> "YYYY-MM-DD". */
export function fromDbDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Today's local date in Asia/Riyadh. */
export function riyadhToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** The local date `days` after (or before) a date. */
export function addDays(date: string, days: number): string {
  return fromDbDate(new Date(toDbDate(date).getTime() + days * 86_400_000));
}

/** Weekday (0 = Sunday) of a local date. */
export function weekdayOf(date: string): number {
  return toDbDate(date).getUTCDay();
}

const dayIndex = (date: string) => Math.round(toDbDate(date).getTime() / 86_400_000);

export interface Shift {
  weekday: number;
  startTime: string;
  endTime: string;
}

/** Valid weekday and a non-empty time range (it may end after midnight). */
export function isValidShift(s: Shift): boolean {
  return (
    Number.isInteger(s.weekday) &&
    s.weekday >= 0 &&
    s.weekday <= 6 &&
    isWorkRange(s.startTime, s.endTime)
  );
}

/**
 * First pair of overlapping shifts in the week, or null (a shift past midnight can overlap the next weekday's). Touching shifts (10:00-14:00, 14:00-18:00) are
 * allowed. Returns indexes into the input array.
 */
export function findShiftOverlap(shifts: Shift[]): [number, number] | null {
  const order = shifts.map((s, i) => ({ ...s, i })).sort((a, b) => a.weekday - b.weekday || toMinutes(a.startTime) - toMinutes(b.startTime));
  const from = (s: Shift) => s.weekday * DAY_MINUTES + toMinutes(s.startTime);
  const to = (s: Shift) => s.weekday * DAY_MINUTES + endMinutes(s.startTime, s.endTime);
  const week = 7 * DAY_MINUTES;
  for (let a = 0; a < order.length; a++) for (let b = a + 1; b < order.length; b++) {
    const x = order[a]!;
    const y = order[b]!;
    // The second test: Saturday night running into Sunday, the first day of the week.
    if (from(y) < to(x) || from(x) + week < to(y)) return [x.i, y.i];
  }
  return null;
}

/** A date range, optionally narrowed to a time range (only meaningful on a single day). */
export interface DateTimeRange {
  startDate: string;
  endDate: string;
  startTime?: string | null;
  endTime?: string | null;
}

export type RangeProblem = 'INVALID_DATE_RANGE' | 'SCHEDULE_INVALID_TIME_RANGE' | null;

/**
 * Valid dates with end >= start; times must be given together, only on a single day, with start < end.
 * `allowTimes` = false for whole-day records (leave, holidays).
 */
export function checkRange(r: DateTimeRange, allowTimes: boolean): RangeProblem {
  if (!isLocalDate(r.startDate) || !isLocalDate(r.endDate) || r.endDate < r.startDate) return 'INVALID_DATE_RANGE';
  const hasStart = r.startTime != null;
  const hasEnd = r.endTime != null;
  if (!hasStart && !hasEnd) return null;
  if (!allowTimes || hasStart !== hasEnd || r.startDate !== r.endDate) return 'SCHEDULE_INVALID_TIME_RANGE';
  if (!isTime(r.startTime) || !isEndTime(r.endTime) || toMinutes(r.startTime!) >= toMinutes(r.endTime!)) {
    return 'SCHEDULE_INVALID_TIME_RANGE';
  }
  return null;
}

/** Absolute [start, end) minutes of a valid range (whole days when no times). */
export function rangeMinutes(r: DateTimeRange): [number, number] {
  const start = dayIndex(r.startDate) * DAY_MINUTES + (r.startTime ? toMinutes(r.startTime) : 0);
  const end = r.startTime && r.endTime
    ? dayIndex(r.endDate) * DAY_MINUTES + endMinutes(r.startTime, r.endTime)
    : (dayIndex(r.endDate) + 1) * DAY_MINUTES;
  return [start, end];
}

/** Half-open overlap: ranges that only touch do not overlap. */
export function rangesOverlap(a: DateTimeRange, b: DateTimeRange): boolean {
  const [as, ae] = rangeMinutes(a);
  const [bs, be] = rangeMinutes(b);
  return as < be && bs < ae;
}

/** Whole-number-or-2-decimals percent within 0..100. */
export function isValidCommissionRate(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 && Math.round(v * 100) === v * 100;
}

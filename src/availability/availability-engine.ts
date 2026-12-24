/**
 * P3 pure availability rules (no Nest/Prisma/clock): which start times on one local date can host a booking of a given
 * duration, and which staff members can take each one.
 *
 * Time model (same as src/staff/staff-rules.ts): business timezone Asia/Riyadh (UTC+3, no DST); local dates
 * "YYYY-MM-DD"; local times "HH:mm" ("24:00" may end a range); everything inside a day is minutes since local midnight
 * and every interval is half-open [start, end). Nothing here reads the server timezone or the system clock: "now" is an
 * input, converted with an explicit timezone.
 *
 * A staff member's working time on a date:
 *   active schedule exception for the date ? (dayOff ? nothing : its hours) : that weekday's weekly shifts
 *   minus time off overlapping the date (whole-day time off removes the day)
 *   intersected with the branch opening hours (only when the branch has hours configured)
 *   minus busy intervals (existing bookings; supplied by the caller).
 * A branch holiday on the date closes everything.
 *
 * Shifts, exceptions, leave and holidays belong to the day the work starts on, so a shift that ends after midnight
 * (16:00-01:00) also gives time on the next date. A date is therefore worked out from the day before, the day itself and
 * the day after, all in minutes since the date's own midnight (so before = negative, after midnight = 1440 and more).
 */
import { addDays, BUSINESS_TIMEZONE, endMinutes, isEndTime, isLocalDate, isTime, isWorkRange, riyadhToday, toMinutes } from '../staff/staff-rules.js';

/** Fixed offset of Asia/Riyadh (no daylight saving). Used to publish slot instants. */
export const BUSINESS_UTC_OFFSET = '+03:00';
export const DAY_MINUTES = 24 * 60;

export interface Interval {
  start: number;
  end: number;
}
export interface TimeRange {
  startTime: string;
  endTime: string;
}
/** A time-off record overlapping the date. Times only for single-day partial records. */
export interface TimeOffRecord {
  startDate: string;
  endDate: string;
  startTime?: string | null;
  endTime?: string | null;
}
export interface AdjacentWork {
  shifts: TimeRange[];
  exception?: { dayOff: boolean; startTime?: string | null; endTime?: string | null } | null;
}
export interface StaffDayInput {
  staffId: string;
  /** Weekly shifts for the date's weekday. */
  shifts: TimeRange[];
  /** Active (not cancelled) exception for the date, if any. */
  exception?: { dayOff: boolean; startTime?: string | null; endTime?: string | null } | null;
  /** The same for the day before and the day after (hours that run past midnight). */
  previous?: AdjacentWork;
  next?: AdjacentWork;
  timeOff: TimeOffRecord[];
  /** Existing commitments around the date, minutes since its local midnight. */
  busy: Interval[];
}
export interface DayAvailabilityInput {
  date: string;
  now: Date;
  durationMinutes: number;
  slotIntervalMinutes: number;
  minLeadMinutes: number;
  maxDaysAhead: number;
  /** null = the branch has no structured hours (no branch-level limit). [] = closed that weekday. */
  branchHours: TimeRange[] | null;
  holiday: boolean;
  /** Opening hours and holidays of the day before and the day after. */
  previousDay?: { branchHours: TimeRange[] | null; holiday: boolean };
  nextDay?: { branchHours: TimeRange[] | null; holiday: boolean };
  /** Blocked periods of the branch (or all branches) on the date, minutes since local midnight: no new bookings. */
  blocked?: Interval[];
  staff: StaffDayInput[];
}

export type DayStatus = 'OPEN' | 'PAST_DATE' | 'BEYOND_HORIZON' | 'HOLIDAY';

export interface Slot {
  startTime: string;
  endTime: string;
  startMinute: number;
  /** Instants with the explicit business offset, e.g. 2026-12-01T10:00:00+03:00. */
  startsAt: string;
  endsAt: string;
  staffIds: string[];
}
export interface DayAvailability {
  status: DayStatus;
  slots: Slot[];
}

// ───────────── Interval helpers ─────────────

const clean = (list: Interval[]): Interval[] =>
  list
    .filter((i) => i.end > i.start)
    .sort((a, b) => a.start - b.start)
    .reduce<Interval[]>((acc, i) => {
      const last = acc.at(-1);
      if (last && i.start <= last.end) last.end = Math.max(last.end, i.end);
      else acc.push({ ...i });
      return acc;
    }, []);

export function intersect(a: Interval[], b: Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const x of clean(a)) for (const y of clean(b)) {
    const start = Math.max(x.start, y.start);
    const end = Math.min(x.end, y.end);
    if (end > start) out.push({ start, end });
  }
  return clean(out);
}

export function subtract(from: Interval[], remove: Interval[]): Interval[] {
  let result = clean(from);
  for (const r of clean(remove)) {
    result = result.flatMap((i) => {
      if (r.end <= i.start || r.start >= i.end) return [i];
      const parts: Interval[] = [];
      if (r.start > i.start) parts.push({ start: i.start, end: r.start });
      if (r.end < i.end) parts.push({ start: r.end, end: i.end });
      return parts;
    });
  }
  return result;
}

/** Valid "HH:mm"–"HH:mm"/"24:00" range with start < end, as minutes; null when invalid (ignored, never guessed). */
export function rangeToInterval(r: { startTime?: string | null; endTime?: string | null }): Interval | null {
  if (!isTime(r.startTime) || !isEndTime(r.endTime)) return null;
  const start = toMinutes(r.startTime);
  const end = toMinutes(r.endTime);
  return end > start ? { start, end } : null;
}

/** Working hours as minutes; an end at or before the start is after midnight (16:00-01:00 = 960-1500). */
export function workInterval(r: { startTime?: string | null; endTime?: string | null }): Interval | null {
  if (!isWorkRange(r.startTime, r.endTime)) return null;
  return { start: toMinutes(r.startTime!), end: endMinutes(r.startTime!, r.endTime!) };
}

/** Minutes since midnight -> "HH:mm": "24:00" at the end of the day, then the time on the next day (1470 = "00:30"). */
export const clockTime = (minutes: number): string => fmt(minutes > DAY_MINUTES ? minutes - DAY_MINUTES : minutes);

const shift = (list: Interval[], by: number): Interval[] => list.map((i) => ({ start: i.start + by, end: i.end + by }));

const fmt = (minutes: number): string =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** Local date + minutes -> instant string with the business offset ("24:00" rolls to the next day). */
export function toInstant(date: string, minutes: number): string {
  const ms = Date.parse(`${date}T00:00:00${BUSINESS_UTC_OFFSET}`) + minutes * 60_000;
  const local = new Date(ms + 3 * 60 * 60_000).toISOString().slice(0, 19);
  return `${local}${BUSINESS_UTC_OFFSET}`;
}

/** Minutes since local midnight of `now` in the business timezone (independent of the server timezone). */
export function businessMinutesNow(now: Date): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: BUSINESS_TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}

const dayDiff = (a: string, b: string): number => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

// ───────────── Working time ─────────────

/** Hours of the work day that starts on `date` (may run past 1440), before branch hours and busy time. */
export function staffWorkingIntervals(staff: StaffDayInput, date: string): Interval[] {
  let base: Interval[];
  if (staff.exception) {
    const own = staff.exception.dayOff ? null : workInterval(staff.exception);
    base = own ? [own] : [];
  } else {
    base = staff.shifts.map(workInterval).filter((i): i is Interval => i !== null);
  }
  for (const off of staff.timeOff) {
    if (!(off.startDate <= date && date <= off.endDate)) continue;
    const partial = off.startTime != null || off.endTime != null;
    if (!partial) return [];
    // Partial time off is a single-day record; an unreadable one blocks the whole day rather than being ignored.
    const window = off.startDate === off.endDate ? rangeToInterval(off) : null;
    base = window ? subtract(base, [window]) : [];
  }
  return clean(base);
}

/** Free intervals of one staff member around `input.date` (branch hours, holidays, blocked periods and busy time applied). */
export function staffFreeIntervals(staff: StaffDayInput, input: Pick<DayAvailabilityInput, 'date' | 'branchHours' | 'holiday' | 'previousDay' | 'nextDay' | 'blocked'>): Interval[] {
  const days = [
    { offset: -1, work: staff.previous, day: input.previousDay },
    { offset: 0, work: staff as AdjacentWork | undefined, day: { branchHours: input.branchHours, holiday: input.holiday } as DayAvailabilityInput['previousDay'] },
    { offset: 1, work: staff.next, day: input.nextDay },
  ];
  let free: Interval[] = [];
  let open: Interval[] = [];
  for (const { offset, work, day } of days) {
    const by = offset * DAY_MINUTES;
    if (work && !day?.holiday) {
      const own = { ...staff, shifts: work.shifts, exception: work.exception };
      free.push(...shift(staffWorkingIntervals(own, addDays(input.date, offset)), by));
    }
    open.push(...shift((day?.branchHours ?? []).map(workInterval).filter((i): i is Interval => i !== null), by));
  }
  free = clean(free);
  if (input.branchHours !== null) free = intersect(free, open);
  // A few hours off at the start of a day also cut the shift that began the evening before.
  for (const off of staff.timeOff) {
    const window = off.startDate === off.endDate ? rangeToInterval(off) : null;
    const offset = window ? dayDiff(input.date, off.startDate) : 0;
    if (window && Math.abs(offset) <= 1) free = subtract(free, shift([window], offset * DAY_MINUTES));
  }
  return subtract(subtract(free, input.blocked ?? []), staff.busy);
}

/** A blocked period (instants) as minutes of the local business date, clipped to the day (or to `until` minutes); null if it misses it. */
export function blockedIntervalOnDate(date: string, startsAt: Date, endsAt: Date, until = DAY_MINUTES): Interval | null {
  const dayStart = Date.parse(toInstant(date, 0));
  const start = Math.max(0, Math.floor((startsAt.getTime() - dayStart) / 60_000));
  const end = Math.min(until, Math.ceil((endsAt.getTime() - dayStart) / 60_000));
  return end > start ? { start, end } : null;
}

// ───────────── Slots ─────────────

export function validateDayInput(input: DayAvailabilityInput): string[] {
  const problems: string[] = [];
  if (!isLocalDate(input.date)) problems.push('date');
  if (!(input.now instanceof Date) || Number.isNaN(input.now.getTime())) problems.push('now');
  const posInt = (n: unknown, max: number) => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= max;
  if (!posInt(input.durationMinutes, DAY_MINUTES)) problems.push('durationMinutes');
  if (!posInt(input.slotIntervalMinutes, DAY_MINUTES)) problems.push('slotIntervalMinutes');
  if (!(Number.isInteger(input.minLeadMinutes) && input.minLeadMinutes >= 0)) problems.push('minLeadMinutes');
  if (!(Number.isInteger(input.maxDaysAhead) && input.maxDaysAhead >= 0)) problems.push('maxDaysAhead');
  return problems;
}

/**
 * Start times on a grid of `slotIntervalMinutes` from local midnight where at least one staff member is free for the
 * whole duration (a visit may end after midnight). Past dates and dates beyond the horizon have no slots; a holiday only
 * keeps the end of the evening before. Slots start at least `minLeadMinutes` after `now` (business time). Throws RangeError on invalid input.
 */
export function computeDayAvailability(input: DayAvailabilityInput): DayAvailability {
  const problems = validateDayInput(input);
  if (problems.length > 0) throw new RangeError(`Invalid availability input: ${problems.join(', ')}`);
  const today = riyadhToday(input.now);
  const ahead = dayDiff(today, input.date);
  if (ahead < 0) return { status: 'PAST_DATE', slots: [] };
  if (ahead > input.maxDaysAhead) return { status: 'BEYOND_HORIZON', slots: [] };

  // Also across midnight: at 23:30 with an hour's notice, tomorrow starts at 00:30.
  const earliest = businessMinutesNow(input.now) + input.minLeadMinutes - ahead * DAY_MINUTES;
  const free = input.staff.map((s) => ({ staffId: s.staffId, free: staffFreeIntervals(s, input) }));
  const slots: Slot[] = [];
  for (let start = 0; start < DAY_MINUTES; start += input.slotIntervalMinutes) {
    if (start < earliest) continue;
    const end = start + input.durationMinutes;
    const staffIds = free.filter((s) => s.free.some((i) => i.start <= start && end <= i.end)).map((s) => s.staffId).sort();
    if (staffIds.length === 0) continue;
    slots.push({
      startTime: fmt(start),
      endTime: clockTime(end),
      startMinute: start,
      startsAt: toInstant(input.date, start),
      endsAt: toInstant(input.date, end),
      staffIds,
    });
  }
  return { status: input.holiday && slots.length === 0 ? 'HOLIDAY' : 'OPEN', slots };
}

/** Booking-time check (for P4): staff free for exactly this start time, or [] when the start is not offered. */
export function staffForSlot(input: DayAvailabilityInput, startTime: string): string[] {
  if (!isTime(startTime)) return [];
  return computeDayAvailability(input).slots.find((s) => s.startTime === startTime)?.staffIds ?? [];
}

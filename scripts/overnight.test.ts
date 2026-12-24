/** Hours that end after midnight (16:00-01:00): slots, days off, busy time, conflicts and validation. */
import assert from 'node:assert/strict';
import { AvailabilityService } from '../src/availability/availability.service.js';
import { computeDayAvailability, staffForSlot, type DayAvailabilityInput, type StaffDayInput } from '../src/availability/availability-engine.js';
import { PrismaBookingsBusySource } from '../src/bookings/bookings-busy.source.js';
import { bookingsInRange, bookingsStranded, type BookingSlot, type WorkPlan } from '../src/staff/staff-booking-conflicts.js';
import { findShiftOverlap, isValidShift, rangesOverlap } from '../src/staff/staff-rules.js';
import { FakePrisma } from './support/fake-prisma.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
const NOW = new Date('2026-11-22T06:00:00Z');
const DATE = '2026-12-01'; // Tuesday
const NIGHT = [{ startTime: '16:00', endTime: '01:00' }];
const work = { shifts: NIGHT, exception: null };
const person = (over: Partial<StaffDayInput> = {}): StaffDayInput => ({ staffId: 's1', ...work, previous: work, next: work, timeOff: [], busy: [], ...over });
const day = (over: Partial<DayAvailabilityInput> = {}): DayAvailabilityInput => ({
  date: DATE, now: NOW, durationMinutes: 90, slotIntervalMinutes: 30, minLeadMinutes: 60, maxDaysAhead: 60, branchHours: null, holiday: false, staff: [person()], ...over,
});
const starts = (i: DayAvailabilityInput) => computeDayAvailability(i).slots.map((s) => s.startTime);

await check('a 90-minute visit may start until 23:30 and ends at 01:00 the next day', () => {
  const slots = computeDayAvailability(day()).slots;
  assert.equal(slots[0]!.startTime, '16:00');
  const last = slots.at(-1)!;
  assert.deepEqual([last.startTime, last.endTime, last.startsAt, last.endsAt], ['23:30', '01:00', '2026-12-01T23:30:00+03:00', '2026-12-02T01:00:00+03:00']);
  assert.equal(slots.find((s) => s.startTime === '22:30')!.endTime, '24:00');
});
await check('60 minutes: 00:00 belongs to the evening before; nothing starts later than the closing time allows', () => {
  const s = starts(day({ durationMinutes: 60 }));
  assert.deepEqual([s[0], s[1], s.at(-1)], ['00:00', '16:00', '23:30']);
  assert.ok(!s.includes('00:30'));
});
await check('day off: no evening, but the end of the evening before stays; the next day has no 00:00', () => {
  const off = { shifts: [], exception: null };
  assert.deepEqual(starts(day({ durationMinutes: 60, staff: [person({ shifts: [] })] })), ['00:00']);
  assert.equal(starts(day({ durationMinutes: 60, staff: [person({ previous: off })] }))[0], '16:00');
});
await check('leave and holidays follow the work day the same way', () => {
  const leave = [{ startDate: DATE, endDate: DATE }];
  assert.deepEqual(starts(day({ durationMinutes: 60, staff: [person({ timeOff: leave })] })), ['00:00']);
  assert.equal(starts(day({ durationMinutes: 60, date: '2026-12-02', staff: [person({ timeOff: leave })] }))[0], '16:00');
  const holiday = computeDayAvailability(day({ durationMinutes: 60, holiday: true }));
  assert.deepEqual([holiday.status, holiday.slots.map((s) => s.startTime)], ['OPEN', ['00:00']]);
  assert.equal(computeDayAvailability(day({ holiday: true })).status, 'HOLIDAY');
  assert.equal(starts(day({ durationMinutes: 60, previousDay: { branchHours: null, holiday: true } }))[0], '16:00');
});
await check('hours off just after midnight cut the evening before too', () => {
  const s = starts(day({ staff: [person({ timeOff: [{ startDate: '2026-12-02', endDate: '2026-12-02', startTime: '00:00', endTime: '01:00' }] })] }));
  assert.equal(s.at(-1), '22:30');
});
await check('a visit or a blocked period after midnight blocks the late starts', () => {
  assert.equal(starts(day({ staff: [person({ busy: [{ start: 1440, end: 1500 }] })] })).at(-1), '22:30');
  assert.equal(starts(day({ blocked: [{ start: 1470, end: 1500 }] })).at(-1), '23:00');
  assert.ok(!starts(day({ durationMinutes: 60, staff: [person({ busy: [{ start: -30, end: 30 }] })] })).includes('00:00'));
});
await check('branch closing at 01:00 limits staff who work later; closed evening before removes 00:00', () => {
  const late = { shifts: [{ startTime: '16:00', endTime: '03:00' }], exception: null };
  const branch = { branchHours: NIGHT, holiday: false };
  const i = day({ branchHours: NIGHT, previousDay: branch, nextDay: branch, staff: [person({ ...late, previous: late, next: late })] });
  assert.deepEqual(staffForSlot(i, '23:30'), ['s1']);
  assert.ok(!starts(i).includes('00:00'));
  assert.ok(!starts({ ...i, durationMinutes: 60, previousDay: { branchHours: [], holiday: false } }).includes('00:00'));
});
await check('notice crosses midnight: at 23:30 the 00:00 start is too soon', () => {
  assert.equal(starts(day({ durationMinutes: 60, now: new Date('2026-11-30T20:30:00Z') }))[0], '16:00');
  assert.equal(starts(day({ durationMinutes: 60, now: new Date('2026-11-30T19:30:00Z') }))[0], '00:00');
});
await check('validation: up to 06:00 the next day; overlap with the next weekday, also Saturday into Sunday', () => {
  assert.ok(isValidShift({ weekday: 1, startTime: '16:00', endTime: '01:00' }));
  assert.ok(!isValidShift({ weekday: 1, startTime: '18:00', endTime: '10:00' }));
  const week = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: '16:00', endTime: '01:00' }));
  assert.equal(findShiftOverlap(week), null);
  assert.ok(findShiftOverlap([week[1]!, { weekday: 2, startTime: '00:30', endTime: '08:00' }]));
  assert.ok(findShiftOverlap([week[6]!, { weekday: 0, startTime: '00:00', endTime: '08:00' }]));
  assert.equal(findShiftOverlap([week[6]!, { weekday: 0, startTime: '01:00', endTime: '08:00' }]), null);
  assert.ok(rangesOverlap({ startDate: DATE, endDate: DATE, startTime: '23:30', endTime: '00:30' }, { startDate: '2026-12-02', endDate: '2026-12-02', startTime: '00:00', endTime: '01:00' }));
});
await check('conflicts: late visits are protected on the right work day', () => {
  const plan: WorkPlan = { shifts: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: '16:00', endTime: '01:00' })), exceptions: new Map() };
  const crossing: BookingSlot = { id: 'x', date: DATE, startTime: '23:30', endTime: '00:30' };
  const midnight: BookingSlot = { id: 'm', date: '2026-12-02', startTime: '00:00', endTime: '01:00' };
  const all = [crossing, midnight];
  const ids = (l: BookingSlot[]) => l.map((b) => b.id);
  assert.deepEqual(ids(bookingsInRange(all, { startDate: DATE, endDate: DATE }, plan)), ['x', 'm'], 'leave on the evening');
  assert.deepEqual(ids(bookingsInRange(all, { startDate: '2026-12-02', endDate: '2026-12-02' }, plan)), [], 'leave from the next day');
  const early = { ...plan, shifts: plan.shifts.map((s) => ({ ...s, endTime: '24:00' })) };
  assert.deepEqual(ids(bookingsStranded(all, plan, early, () => true)), ['x', 'm']);
  assert.deepEqual(ids(bookingsStranded(all, plan, plan, () => true)), []);
  const dayOff = { ...plan, exceptions: new Map([[DATE, { dayOff: true, startTime: null, endTime: null }]]) };
  assert.deepEqual(ids(bookingsStranded(all, plan, dayOff, (d) => d === DATE)), ['x', 'm']);
});
await check('service with stored hours and bookings: neighbouring days are loaded', async () => {
  const db = new FakePrisma() as FakePrisma & { branchHours: unknown };
  db.tables.branchHours = [];
  db.branchHours = (db as unknown as { model: (t: string, p: string) => unknown }).model('branchHours', 'bh');
  db.tables.service!.push({ id: 'srv', active: true, durationMinutes: 60, category: { id: 'c', active: true }, addons: [] });
  db.tables.branch!.push({ id: 'br', active: true, city: { id: 'r', active: true } });
  db.tables.staff!.push({ id: 'st', branchId: 'br', active: true, maxDailyBookings: 1 });
  db.tables.staffService!.push({ staffId: 'st', serviceId: 'srv' });
  for (const weekday of [1, 2]) db.tables.staffWeeklyShift!.push({ id: `w${weekday}`, staffId: 'st', weekday, ...NIGHT[0] });
  db.tables.booking!.push({ id: 'b1', staffId: 'st', status: 'CONFIRMED', date: new Date('2026-11-30T00:00:00Z'), startTime: '23:30', endTime: '00:30' });
  const service = new AvailabilityService(db as never, new PrismaBookingsBusySource(db as never));
  const at = async (date: string) => (await service.getSlots({ serviceId: 'srv', branchId: 'br', date }, NOW)).slots.map((s) => s.startTime);
  const tuesday = await at(DATE);
  assert.ok(!tuesday.includes('00:00'), 'the evening-before visit runs until 00:30');
  assert.equal(tuesday.at(-1), '23:30', 'the visit of the day before does not use up the daily limit');
  assert.deepEqual(await at('2026-12-02'), ['00:00'], 'Wednesday is off: only the end of Tuesday');
});
console.log(`\n${passed} overnight checks passed`);

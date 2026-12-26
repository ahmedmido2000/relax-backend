/**
 * P3 availability: pure engine rules plus AvailabilityService on the in-memory FakePrisma.
 * No database, no network, no server, no file writes. Clock is always passed explicitly.
 *   npx tsx scripts/availability.test.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY, ROLES_KEY } from '../src/auth/auth.decorators.js';
import {
  businessMinutesNow,
  computeDayAvailability,
  staffForSlot,
  staffWorkingIntervals,
  toInstant,
  type DayAvailabilityInput,
  type StaffDayInput,
} from '../src/availability/availability-engine.js';
import { AvailabilityController, BranchHoursController } from '../src/availability/availability.controller.js';
import { AvailabilityService, MAX_DAYS_AHEAD, type StaffBusySource } from '../src/availability/availability.service.js';
import { AvailabilityQueryDto, SetBranchHoursDto } from '../src/availability/dto/availability.dto.js';
import { appValidationPipe } from '../src/common/validation.js';
import { weekdayOf } from '../src/staff/staff-rules.js';
import { FakePrisma } from './support/fake-prisma.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
async function rejects(p: Promise<unknown>, code: string, status?: number): Promise<void> {
  await assert.rejects(p, (e: { getResponse?: () => { error?: { code?: string } }; getStatus?: () => number }) => {
    assert.equal(e.getResponse?.().error?.code, code);
    if (status !== undefined) assert.equal(e.getStatus?.(), status);
    return true;
  });
}

// Fixed clock: 2026-11-22 09:00 in Riyadh (06:00 UTC). Target date 2026-12-01.
const NOW = new Date('2026-11-22T06:00:00Z');
const DATE = '2026-12-01';
const WEEKDAY = weekdayOf(DATE);
const staffDay = (over: Partial<StaffDayInput> = {}): StaffDayInput => ({
  staffId: 's1', shifts: [{ startTime: '10:00', endTime: '14:00' }], exception: null, timeOff: [], busy: [], ...over,
});
const day = (over: Partial<DayAvailabilityInput> = {}): DayAvailabilityInput => ({
  date: DATE, now: NOW, durationMinutes: 60, slotIntervalMinutes: 30, minLeadMinutes: 60, maxDaysAhead: 60,
  branchHours: null, holiday: false, staff: [staffDay()], ...over,
});
const starts = (input: DayAvailabilityInput) => computeDayAvailability(input).slots.map((s) => s.startTime);
const m = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

// ───────────── Engine ─────────────

await check('normal day: 30-min grid inside a 10:00-14:00 shift for a 60-min service; explicit +03:00 instants', () => {
  const r = computeDayAvailability(day());
  assert.equal(r.status, 'OPEN');
  assert.deepEqual(r.slots.map((s) => s.startTime), ['10:00', '10:30', '11:00', '11:30', '12:00', '12:30', '13:00']);
  assert.equal(r.slots.at(-1)!.endTime, '14:00');
  assert.equal(r.slots[0]!.startsAt, '2026-12-01T10:00:00+03:00');
  assert.equal(r.slots[0]!.endsAt, '2026-12-01T11:00:00+03:00');
});
await check('several staff and several shifts: union of slots, staff listed per slot', () => {
  const r = computeDayAvailability(day({ staff: [
    staffDay({ staffId: 'a', shifts: [{ startTime: '10:00', endTime: '11:00' }, { startTime: '16:00', endTime: '17:00' }] }),
    staffDay({ staffId: 'b', shifts: [{ startTime: '10:00', endTime: '12:00' }] }),
  ] }));
  assert.deepEqual(r.slots.map((s) => `${s.startTime}:${s.staffIds.join('+')}`), ['10:00:a+b', '10:30:b', '11:00:b', '16:00:a']);
});
await check('unavailable staff: no shift that weekday or no staff at all -> no slots', () => {
  assert.deepEqual(starts(day({ staff: [staffDay({ shifts: [] })] })), []);
  assert.deepEqual(starts(day({ staff: [] })), []);
});
await check('schedule exceptions: day off removes the day; custom hours replace the weekly shifts', () => {
  assert.deepEqual(starts(day({ staff: [staffDay({ exception: { dayOff: true } })] })), []);
  assert.deepEqual(starts(day({ staff: [staffDay({ exception: { dayOff: false, startTime: '18:00', endTime: '19:30' } })] })), ['18:00', '18:30']);
});
await check('time off: whole-day leave removes the day; partial blocked time removes only overlapping slots', () => {
  assert.deepEqual(starts(day({ staff: [staffDay({ timeOff: [{ startDate: '2026-11-30', endDate: '2026-12-02' }] })] })), []);
  const partial = starts(day({ staff: [staffDay({ timeOff: [{ startDate: DATE, endDate: DATE, startTime: '11:00', endTime: '12:00' }] })] }));
  assert.deepEqual(partial, ['10:00', '12:00', '12:30', '13:00'], 'touching 10:00-11:00 and 12:00-13:00 stay');
  assert.deepEqual(starts(day({ staff: [staffDay({ timeOff: [{ startDate: '2026-12-02', endDate: '2026-12-03' }] })] })).length, 7, 'other dates ignored');
  const unreadable = staffWorkingIntervals(staffDay({ timeOff: [{ startDate: DATE, endDate: '2026-12-02', startTime: '11:00', endTime: '12:00' }] }), DATE);
  assert.deepEqual(unreadable, [], 'an invalid partial record blocks the day instead of being ignored');
});
await check('holiday closes the whole day', () => {
  const r = computeDayAvailability(day({ holiday: true }));
  assert.equal(r.status, 'HOLIDAY');
  assert.deepEqual(r.slots, []);
});
await check('branch hours: intersected when configured; [] = closed that weekday; null = no branch limit', () => {
  assert.deepEqual(starts(day({ branchHours: [{ startTime: '11:00', endTime: '13:00' }] })), ['11:00', '11:30', '12:00']);
  assert.deepEqual(starts(day({ branchHours: [] })), []);
  assert.equal(starts(day({ branchHours: null })).length, 7);
});
await check('overlapping bookings: busy time blocks overlapping slots; back-to-back slots stay available', () => {
  const r = starts(day({ staff: [staffDay({ busy: [{ start: m('11:00'), end: m('12:00') }] })] }));
  assert.deepEqual(r, ['10:00', '12:00', '12:30', '13:00']);
  const two = computeDayAvailability(day({ staff: [
    staffDay({ staffId: 'a', busy: [{ start: m('10:00'), end: m('14:00') }] }),
    staffDay({ staffId: 'b' }),
  ] }));
  assert.ok(two.slots.every((s) => s.staffIds.join() === 'b'), 'a fully booked staff member is never offered');
});
await check('duration: longer than the free window -> nothing; add-on minutes shrink the offer', () => {
  assert.deepEqual(starts(day({ durationMinutes: 241 })), []);
  assert.deepEqual(starts(day({ durationMinutes: 240 })), ['10:00']);
  assert.deepEqual(starts(day({ durationMinutes: 90 })), ['10:00', '10:30', '11:00', '11:30', '12:00', '12:30']);
});
await check('"24:00" shift end: last slot ends at next-day 00:00 instant', () => {
  const r = computeDayAvailability(day({ staff: [staffDay({ shifts: [{ startTime: '22:00', endTime: '24:00' }] })] }));
  assert.deepEqual(r.slots.map((s) => s.startTime), ['22:00', '22:30', '23:00']);
  assert.equal(r.slots.at(-1)!.endTime, '24:00');
  assert.equal(r.slots.at(-1)!.endsAt, '2026-12-02T00:00:00+03:00');
});
await check('dates: past -> PAST_DATE; beyond horizon -> BEYOND_HORIZON; exactly at horizon -> open', () => {
  assert.equal(computeDayAvailability(day({ date: '2026-11-21' })).status, 'PAST_DATE');
  assert.equal(computeDayAvailability(day({ date: '2027-01-22' })).status, 'BEYOND_HORIZON'); // 61 days
  assert.equal(computeDayAvailability(day({ date: '2027-01-21' })).status, 'OPEN'); // 60 days
});
await check('today: slots start at least minLeadMinutes after now (business time)', () => {
  const now = new Date('2026-12-01T07:15:00Z'); // 10:15 in Riyadh
  assert.equal(businessMinutesNow(now), m('10:15'));
  assert.deepEqual(starts(day({ now })), ['11:30', '12:00', '12:30', '13:00']);
  assert.deepEqual(starts(day({ now, minLeadMinutes: 0 })), ['10:30', '11:00', '11:30', '12:00', '12:30', '13:00']);
});
await check('timezone boundary: 21:30 UTC is already the next local day in Riyadh; result independent of process TZ', () => {
  const lateUtc = new Date('2026-11-30T21:30:00Z'); // 2026-12-01 00:30 Riyadh
  assert.equal(computeDayAvailability(day({ now: lateUtc, date: '2026-11-30' })).status, 'PAST_DATE');
  assert.equal(computeDayAvailability(day({ now: lateUtc })).status, 'OPEN');
  const reference = JSON.stringify(computeDayAvailability(day({ now: lateUtc })));
  const original = process.env.TZ;
  for (const tz of ['America/Los_Angeles', 'Pacific/Kiritimati', 'UTC']) {
    process.env.TZ = tz;
    assert.equal(JSON.stringify(computeDayAvailability(day({ now: lateUtc }))), reference, tz);
  }
  process.env.TZ = original;
  assert.equal(toInstant('2026-12-31', m('23:30')), '2026-12-31T23:30:00+03:00');
});
await check('invalid inputs: bad date / duration / interval / clock throw; malformed shift strings are ignored', () => {
  for (const bad of [{ date: '2026-02-30' }, { durationMinutes: 0 }, { durationMinutes: 1.5 }, { slotIntervalMinutes: -30 }, { now: new Date('x') }]) {
    assert.throws(() => computeDayAvailability(day(bad as Partial<DayAvailabilityInput>)), RangeError, JSON.stringify(bad));
  }
  assert.deepEqual(starts(day({ staff: [staffDay({ shifts: [{ startTime: '14:00', endTime: '10:00' }, { startTime: '9:00', endTime: '12:00' }] })] })), []);
});
await check('staffForSlot (booking check): staff for an offered start; [] for unaligned, unavailable or bad time', () => {
  const input = day({ staff: [staffDay({ staffId: 'a' }), staffDay({ staffId: 'b', busy: [{ start: m('10:00'), end: m('11:00') }] })] });
  assert.deepEqual(staffForSlot(input, '10:00'), ['a']);
  assert.deepEqual(staffForSlot(input, '11:00'), ['a', 'b']);
  assert.deepEqual(staffForSlot(input, '10:15'), []);
  assert.deepEqual(staffForSlot(input, '13:30'), []);
  assert.deepEqual(staffForSlot(input, '25:00'), []);
});
await check('engine does not mutate its input', () => {
  const input = day({ staff: [staffDay({ busy: [{ start: 600, end: 660 }] })] });
  const snapshot = structuredClone(input);
  computeDayAvailability(input);
  assert.deepEqual(input, snapshot);
});

// ───────────── Service on the in-memory database ─────────────

class P3Fake extends FakePrisma {
  branchHours: FakePrisma['user'];
  constructor() {
    super();
    this.tables.branchHours = [];
    this.branchHours = (this as unknown as { model: (t: string, p: string) => FakePrisma['user'] }).model('branchHours', 'bh');
  }
}
const d = (s: string) => new Date(`${s}T00:00:00Z`);
function world(busy?: StaffBusySource) {
  const db = new P3Fake();
  const category = { id: 'cat', active: true };
  db.tables.service!.push(
    { id: 'srv', active: true, durationMinutes: 60, category, addons: [{ id: 'add-1', active: true, durationMinutes: 30 }, { id: 'add-off', active: false, durationMinutes: 15 }] },
    { id: 'srv-hidden', active: true, durationMinutes: 60, category: { id: 'c2', active: false }, addons: [] },
    { id: 'srv-off', active: false, durationMinutes: 60, category, addons: [] },
  );
  db.tables.branch!.push(
    { id: 'br', active: true, city: { id: 'riyadh', active: true } },
    { id: 'br-other', active: true, city: { id: 'riyadh', active: true } },
    { id: 'br-off', active: false, city: { id: 'riyadh', active: true } },
    { id: 'br-city-off', active: true, city: { id: 'x', active: false } },
  );
  db.tables.staff!.push(
    { id: 'st-a', branchId: 'br', active: true },
    { id: 'st-b', branchId: 'br', active: true },
    { id: 'st-other-branch', branchId: 'br-other', active: true },
    { id: 'st-inactive', branchId: 'br', active: false },
    { id: 'st-no-service', branchId: 'br', active: true },
  );
  for (const staffId of ['st-a', 'st-b', 'st-other-branch', 'st-inactive']) db.tables.staffService!.push({ staffId, serviceId: 'srv' });
  for (const staffId of ['st-a', 'st-b', 'st-other-branch', 'st-inactive', 'st-no-service']) {
    db.tables.staffWeeklyShift!.push({ id: `sh-${staffId}`, staffId, weekday: WEEKDAY, startTime: '10:00', endTime: '12:00' });
  }
  const service = new AvailabilityService(db as never, busy ?? { busyIntervals: async () => new Map() });
  return { db, service };
}
const q = (over: Record<string, unknown> = {}) => ({ serviceId: 'srv', branchId: 'br', date: DATE, ...over });

await check('service: real slots from staff of this branch who perform the service; counts only, no staff identities', async () => {
  const { service } = world();
  const r = await service.getSlots(q(), NOW);
  assert.equal(r.status, 'OPEN');
  assert.equal(r.timezone, 'Asia/Riyadh');
  assert.equal(r.utcOffset, '+03:00');
  assert.equal(r.durationMinutes, 60);
  assert.deepEqual(r.slots.map((s) => `${s.startTime}x${s.availableStaffCount}`), ['10:00x2', '10:30x2', '11:00x2']);
  const json = JSON.stringify(r);
  assert.ok(!/st-a|st-b|staffIds/.test(json), 'no staff ids in the public response');
});
await check('service: other-branch, inactive and non-performing staff are excluded', async () => {
  const { service } = world();
  assert.deepEqual(await service.staffAvailableAt({ ...q(), startTime: '10:00' }, NOW), ['st-a', 'st-b']);
});
await check('service: add-ons extend the duration; unknown or inactive add-on -> 400 ADDON_NOT_FOUND', async () => {
  const { service } = world();
  const r = await service.getSlots(q({ addonIds: ['add-1'] }), NOW);
  assert.equal(r.durationMinutes, 90);
  assert.deepEqual(r.slots.map((s) => s.startTime), ['10:00', '10:30']);
  await rejects(service.getSlots(q({ addonIds: ['add-off'] }), NOW), 'ADDON_NOT_FOUND', 400);
  await rejects(service.getSlots(q({ addonIds: ['nope'] }), NOW), 'ADDON_NOT_FOUND', 400);
});
await check('service: inactive / hidden / unknown service and branch -> 404', async () => {
  const { service } = world();
  for (const serviceId of ['srv-off', 'srv-hidden', 'ghost']) await rejects(service.getSlots(q({ serviceId }), NOW), 'SERVICE_NOT_FOUND', 404);
  for (const branchId of ['br-off', 'br-city-off', 'ghost']) await rejects(service.getSlots(q({ branchId }), NOW), 'BRANCH_NOT_FOUND', 404);
});
await check('service: global and branch holidays close the day; other-branch and inactive holidays do not', async () => {
  const w = world();
  w.db.tables.holiday!.push({ id: 'h1', branchId: 'br-other', startDate: d(DATE), endDate: d(DATE), active: true });
  w.db.tables.holiday!.push({ id: 'h2', branchId: null, startDate: d('2026-11-30'), endDate: d('2026-12-02'), active: false });
  assert.equal((await w.service.getSlots(q(), NOW)).status, 'OPEN');
  w.db.tables.holiday!.push({ id: 'h3', branchId: 'br', startDate: d(DATE), endDate: d(DATE), active: true });
  const closed = await w.service.getSlots(q(), NOW);
  assert.equal(closed.status, 'HOLIDAY');
  assert.deepEqual(closed.slots, []);
  const w2 = world();
  w2.db.tables.holiday!.push({ id: 'h4', branchId: null, startDate: d('2026-11-30'), endDate: d('2026-12-02'), active: true });
  assert.equal((await w2.service.getSlots(q(), NOW)).status, 'HOLIDAY');
});
await check('service: exceptions and time off apply; cancelled ones are ignored', async () => {
  const w = world();
  w.db.tables.staffScheduleException!.push({ id: 'e1', staffId: 'st-a', date: d(DATE), dayOff: true, cancelledAt: null });
  w.db.tables.staffTimeOff!.push({ id: 't1', staffId: 'st-b', startDate: d(DATE), endDate: d(DATE), startTime: '10:00', endTime: '11:00', cancelledAt: null });
  w.db.tables.staffTimeOff!.push({ id: 't2', staffId: 'st-b', startDate: d(DATE), endDate: d(DATE), startTime: null, endTime: null, cancelledAt: new Date() });
  const r = await w.service.getSlots(q(), NOW);
  assert.deepEqual(r.slots.map((s) => `${s.startTime}x${s.availableStaffCount}`), ['11:00x1']);
});
await check('service: busy source (bookings) prevents overlapping assignments', async () => {
  const busy: StaffBusySource = { busyIntervals: async (ids) => new Map(ids.filter((i) => i === 'st-a').map((i) => [i, [{ start: 600, end: 720 }]])) };
  const { service } = world(busy);
  const r = await service.getSlots(q(), NOW);
  assert.ok(r.slots.every((s) => s.availableStaffCount === 1));
  assert.deepEqual(await service.staffAvailableAt({ ...q(), startTime: '10:00' }, NOW), ['st-b']);
});
await check('staff options: every active specialist of the branch, free first, the others with the reason', async () => {
  const list = async (w: ReturnType<typeof world>, over: Record<string, unknown> = {}, now = NOW) =>
    Object.fromEntries((await w.service.staffOptions({ ...q(), startTime: '10:00', ...over } as never, undefined, now)).map((s) => [s.staffId, s.reason]));
  assert.deepEqual(await list(world()), { 'st-a': null, 'st-b': null, 'st-no-service': 'NOT_QUALIFIED' });
  assert.deepEqual(await list(world(), { startTime: '20:00' }), { 'st-a': 'OUTSIDE_SHIFT', 'st-b': 'OUTSIDE_SHIFT', 'st-no-service': 'NOT_QUALIFIED' });
  const w = world({ busyIntervals: async () => new Map([['st-b', [{ start: 600, end: 660 }]]]) });
  w.db.tables.staffScheduleException!.push({ id: 'e1', staffId: 'st-a', date: d(DATE), dayOff: true, cancelledAt: null });
  assert.deepEqual(await list(w), { 'st-a': 'TIME_OFF', 'st-b': 'BUSY', 'st-no-service': 'NOT_QUALIFIED' });
  assert.deepEqual((await w.service.staffOptions({ ...q(), startTime: '11:00' } as never, undefined, NOW)).map((s) => s.staffId)[0], 'st-b', 'free first');
  const leave = world();
  leave.db.tables.staffTimeOff!.push({ id: 't1', staffId: 'st-a', startDate: d(DATE), endDate: d(DATE), startTime: null, endTime: null, cancelledAt: null });
  assert.equal((await list(leave))['st-a'], 'TIME_OFF');
  assert.equal((await list(world(), {}, new Date('2026-12-01T06:30:00Z')))['st-a'], 'TOO_SOON', '09:30 in Riyadh is under an hour before 10:00');
  await rejects(world().service.staffOptions({ ...q(), startTime: '10:00' } as never, ['br-other'], NOW), 'BRANCH_SCOPE_FORBIDDEN', 403);
  await rejects(world().service.staffOptions({ serviceId: 'srv', date: DATE, startTime: '10:00' } as never, undefined, NOW), 'VALIDATION_FAILED', 400);
});
await check('service: invalid, past and beyond-horizon dates -> 400 INVALID_DATE_RANGE', async () => {
  const { service } = world();
  await rejects(service.getSlots(q({ date: '2026-02-30' }), NOW), 'INVALID_DATE_RANGE', 400);
  await rejects(service.getSlots(q({ date: '2026-11-21' }), NOW), 'INVALID_DATE_RANGE', 400);
  await rejects(service.getSlots(q({ date: '2027-06-01' }), NOW), 'INVALID_DATE_RANGE', 400);
  assert.equal(MAX_DAYS_AHEAD, 60);
});
await check('branch hours (admin): validated full replacement, then applied to availability', async () => {
  const { db, service } = world();
  await rejects(service.setBranchHours('br', [{ weekday: WEEKDAY, startTime: '12:00', endTime: '11:00' }]), 'SCHEDULE_INVALID_TIME_RANGE', 400);
  await rejects(service.setBranchHours('br', [
    { weekday: WEEKDAY, startTime: '10:00', endTime: '12:00' }, { weekday: WEEKDAY, startTime: '11:00', endTime: '13:00' },
  ]), 'SCHEDULE_SHIFT_OVERLAP', 400);
  await rejects(service.setBranchHours('ghost', []), 'BRANCH_NOT_FOUND', 404);
  assert.equal(db.tables.branchHours!.length, 0, 'rejected writes change nothing');
  await service.setBranchHours('br', [{ weekday: WEEKDAY, startTime: '10:30', endTime: '24:00' }]);
  assert.deepEqual((await service.getSlots(q(), NOW)).slots.map((s) => s.startTime), ['10:30', '11:00']);
  await service.setBranchHours('br', [{ weekday: (WEEKDAY + 1) % 7, startTime: '10:00', endTime: '20:00' }]);
  assert.deepEqual((await service.getSlots(q(), NOW)).slots, [], 'hours configured, but closed on this weekday');
  assert.deepEqual(await service.setBranchHours('br', []), []);
  assert.equal((await service.getSlots(q(), NOW)).slots.length, 3, '[] removes the branch-level limit');
});

// ───────────── Validation and authorization ─────────────

await check('request validation: date format, add-on list parsing, unknown fields; branch hours body', async () => {
  const body = (metatype: unknown, type: 'query' | 'body' = 'query') => ({ type, metatype: metatype as never });
  const bad = (v: unknown, t: unknown, type?: 'query' | 'body') => assert.rejects(Promise.resolve().then(() => appValidationPipe.transform(v, body(t, type))));
  const ok = (await appValidationPipe.transform({ serviceId: 'srv', branchId: 'br', date: DATE, addonIds: 'add-1, add-2' }, body(AvailabilityQueryDto))) as AvailabilityQueryDto;
  assert.deepEqual(ok.addonIds, ['add-1', 'add-2']);
  await bad({ serviceId: 'srv', branchId: 'br', date: '1-12-2026' }, AvailabilityQueryDto);
  await bad({ serviceId: 'srv', branchId: 'br', date: DATE, staffId: 'st-a' }, AvailabilityQueryDto);
  await bad({ serviceId: '', branchId: 'br', date: DATE }, AvailabilityQueryDto);
  await bad({ serviceId: 'srv', branchId: 'br', date: DATE, addonIds: 'a,a' }, AvailabilityQueryDto);
  await bad({ hours: [{ weekday: 7, startTime: '10:00', endTime: '11:00' }] }, SetBranchHoursDto, 'body');
  await bad({ hours: [{ weekday: 1, startTime: '10:00', endTime: '25:00' }] }, SetBranchHoursDto, 'body');
});
await check('routes: slots are public (read-only GET); branch hours are ADMIN-only', () => {
  const reflector = new Reflector();
  assert.equal(reflector.get(IS_PUBLIC_KEY, AvailabilityController.prototype.slots), true);
  assert.deepEqual(reflector.getAllAndOverride(ROLES_KEY, [BranchHoursController.prototype.set, BranchHoursController]), ['ADMIN']);
  assert.deepEqual(reflector.getAllAndOverride(ROLES_KEY, [BranchHoursController.prototype.get, BranchHoursController]), ['ADMIN']);
  assert.ok(!reflector.get(IS_PUBLIC_KEY, BranchHoursController.prototype.set));
  assert.ok(!reflector.get(IS_PUBLIC_KEY, AvailabilityController.prototype.staff));
  assert.deepEqual(reflector.get(ROLES_KEY, AvailabilityController.prototype.staff), ['ADMIN']);
});

console.log(`\n${passed} checks passed`);

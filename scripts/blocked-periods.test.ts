/**
 * Blocked periods on the in-memory FakePrisma: closures with exact times for one branch or all branches. They remove
 * slots for customers (GET /availability/slots) and for the booking re-check (staffAvailableAt), never touch existing
 * bookings (listed for follow-up), are cancelled (not deleted), audited, and use the holiday permissions.
 *   npx tsx scripts/blocked-periods.test.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Reflector } from '@nestjs/core';
import { AuditService } from '../src/audit/audit.service.js';
import { ROLES_KEY, type AuthUser } from '../src/auth/auth.decorators.js';
import { blockedIntervalOnDate, computeDayAvailability } from '../src/availability/availability-engine.js';
import { AvailabilityService } from '../src/availability/availability.service.js';
import { appValidationPipe } from '../src/common/validation.js';
import { BlockedPeriodsController } from '../src/holidays/blocked-periods.controller.js';
import { BlockedPeriodsService, localInstant } from '../src/holidays/blocked-periods.service.js';
import { CreateBlockedPeriodDto } from '../src/holidays/dto/blocked-period.dto.js';
import { PERMISSIONS_KEY } from '../src/rbac/permissions.decorator.js';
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

const DATE = '2026-12-01'; // Tuesday
const WEEKDAY = 2;
const NOW = new Date('2026-11-22T06:00:00Z');
const admin: AuthUser = { id: 'adm', role: 'ADMIN' };
const at = (date: string, time: string) => localInstant(date, time);

class BlockFake extends FakePrisma {
  branchHours: FakePrisma['user'];
  constructor() {
    super();
    this.tables.branchHours = [];
    this.branchHours = (this as unknown as { model: (t: string, p: string) => FakePrisma['user'] }).model('branchHours', 'bh');
  }
}
function world() {
  const db = new BlockFake();
  db.tables.service!.push({ id: 'srv', active: true, durationMinutes: 60, category: { id: 'cat', active: true }, addons: [] });
  db.tables.branch!.push(
    { id: 'br', nameAr: 'فرع الشمال', active: true, city: { id: 'riyadh', active: true } },
    { id: 'br-other', nameAr: 'فرع الجنوب', active: true, city: { id: 'riyadh', active: true } },
  );
  db.tables.staff!.push({ id: 'st-a', branchId: 'br', active: true, commissionRate: 30 }, { id: 'st-b', branchId: 'br', active: true, commissionRate: 30 });
  for (const staffId of ['st-a', 'st-b']) {
    db.tables.staffService!.push({ staffId, serviceId: 'srv' });
    db.tables.staffWeeklyShift!.push({ id: `sh-${staffId}`, staffId, weekday: WEEKDAY, startTime: '10:00', endTime: '12:00' });
  }
  const availability = new AvailabilityService(db as never, { busyIntervals: async () => new Map() });
  const periods = new BlockedPeriodsService(db as never, new AuditService(db as never));
  const block = (id: string, branchId: string | null, start: [string, string], end: [string, string], over: Record<string, unknown> = {}) =>
    db.tables.blockedPeriod!.push({ id, branchId, startsAt: at(...start), endsAt: at(...end), reason: null, createdByUserId: 'adm', cancelledAt: null, createdAt: NOW, updatedAt: NOW, ...over });
  return { db, availability, periods, block };
}
const slots = async (w: ReturnType<typeof world>, branchId = 'br') =>
  (await w.availability.getSlots({ serviceId: 'srv', branchId, date: DATE }, NOW)).slots.map((s) => s.startTime);
const dto = (over: Partial<CreateBlockedPeriodDto> = {}) =>
  Object.assign(new CreateBlockedPeriodDto(), { startDate: DATE, startTime: '11:00', endDate: DATE, endTime: '11:30', ...over });

// ───────────── Engine ─────────────

await check('engine: a period maps to minutes of the local day, clipped to the day; a period missing the day is null', () => {
  assert.deepEqual(blockedIntervalOnDate(DATE, at(DATE, '13:00'), at(DATE, '15:30')), { start: 780, end: 930 });
  assert.deepEqual(blockedIntervalOnDate(DATE, at('2026-11-30', '20:00'), at(DATE, '09:00')), { start: 0, end: 540 }, 'started the day before');
  assert.deepEqual(blockedIntervalOnDate(DATE, at(DATE, '22:00'), at('2026-12-02', '08:00')), { start: 1320, end: 1440 }, 'ends the next day');
  assert.equal(blockedIntervalOnDate(DATE, at('2026-12-02', '10:00'), at('2026-12-02', '12:00')), null);
  assert.equal(blockedIntervalOnDate(DATE, at('2026-11-30', '10:00'), at(DATE, '00:00')), null, 'ends exactly at the day start');
});

await check('engine: slots overlapping a blocked interval are removed for every staff member; the rest stay', () => {
  const base = { date: DATE, now: NOW, durationMinutes: 60, slotIntervalMinutes: 30, minLeadMinutes: 0, maxDaysAhead: 60, branchHours: null, holiday: false,
    staff: ['a', 'b'].map((staffId) => ({ staffId, shifts: [{ startTime: '10:00', endTime: '12:00' }], timeOff: [], busy: [] })) };
  assert.deepEqual(computeDayAvailability(base).slots.map((s) => s.startTime), ['10:00', '10:30', '11:00']);
  assert.deepEqual(computeDayAvailability({ ...base, blocked: [{ start: 660, end: 690 }] }).slots.map((s) => s.startTime), ['10:00'], '11:00-11:30 blocked');
  assert.deepEqual(computeDayAvailability({ ...base, blocked: [] }).slots.length, 3, 'no blocks: unchanged');
});

// ───────────── Availability (customers and booking re-check) ─────────────

await check('slots: a branch period removes only overlapping slots; the booking re-check refuses a blocked start', async () => {
  const w = world();
  assert.deepEqual(await slots(w), ['10:00', '10:30', '11:00']);
  w.block('b1', 'br', [DATE, '11:00'], [DATE, '11:30']);
  assert.deepEqual(await slots(w), ['10:00']);
  assert.deepEqual(await w.availability.staffAvailableAt({ serviceId: 'srv', branchId: 'br', date: DATE, startTime: '10:30' }, NOW), [], 'no staff for a blocked start');
  assert.deepEqual(await w.availability.staffAvailableAt({ serviceId: 'srv', branchId: 'br', date: DATE, startTime: '10:00' }, NOW), ['st-a', 'st-b']);
});

await check('slots: an all-branches period applies; another branch\'s and cancelled periods do not; multi-day periods close whole days', async () => {
  const w = world();
  w.block('other', 'br-other', [DATE, '10:00'], [DATE, '12:00']);
  w.block('gone', 'br', [DATE, '10:00'], [DATE, '12:00'], { cancelledAt: NOW });
  assert.deepEqual(await slots(w), ['10:00', '10:30', '11:00'], 'other branch / cancelled ignored');
  w.block('all', null, [DATE, '10:00'], [DATE, '10:30']);
  assert.deepEqual(await slots(w), ['10:30', '11:00'], 'all-branches period applies');
  const w2 = world();
  w2.block('long', null, ['2026-11-30', '18:00'], ['2026-12-02', '09:00']);
  const r = await w2.availability.getSlots({ serviceId: 'srv', branchId: 'br', date: DATE }, NOW);
  assert.deepEqual([r.status, r.slots], ['OPEN', []], 'the whole date is inside the period');
});

// ───────────── Admin API ─────────────

await check('create: stores the period (local times -> instants), audits it, and lists existing bookings inside without touching them', async () => {
  const w = world();
  w.db.tables.booking!.push(
    { id: 'bk-in', branchId: 'br', status: 'CONFIRMED', startsAt: at(DATE, '11:00'), endsAt: at(DATE, '12:00'), serviceNameAr: 'مساج' },
    { id: 'bk-other-branch', branchId: 'br-other', status: 'PENDING', startsAt: at(DATE, '11:00'), endsAt: at(DATE, '12:00'), serviceNameAr: 'مساج' },
    { id: 'bk-cancelled', branchId: 'br', status: 'CANCELLED', startsAt: at(DATE, '11:00'), endsAt: at(DATE, '12:00'), serviceNameAr: 'مساج' },
    { id: 'bk-before', branchId: 'br', status: 'CONFIRMED', startsAt: at(DATE, '10:00'), endsAt: at(DATE, '11:00'), serviceNameAr: 'مساج' },
  );
  const r = await w.periods.create(admin, dto({ branchId: 'br', reason: '  صيانة  ' }), NOW);
  assert.deepEqual([r.period.branchId, r.period.branchName, r.period.reason], ['br', 'فرع الشمال', 'صيانة']);
  assert.equal(r.period.startsAt, '2026-12-01T08:00:00.000Z', '11:00 Riyadh');
  assert.equal(r.period.endsAt, '2026-12-01T08:30:00.000Z');
  assert.deepEqual(r.affectedBookings.map((b) => b.id), ['bk-in'], 'active, same branch, overlapping only (back-to-back excluded)');
  assert.equal(w.db.tables.booking!.find((b) => b.id === 'bk-in')!.status, 'CONFIRMED', 'existing booking untouched');
  const a = w.db.tables.auditLog!.filter((x) => x.action === 'BLOCKED_PERIOD_CREATED');
  assert.deepEqual([a.length, a[0]!.entityType, a[0]!.actorUserId], [1, 'BLOCKED_PERIOD', 'adm']);
  const all = await w.periods.create(admin, dto(), NOW);
  assert.equal(all.period.branchId, null, 'no branch = all branches');
  assert.deepEqual(all.affectedBookings.map((b) => b.id).sort(), ['bk-in', 'bk-other-branch']);
});

await check('create: end after start, not fully in the past, at most 62 days, known branch', async () => {
  const w = world();
  await rejects(w.periods.create(admin, dto({ endTime: '11:00' }), NOW), 'INVALID_DATE_RANGE', 400);
  await rejects(w.periods.create(admin, dto({ startTime: '12:00', endTime: '11:00' }), NOW), 'INVALID_DATE_RANGE', 400);
  await rejects(w.periods.create(admin, dto({ startDate: '2026-11-20', endDate: '2026-11-21' }), NOW), 'INVALID_DATE_RANGE', 400);
  await rejects(w.periods.create(admin, dto({ endDate: '2027-02-15' }), NOW), 'INVALID_DATE_RANGE', 400);
  await rejects(w.periods.create(admin, dto({ branchId: 'ghost' }), NOW), 'BRANCH_NOT_FOUND', 400);
  const started = await w.periods.create(admin, dto({ startDate: '2026-11-21', startTime: '00:00', endDate: '2026-11-23', endTime: '24:00' }), NOW);
  assert.ok(started.period.id, 'a period already running is allowed');
  assert.equal(w.db.tables.blockedPeriod!.length, 1, 'rejected creates stored nothing');
});

await check('list: by date window and branch (all-branches periods included); cancel reopens slots, once', async () => {
  const w = world();
  w.block('mine', 'br', [DATE, '11:00'], [DATE, '11:30']);
  w.block('all', null, ['2026-12-05', '09:00'], ['2026-12-05', '10:00']);
  w.block('other', 'br-other', [DATE, '09:00'], [DATE, '10:00']);
  w.block('old', 'br', ['2026-11-01', '09:00'], ['2026-11-01', '10:00'], { cancelledAt: NOW });
  assert.deepEqual((await w.periods.list({ branchId: 'br' })).map((p) => p.id), ['mine', 'all']);
  assert.deepEqual((await w.periods.list({ from: '2026-12-02' })).map((p) => p.id), ['all']);
  assert.deepEqual((await w.periods.list({ to: DATE })).map((p) => p.id).sort(), ['mine', 'other']);
  assert.ok((await w.periods.list({ includeCancelled: true })).some((p) => p.id === 'old'));
  assert.deepEqual(await slots(w), ['10:00']);
  const c = await w.periods.cancel(admin, 'mine', NOW);
  assert.ok(c.cancelledAt);
  assert.deepEqual(await slots(w), ['10:00', '10:30', '11:00'], 'slots open again');
  await rejects(w.periods.cancel(admin, 'mine', NOW), 'ALREADY_CANCELLED', 409);
  await rejects(w.periods.cancel(admin, 'ghost', NOW), 'BLOCKED_PERIOD_NOT_FOUND', 404);
  assert.equal(w.db.tables.auditLog!.filter((x) => x.action === 'BLOCKED_PERIOD_CANCELLED').length, 1);
});

await check('routes and validation: ADMIN only with the holiday permissions; dates, times ("24:00" end) and reason validated', async () => {
  const r = new Reflector();
  const meta = (h: string, key: string) => r.getAllAndOverride(key, [(BlockedPeriodsController.prototype as unknown as Record<string, () => void>)[h]!, BlockedPeriodsController]);
  assert.deepEqual(Reflect.getMetadata(ROLES_KEY, BlockedPeriodsController), ['ADMIN']);
  assert.deepEqual([meta('list', PERMISSIONS_KEY), meta('create', PERMISSIONS_KEY), meta('cancel', PERMISSIONS_KEY)], [['holidays:read', 'bookings:read'], ['holidays:create'], ['holidays:update']]);
  const run = (v: unknown) => Promise.resolve().then(() => appValidationPipe.transform(v, { type: 'body', metatype: CreateBlockedPeriodDto as never }));
  const ok = { startDate: DATE, startTime: '13:00', endDate: DATE, endTime: '24:00' };
  await run(ok);
  await run({ ...ok, branchId: null, reason: 'صيانة' });
  for (const bad of [{ ...ok, startTime: '24:00' }, { ...ok, endTime: '25:00' }, { ...ok, startDate: '1-12-2026' }, { ...ok, reason: 'x'.repeat(201) }, { ...ok, staffId: 'st' }]) {
    await assert.rejects(run(bad), JSON.stringify(bad).slice(0, 50));
  }
});

console.log(`\n${passed} checks passed`);

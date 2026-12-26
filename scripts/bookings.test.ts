/**
 * P4 bookings on the in-memory FakePrisma: creation with server-side pricing, availability integration, double-booking
 * protection (transactions serialized like PostgreSQL row locks), customer isolation, cancellation policy and admin
 * status transitions. No database, no network, no file writes; the clock is passed explicitly.
 *   npx tsx scripts/bookings.test.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { RequestMethod } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuditService } from '../src/audit/audit.service.js';
import { IS_PUBLIC_KEY, ROLES_KEY, type AuthUser } from '../src/auth/auth.decorators.js';
import { AvailabilityService } from '../src/availability/availability.service.js';
import { checkAdminTransition, customerCancellationFeePercent } from '../src/bookings/booking-rules.js';
import { PrismaBookingsBusySource } from '../src/bookings/bookings-busy.source.js';
import { BookingsController, MyBookingsController, StaffBookingsController } from '../src/bookings/bookings.controller.js';
import { BookingsService, MAX_ACTIVE_BOOKINGS_PER_CUSTOMER, VAT_RATE } from '../src/bookings/bookings.service.js';
import { AdminCreateBookingDto, CreateBookingDto, UpdateStaffBookingStatusDto } from '../src/bookings/dto/booking.dto.js';
import { appValidationPipe } from '../src/common/validation.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { CustomerNotifier } from '../src/notifications/customer-notifier.service.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';
import { StaffScheduleService } from '../src/staff/staff-schedule.service.js';
import { weekdayOf } from '../src/staff/staff-rules.js';
import { StaffService } from '../src/staff/staff.service.js';
import { FakePrisma } from './support/fake-prisma.js';
import { AppException } from '../src/common/app.exception.js';
import { ErrorCode } from '../src/common/error-codes.js';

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

type Model = FakePrisma['user'];
/**
 * FakePrisma + P3/P4 tables. Transactions run one at a time (like competing PostgreSQL transactions blocked on the
 * same staff row lock) and roll back with Decimal values intact. Lock statements are recorded.
 */
class P4Fake extends FakePrisma {
  override booking: Model;
  bookingAddon: Model;
  branchHours: Model;
  payment: Model; // cancellation rejects pending payments (Batch 3a)
  order: Model; // the booking number shown to everyone
  servicePackage: Model; // slice 2: package bookings
  locks: string[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  constructor() {
    super();
    const model = (t: string, p: string) => (this as unknown as { model: (t: string, p: string) => Model }).model(t, p);
    Object.assign(this.tables, { booking: [], bookingAddon: [], branchHours: [], payment: [], servicePackage: [], order: [] });
    this.order = model('order', 'ord');
    this.booking = model('booking', 'bk');
    this.bookingAddon = model('bookingAddon', 'ba');
    this.branchHours = model('branchHours', 'bh');
    this.payment = model('payment', 'pay');
    this.servicePackage = model('servicePackage', 'pkg');
  }
  override async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
    if (/FOR UPDATE/.test(strings.join('?'))) this.locks.push(String(values[0]));
    return super.$queryRaw(strings, ...values);
  }
  override async $transaction<T>(fn: (tx: FakePrisma) => Promise<T>): Promise<T> {
    const run = async () => {
      const snapshot = Object.fromEntries(Object.entries(this.tables).map(([k, rows]) => [k, rows.map((r) => ({ ...r }))]));
      try {
        return await fn(this);
      } catch (e) {
        this.tables = snapshot;
        throw e;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

const D = (n: number) => new Prisma.Decimal(n);
// Fixed dates in 2037 (same weekdays as 2026): the schedule-conflict checks compare against the real clock, so the
// test's bookings must stay in the future.
const NOW = new Date('2037-11-22T06:00:00Z'); // 09:00 Riyadh
const DATE = '2037-12-01';
const alice: AuthUser = { id: 'cust-alice', role: 'CLIENT' };
const bob: AuthUser = { id: 'cust-bob', role: 'CLIENT' };
const admin: AuthUser = { id: 'adm', role: 'ADMIN' };

function world(staffIds = ['st-a', 'st-b']) {
  const db = new P4Fake();
  db.tables.service!.push(
    {
      id: 'srv', nameAr: 'مساج', active: true, durationMinutes: 60, price: D(300), category: { id: 'cat', active: true },
      addons: [
        { id: 'add-1', nameAr: 'إضافة', active: true, durationMinutes: 30, price: D(75.5) },
        { id: 'add-off', nameAr: 'موقوفة', active: false, durationMinutes: 15, price: D(20) },
      ],
    },
    { id: 'srv-off', nameAr: 'موقوفة', active: false, durationMinutes: 60, price: D(100), category: { id: 'cat', active: true }, addons: [] },
  );
  db.tables.branch!.push({ id: 'br', active: true, city: { id: 'riyadh', active: true, deliveryFee: D(25) } });
  for (const id of staffIds) {
    db.tables.staff!.push({ id, branchId: 'br', active: true });
    db.tables.staffService!.push({ staffId: id, serviceId: 'srv' });
    db.tables.staffWeeklyShift!.push({ id: `sh-${id}`, staffId: id, weekday: weekdayOf(DATE), startTime: '10:00', endTime: '14:00' });
  }
  const availability = new AvailabilityService(db as never, new PrismaBookingsBusySource(db as never));
  const service = new BookingsService(db as never, availability, new AuditService(db as never));
  return { db, availability, service };
}
const req = (over: Partial<CreateBookingDto> = {}): CreateBookingDto => Object.assign(new CreateBookingDto(), {
  serviceId: 'srv', branchId: 'br', date: DATE, startTime: '10:00', ...over,
});

// ───────────── Creation and pricing ─────────────

await check('successful booking: PENDING, staff assigned, times with explicit +03:00 instants, add-on snapshot', async () => {
  const { db, service } = world();
  const b = await service.create(alice, req({ addonIds: ['add-1'], notes: ' بدون عطور ' }), NOW);
  assert.equal(b.status, 'PENDING');
  assert.equal(b.startTime, '10:00');
  assert.equal(b.endTime, '11:30');
  assert.equal(b.durationMinutes, 90);
  assert.equal(b.startsAt, '2037-12-01T07:00:00.000Z');
  assert.deepEqual(b.addons, [{ id: 'add-1', nameAr: 'إضافة', price: 75.5, durationMinutes: 30 }]);
  assert.equal(b.customerNotes, 'بدون عطور');
  const row = db.tables.booking![0]!;
  assert.equal(row.customerId, 'cust-alice');
  assert.equal(row.staffId, 'st-a');
  assert.ok(db.tables.auditLog!.some((a) => a.action === 'BOOKING_CREATED' && a.entityType === 'BOOKING'));
});

await check('several services in one visit: minutes and prices add up, one delivery fee, only a specialist who does all of them', async () => {
  const { db, service } = world();
  db.tables.service!.push({ id: 'srv-2', nameAr: 'حمام مغربي', active: true, durationMinutes: 45, price: D(200), category: { id: 'cat', active: true }, addons: [] });
  // Only st-b does both services.
  db.tables.staffService!.push({ staffId: 'st-b', serviceId: 'srv-2' });
  const b = await service.create(alice, req({ addonIds: ['add-1'], extraServiceIds: ['srv-2'] }), NOW);
  assert.equal(b.durationMinutes, 60 + 30 + 45);
  assert.equal(b.endTime, '12:15');
  assert.equal(b.serviceNameAr, 'مساج + حمام مغربي');
  assert.deepEqual(b.extraServices, [{ serviceId: 'srv-2', nameAr: 'حمام مغربي', price: 200, durationMinutes: 45 }]);
  assert.equal(b.pricing.discountableAmount, 300 + 75.5 + 200);
  assert.equal(b.pricing.deliveryFee, 25);
  assert.equal(db.tables.booking![0]!.staffId, 'st-b');
  // Quantity: the main service twice is one visit of twice the minutes and price, named "مساج ×2".
  const q = await service.create(bob, req({ extraServiceIds: ['srv'], startTime: '10:00' }), NOW);
  assert.equal(q.durationMinutes, 120);
  assert.equal(q.serviceNameAr, 'مساج ×2');
  assert.equal(q.pricing.discountableAmount, 600);
  assert.equal(q.pricing.deliveryFee, 25);
  // An inactive service or extras with a package are refused.
  await rejects(service.create(alice, req({ extraServiceIds: ['srv-off'], startTime: '13:00' }), NOW), 'SERVICE_NOT_FOUND');
});

await check('order stages: a new booking starts in the dashboard start stage (none when no start stage)', async () => {
  const { db, service } = world();
  await service.create(alice, req(), NOW);
  assert.equal(db.tables.booking![0]!.stageId, null);
  db.tables.orderStage!.push({ id: 'stg-1', nameAr: 'جديد', isStart: true, sortOrder: 0 });
  await service.create(bob, req({ startTime: '12:00' }), NOW);
  assert.equal(db.tables.booking![1]!.stageId, 'stg-1');
});

await check('customer choice of specialist: refused while the dashboard setting is off, honoured when on', async () => {
  const { db, availability } = world();
  const audit = new AuditService(db as never);
  let allowed = false;
  const settings = { assertStaffChoiceAllowed: async () => { if (!allowed) throw new AppException(ErrorCode.STAFF_CHOICE_DISABLED, 403); } };
  const service = new BookingsService(db as never, availability, audit, undefined, undefined, undefined, undefined, settings as never);
  await assert.rejects(service.create(alice, req({ staffId: 'st-b' }), NOW), (e: unknown) => e instanceof AppException && e.code === ErrorCode.STAFF_CHOICE_DISABLED);
  assert.equal(db.tables.booking!.length, 0);
  allowed = true;
  await service.create(alice, req({ staffId: 'st-b' }), NOW);
  assert.equal(db.tables.booking![0]!.staffId, 'st-b', 'the chosen specialist, not the first free one');
  const plain = await service.create(bob, req({ startTime: '12:00' }), NOW);
  assert.ok(plain, 'no choice still books the first free one');
});

await check('per-branch price: the branch price replaces the service price; other branches keep the service price', async () => {
  const { db, service } = world();
  db.tables.serviceBranchPrice!.push({ serviceId: 'srv', branchId: 'br-other', price: D(999) });
  const plain = await service.create(alice, req(), NOW);
  assert.equal(plain.pricing.discountableAmount, 300, 'no price for this branch -> service price');
  db.tables.serviceBranchPrice!.push({ serviceId: 'srv', branchId: 'br', price: D(260) });
  const priced = await service.create(bob, req({ startTime: '12:00', addonIds: ['add-1'] }), NOW);
  assert.equal(priced.pricing.discountableAmount, 335.5, '260 branch price + 75.50 add-on');
  assert.ok(db.tables.booking!.at(-1)!.servicePrice.equals(D(260)), 'snapshot keeps the branch price');
});

await check('pricing integrity: server-side P1 totals from catalog prices (VAT-inclusive, delivery fee, no client amounts)', async () => {
  const { db, service } = world();
  const b = await service.create(alice, req({ addonIds: ['add-1'] }), NOW);
  // 300 + 75.50 = 375.50 discountable; + 25 delivery = 400.50; VAT inside = 400.50 × 0.15 / 1.15 = 52.24
  assert.deepEqual(b.pricing, {
    discountableAmount: 375.5, discountAmount: 0, discountSource: null, couponCode: null, deliveryFee: 25, vatRate: VAT_RATE, vatAmount: 52.24, totalPayable: 400.5,
  });
  const row = db.tables.booking![0]!;
  assert.ok(row.totalPayable instanceof Prisma.Decimal && row.totalPayable.equals(D(400.5)));
  assert.equal((row.pricingBreakdown as { taxableGrossAmount: number }).taxableGrossAmount, 400.5);
  db.tables.service![0]!.price = D(350);
  const later = await service.create(bob, req({ startTime: '12:00' }), NOW);
  assert.equal(later.pricing.discountableAmount, 350, 'current catalog price is used for new bookings');
  assert.ok(row.totalPayable.equals(D(400.5)), 'existing booking keeps its price snapshot');
  const v = appValidationPipe;
  await assert.rejects(Promise.resolve().then(() => v.transform({ ...req(), totalPayable: 1 }, { type: 'body', metatype: CreateBookingDto })));
  // F2: client-sent amounts are still refused; a coupon may only be named by its code (validated server-side).
  for (const field of ['discountAmount', 'discountSource', 'vatAmount', 'deliveryFee']) {
    await assert.rejects(Promise.resolve().then(() => v.transform({ ...req(), [field]: 1 }, { type: 'body', metatype: CreateBookingDto })), field);
  }
  await assert.rejects(Promise.resolve().then(() => v.transform({ ...req(), startTime: '10:00:00' }, { type: 'body', metatype: CreateBookingDto })));
});

await check('invalid or inactive service / add-on / branch and bad dates are rejected without writing', async () => {
  const { db, service } = world();
  await rejects(service.create(alice, req({ serviceId: 'srv-off' }), NOW), 'SERVICE_NOT_FOUND', 404);
  await rejects(service.create(alice, req({ serviceId: 'ghost' }), NOW), 'SERVICE_NOT_FOUND', 404);
  await rejects(service.create(alice, req({ addonIds: ['add-off'] }), NOW), 'ADDON_NOT_FOUND', 400);
  await rejects(service.create(alice, req({ branchId: 'ghost' }), NOW), 'BRANCH_NOT_FOUND', 404);
  await rejects(service.create(alice, req({ date: '2037-11-21' }), NOW), 'INVALID_DATE_RANGE', 400);
  assert.equal(db.tables.booking!.length, 0);
});

await check('unavailable slot: outside shifts, off-grid start, or holiday -> 409 BOOKING_SLOT_UNAVAILABLE', async () => {
  const { db, service } = world();
  await rejects(service.create(alice, req({ startTime: '13:30' }), NOW), 'BOOKING_SLOT_UNAVAILABLE', 409);
  await rejects(service.create(alice, req({ startTime: '10:15' }), NOW), 'BOOKING_SLOT_UNAVAILABLE', 409);
  await rejects(service.create(alice, req({ startTime: '08:00' }), NOW), 'BOOKING_SLOT_UNAVAILABLE', 409);
  db.tables.holiday!.push({ id: 'h', branchId: null, startDate: new Date(`${DATE}T00:00:00Z`), endDate: new Date(`${DATE}T00:00:00Z`), active: true });
  await rejects(service.create(alice, req(), NOW), 'BOOKING_SLOT_UNAVAILABLE', 409);
  assert.equal(db.tables.booking!.length, 0);
});

// ───────────── Double booking ─────────────

await check('booked time disappears from availability; overlapping booking on the only staff member -> 409', async () => {
  const { availability, service } = world(['st-a']);
  await service.create(alice, req({ startTime: '11:00' }), NOW);
  const slots = (await availability.getSlots({ serviceId: 'srv', branchId: 'br', date: DATE }, NOW)).slots.map((s) => s.startTime);
  assert.deepEqual(slots, ['10:00', '12:00', '12:30', '13:00'], '10:30 and 11:30 overlap 11:00-12:00');
  await rejects(service.create(bob, req({ startTime: '11:30' }), NOW), 'BOOKING_SLOT_UNAVAILABLE', 409);
  await service.create(bob, req({ startTime: '12:00' }), NOW); // back-to-back is fine
});

await check('concurrent requests for the same slot: one staff -> exactly one succeeds; two staff -> both, on different staff', async () => {
  const one = world(['st-a']);
  const results = await Promise.allSettled([
    one.service.create(alice, req(), NOW),
    one.service.create(bob, req(), NOW),
    one.service.create(bob, req({ startTime: '10:30' }), NOW),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  for (const r of results.filter((x) => x.status === 'rejected')) {
    assert.equal((r as PromiseRejectedResult).reason.getResponse().error.code, 'BOOKING_SLOT_UNAVAILABLE');
  }
  assert.equal(one.db.tables.booking!.length, 1);
  const staffLocks = one.db.locks.filter((id) => id.startsWith('st-'));
  assert.ok(staffLocks.length >= 3 && staffLocks.every((id) => id === 'st-a'), 'staff row locked inside every transaction');
  assert.ok(one.db.locks.filter((id) => id.startsWith('cust-')).length === 3, 'customer row locked inside every transaction (Batch 3b)');

  const two = world(['st-a', 'st-b']);
  const both = await Promise.all([two.service.create(alice, req(), NOW), two.service.create(bob, req(), NOW)]);
  assert.equal(both.length, 2);
  assert.deepEqual(two.db.tables.booking!.map((b) => b.staffId).sort(), ['st-a', 'st-b']);
});

await check('the in-transaction re-check is authoritative even when the availability pre-check is stale', async () => {
  const { db, service } = world(['st-a']);
  await service.create(alice, req(), NOW);
  const stale = new BookingsService(db as never, { staffAvailableAt: async () => ['st-a'] } as unknown as AvailabilityService, new AuditService(db as never));
  await rejects(stale.create(bob, req({ startTime: '10:30' }), NOW), 'BOOKING_SLOT_UNAVAILABLE', 409);
  assert.equal(db.tables.booking!.length, 1);
  assert.equal(db.tables.auditLog!.filter((a) => a.action === 'BOOKING_CREATED').length, 1, 'rolled back completely');
});

// ───────────── Batch 3b: per-customer limits ─────────────

const code = (r: PromiseSettledResult<unknown>) => (r as PromiseRejectedResult).reason?.getResponse?.().error.code;

await check('customer overlap: a second active booking overlapping the first is refused even with another staff free; touching is fine', async () => {
  const { db, service } = world(['st-a', 'st-b']);
  const first = await service.create(alice, req(), NOW); // 10:00-11:00 on st-a
  await rejects(service.create(alice, req({ startTime: '10:30' }), NOW), 'BOOKING_CUSTOMER_OVERLAP', 409); // st-b is free
  assert.equal(db.tables.booking!.length, 1, 'nothing written');
  assert.ok((await service.create(alice, req({ startTime: '11:00' }), NOW)).id, 'adjacent booking allowed');
  assert.ok((await service.create(bob, req({ startTime: '10:30' }), NOW)).id, 'other customers unaffected');
  await service.cancelOwn(alice, first.id, undefined, NOW);
  assert.ok((await service.create(alice, req({ startTime: '10:00' }), NOW)).id, 'cancelled bookings no longer count');
});

await check(`booking cap: at most ${MAX_ACTIVE_BOOKINGS_PER_CUSTOMER} active upcoming bookings (PENDING + CONFIRMED) per customer`, async () => {
  const { service } = world(['st-a', 'st-b']);
  const made = [];
  for (const t of ['10:00', '11:00', '12:00']) made.push(await service.create(alice, req({ startTime: t }), NOW));
  await service.updateStatus(admin, made[0]!.id, 'CONFIRMED', undefined, NOW); // confirmed bookings still count
  await rejects(service.create(alice, req({ startTime: '13:00' }), NOW), 'BOOKING_LIMIT_REACHED', 409);
  assert.ok((await service.create(bob, req({ startTime: '13:00' }), NOW)).id, 'cap is per customer');
  await service.cancelOwn(alice, made[1]!.id, undefined, NOW);
  assert.ok((await service.create(alice, req({ startTime: '13:00' }), NOW)).id, 'a cancellation frees a place');
});

await check('concurrency: parallel requests of one customer cannot exceed the cap or create overlapping bookings', async () => {
  const capped = world(['st-a', 'st-b']);
  const many = await Promise.allSettled(['10:00', '11:00', '12:00', '13:00'].map((t) => capped.service.create(alice, req({ startTime: t }), NOW)));
  assert.equal(many.filter((r) => r.status === 'fulfilled').length, MAX_ACTIVE_BOOKINGS_PER_CUSTOMER);
  assert.deepEqual(many.filter((r) => r.status === 'rejected').map(code), ['BOOKING_LIMIT_REACHED']);
  const overlap = world(['st-a', 'st-b']);
  const same = await Promise.allSettled([overlap.service.create(alice, req(), NOW), overlap.service.create(alice, req({ startTime: '10:30' }), NOW)]);
  assert.equal(same.filter((r) => r.status === 'fulfilled').length, 1, 'two staff free, still only one booking');
  assert.deepEqual(same.filter((r) => r.status === 'rejected').map(code), ['BOOKING_CUSTOMER_OVERLAP']);
  assert.equal(overlap.db.tables.booking!.length, 1);
});

// ───────────── Batch 3c: staff schedule changes vs active bookings ─────────────

/** One staff member (st-a, shifts 10:00-14:00 on DATE's weekday) with alice's booking 10:00-11:00 on DATE. */
async function scheduleWorld(withBooking = true) {
  const w = world(['st-a']);
  // Full staff row fields read by StaffService.deactivate's admin response.
  Object.assign(w.db.tables.staff![0]!, { nameAr: 'أخصائية', commissionRate: new Prisma.Decimal(30), createdAt: NOW, updatedAt: NOW, deactivatedAt: null });
  const audit = new AuditService(w.db as never);
  const notifications = new NotificationsService(w.db as never);
  const staff = new StaffService(w.db as never, audit, notifications);
  const schedules = new StaffScheduleService(w.db as never, audit, notifications, staff);
  const booking = withBooking ? await w.service.create(alice, req(), NOW) : null;
  return { ...w, staff, schedules, booking };
}
const NEXT_DAY = '2037-12-02';
const conflictIds = async (p: Promise<unknown>) => {
  try { await p; } catch (e) {
    const err = (e as { getStatus(): number; getResponse(): { error: { code: string; details: { bookings: { id: string }[] } } } });
    assert.equal(err.getStatus(), 409);
    assert.equal(err.getResponse().error.code, 'STAFF_BOOKING_CONFLICT');
    return err.getResponse().error.details.bookings.map((b) => b.id);
  }
  assert.fail('expected 409 STAFF_BOOKING_CONFLICT');
};

await check('time-off: leave or blocked time over an active booking -> 409 STAFF_BOOKING_CONFLICT; touching or other days are fine', async () => {
  const w = await scheduleWorld();
  assert.deepEqual(await conflictIds(w.schedules.createTimeOff(admin, 'st-a', { kind: 'LEAVE', startDate: DATE, endDate: DATE } as never)), [w.booking!.id]);
  await conflictIds(w.schedules.createTimeOff(admin, 'st-a', { kind: 'BLOCKED', startDate: DATE, endDate: DATE, startTime: '10:30', endTime: '12:00' } as never));
  assert.equal(w.db.tables.staffTimeOff!.length, 0, 'nothing written');
  assert.ok((await w.schedules.createTimeOff(admin, 'st-a', { kind: 'BLOCKED', startDate: DATE, endDate: DATE, startTime: '11:00', endTime: '12:00' } as never)).id, 'touching block allowed');
  assert.ok((await w.schedules.createTimeOff(admin, 'st-a', { kind: 'LEAVE', startDate: NEXT_DAY, endDate: NEXT_DAY } as never)).id, 'other day allowed');
});

await check('exceptions: a day off or custom hours that exclude the booking -> 409; hours that still cover it are fine', async () => {
  const w = await scheduleWorld();
  await conflictIds(w.schedules.createException(admin, 'st-a', { date: DATE, dayOff: true } as never));
  await conflictIds(w.schedules.createException(admin, 'st-a', { date: DATE, dayOff: false, startTime: '10:30', endTime: '14:00' } as never));
  assert.equal(w.db.tables.staffScheduleException!.length, 0);
  assert.ok((await w.schedules.createException(admin, 'st-a', { date: DATE, dayOff: false, startTime: '09:00', endTime: '12:00' } as never)).id);
});

await check('weekly schedule: removing the hours of a booked day -> 409; a schedule that still covers it, or an exception day, is fine', async () => {
  const w = await scheduleWorld();
  const day = weekdayOf(DATE);
  await conflictIds(w.schedules.setWeekly(admin, 'st-a', { shifts: [{ weekday: (day + 1) % 7, startTime: '10:00', endTime: '14:00' }] } as never));
  await conflictIds(w.schedules.setWeekly(admin, 'st-a', { shifts: [{ weekday: day, startTime: '10:30', endTime: '14:00' }] } as never));
  assert.ok(await w.schedules.setWeekly(admin, 'st-a', { shifts: [{ weekday: day, startTime: '09:00', endTime: '11:00' }] } as never));
  await w.schedules.createException(admin, 'st-a', { date: DATE, dayOff: false, startTime: '09:00', endTime: '12:00' } as never);
  assert.ok(await w.schedules.setWeekly(admin, 'st-a', { shifts: [] } as never), 'the exception now governs DATE');
});

await check('deactivation with active future bookings -> 409; allowed once the booking is cancelled (cancelled bookings never block)', async () => {
  const w = await scheduleWorld();
  await conflictIds(w.staff.deactivate(admin, 'st-a'));
  assert.equal(w.db.tables.staff!.find((s) => s.id === 'st-a')!.active, true);
  await w.service.cancelOwn(alice, w.booking!.id, undefined, NOW);
  assert.equal((await w.staff.deactivate(admin, 'st-a')).active, false);
  const x = await scheduleWorld();
  await x.service.cancelOwn(alice, x.booking!.id, undefined, NOW);
  assert.ok((await x.schedules.createTimeOff(admin, 'st-a', { kind: 'LEAVE', startDate: DATE, endDate: DATE } as never)).id);
});

await check('race: time-off committed after the availability pre-check is caught inside the booking transaction', async () => {
  const w = await scheduleWorld(false);
  const original = w.availability.staffAvailableAt.bind(w.availability);
  let calls = 0;
  w.availability.staffAvailableAt = async (...args: Parameters<typeof original>) => {
    const result = await original(...args);
    // Right after the pre-check (outside the transaction), another admin commits leave for the staff member.
    if (++calls === 1) w.db.tables.staffTimeOff!.push({ id: 'to-race', staffId: 'st-a', kind: 'LEAVE', startDate: new Date(`${DATE}T00:00:00Z`), endDate: new Date(`${DATE}T00:00:00Z`), startTime: null, endTime: null, cancelledAt: null });
    return result;
  };
  await rejects(w.service.create(alice, req(), NOW), 'BOOKING_SLOT_UNAVAILABLE', 409);
  assert.equal(w.db.tables.booking!.length, 0, 'no booking inside the new leave');
  assert.ok(calls >= 2, 'availability re-checked under the staff lock');
});

await check('admin move: a chosen specialist who is not free -> STAFF_NOT_AVAILABLE; staff options ignore the booking itself', async () => {
  const w = await scheduleWorld();
  const id = w.booking!.id;
  const before = await w.availability.staffOptions({ bookingId: id, date: DATE, startTime: w.booking!.startTime }, undefined, NOW);
  assert.equal(before.find((s) => s.staffId === 'st-a')?.available, true, 'her own booking does not make her busy');
  await rejects(w.service.adminMove(admin, id, { startTime: '23:00', staffId: 'st-a' }, NOW), 'STAFF_NOT_AVAILABLE', 409);
  await rejects(w.service.adminMove(admin, id, { startTime: '23:00' }, NOW), 'BOOKING_SLOT_UNAVAILABLE', 409);
  await rejects(w.availability.staffOptions({ bookingId: 'ghost', date: DATE, startTime: '10:00' }, undefined, NOW), 'BOOKING_NOT_FOUND', 404);
});

await check('exception cancellation: refused when the weekly schedule would not cover a booking; allowed when it does', async () => {
  const day = weekdayOf(DATE);
  // Conflict: the exception (09:00-12:00) is what covers the 10:00 booking; the weekly shift is only 12:00-14:00.
  const w = await scheduleWorld(false);
  const exc = await w.schedules.createException(admin, 'st-a', { date: DATE, dayOff: false, startTime: '09:00', endTime: '12:00' } as never);
  await w.schedules.setWeekly(admin, 'st-a', { shifts: [{ weekday: day, startTime: '12:00', endTime: '14:00' }] } as never);
  const booking = await w.service.create(alice, req(), NOW);
  assert.deepEqual(await conflictIds(w.schedules.cancelException(admin, 'st-a', exc.id)), [booking.id]);
  assert.equal(w.db.tables.staffScheduleException!.find((e) => e.id === exc.id)!.cancelledAt, null, 'exception stays active');
  // Once the booking is cancelled, the exception can be cancelled.
  await w.service.cancelOwn(alice, booking.id, undefined, NOW);
  assert.ok((await w.schedules.cancelException(admin, 'st-a', exc.id)).cancelled);
  // No conflict: the weekly shift (10:00-14:00) still covers the booking after the exception is cancelled.
  const x = await scheduleWorld(false);
  const ok = await x.schedules.createException(admin, 'st-a', { date: DATE, dayOff: false, startTime: '09:00', endTime: '12:00' } as never);
  await x.service.create(alice, req(), NOW);
  assert.ok((await x.schedules.cancelException(admin, 'st-a', ok.id)).cancelled);
});

await check('concurrency: a booking and a leave for the same staff and time never both commit', async () => {
  const w = await scheduleWorld(false);
  const [leave, booking] = await Promise.allSettled([
    w.schedules.createTimeOff(admin, 'st-a', { kind: 'LEAVE', startDate: DATE, endDate: DATE } as never),
    w.service.create(alice, req(), NOW),
  ]);
  assert.equal([leave, booking].filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(w.db.tables.booking!.length + w.db.tables.staffTimeOff!.length, 1);
});

// ───────────── F2: coupons at booking time ─────────────
// Concurrency here is SIMULATED: P4Fake runs transactions one at a time (like PostgreSQL transactions queued on the
// same row lock) and records every FOR UPDATE. It proves the code locks, counts and inserts inside one transaction in
// the right order; it does not exercise real PostgreSQL locking.

const carol: AuthUser = { id: 'cust-carol', role: 'CLIENT' };
function addCoupon(db: P4Fake, over: Record<string, unknown> = {}) {
  const row = {
    id: `cpn-${db.tables.coupon!.length + 1}`, code: 'WELCOME10', kind: 'PERCENTAGE', value: D(10), active: true,
    startDate: null, endDate: null, minEligibleAmount: null, maxDiscountAmount: null, totalUsageLimit: null, perCustomerUsageLimit: null,
    createdAt: NOW, updatedAt: NOW, ...over,
  };
  db.tables.coupon!.push(row);
  return row;
}
async function couponRefused(p: Promise<unknown>, reason: string): Promise<Record<string, unknown>> {
  let details: Record<string, unknown> = {};
  await assert.rejects(p, (e: { getResponse?: () => { error?: { code?: string; details?: Record<string, unknown> } }; getStatus?: () => number }) => {
    assert.equal(e.getResponse?.().error?.code, 'COUPON_NOT_APPLICABLE');
    assert.equal(e.getStatus?.(), 400);
    details = e.getResponse?.().error?.details ?? {};
    assert.equal(details.reason, reason);
    return true;
  });
  return details;
}
const counts = (db: P4Fake) => ({ bookings: db.tables.booking!.length, redemptions: db.tables.couponRedemption!.length, audit: db.tables.auditLog!.length });

await check('F2 DTO: couponCode trimmed + uppercased, empty = none, bad format refused; quote route is CLIENT-only POST 200', async () => {
  const v = appValidationPipe;
  const ok = (await v.transform({ ...req(), couponCode: '  welcome10 ' }, { type: 'body', metatype: CreateBookingDto })) as CreateBookingDto;
  assert.equal(ok.couponCode, 'WELCOME10');
  const empty = (await v.transform({ ...req(), couponCode: '   ' }, { type: 'body', metatype: CreateBookingDto })) as CreateBookingDto;
  assert.equal(empty.couponCode, undefined);
  for (const bad of ['خصم', 'AB', 'BAD CODE', 'X'.repeat(33), 12]) {
    await assert.rejects(Promise.resolve().then(() => v.transform({ ...req(), couponCode: bad }, { type: 'body', metatype: CreateBookingDto })), String(bad));
  }
  const r = new Reflector();
  const quote = BookingsController.prototype.quote;
  assert.deepEqual(r.getAllAndOverride(ROLES_KEY, [quote, BookingsController]), ['CLIENT']);
  assert.equal(Reflect.getMetadata('path', quote), 'quote');
  assert.equal(Reflect.getMetadata('method', quote), RequestMethod.POST);
  assert.equal(Reflect.getMetadata('__httpCode__', quote), 200);
});

await check('F2 quote: server-side coupon price, delivery fee not discounted; writes, locks and reserves nothing', async () => {
  const { db, service } = world();
  addCoupon(db);
  const before = counts(db);
  const q = await service.quote(alice, req({ couponCode: 'WELCOME10' }), NOW);
  // 300 discountable - 10% = 270; + 25 delivery = 295; VAT inside = 295 × 15/115 = 38.48
  assert.deepEqual(q.pricing, {
    discountableAmount: 300, discountAmount: 30, discountSource: 'COUPON', couponCode: 'WELCOME10', deliveryFee: 25, vatRate: VAT_RATE, vatAmount: 38.48, totalPayable: 295,
  });
  assert.deepEqual([q.endTime, q.durationMinutes], ['11:00', 60]);
  assert.equal((await service.quote(alice, req(), NOW)).pricing.totalPayable, 325, 'no coupon: full price');
  assert.deepEqual(counts(db), before, 'nothing written');
  assert.deepEqual(db.locks, [], 'nothing locked');
  await rejects(service.quote(alice, req({ startTime: '09:00' }), NOW), 'BOOKING_SLOT_UNAVAILABLE', 409);
});

await check('F2 booking: discount snapshot + redemption in the booking transaction; lock order customer -> coupon -> staff', async () => {
  const { db, service } = world(['st-a']);
  const c = addCoupon(db);
  const quoted = await service.quote(alice, req({ couponCode: 'WELCOME10' }), NOW);
  const b = await service.create(alice, req({ couponCode: 'WELCOME10' }), NOW);
  assert.deepEqual(b.pricing, quoted.pricing, 'booking price equals the quote');
  const row = db.tables.booking![0]!;
  assert.ok(row.discountAmount.equals(D(30)) && row.totalPayable.equals(D(295)) && row.deliveryFee.equals(D(25)) && row.vatAmount.equals(D(38.48)));
  assert.equal(row.discountableAmount.toString(), '300');
  assert.deepEqual([row.discountSource, row.discountReference], ['COUPON', 'WELCOME10']);
  assert.equal((row.pricingBreakdown as { discount: { source: string } }).discount.source, 'COUPON');
  const red = db.tables.couponRedemption!;
  assert.equal(red.length, 1);
  assert.deepEqual([red[0]!.couponId, red[0]!.bookingId, red[0]!.customerId, red[0]!.releasedAt ?? null], [c.id, row.id, 'cust-alice', null]);
  assert.ok(red[0]!.discountAmount.equals(D(30)));
  assert.deepEqual(db.locks, ['cust-alice', 'WELCOME10', 'br', 'st-a'], 'customer, then coupon, then branch (daily limit), then staff');
  const audit = db.tables.auditLog!.find((a) => a.action === 'BOOKING_CREATED')!;
  assert.deepEqual(audit.after, { status: 'PENDING', source: 'WEBSITE', totalPayable: 295, couponCode: 'WELCOME10', discountAmount: 30 });
});

await check('F2 refusals (quote and booking): unknown, inactive, not started, expired, below minimum -> 400 with reason; nothing written', async () => {
  const { db, service } = world();
  addCoupon(db, { code: 'OFF', active: false });
  addCoupon(db, { code: 'SOON', startDate: new Date('2037-11-23T00:00:00Z') });
  addCoupon(db, { code: 'OLD', endDate: new Date('2037-11-21T00:00:00Z') });
  addCoupon(db, { code: 'BIGORDER', minEligibleAmount: D(500) });
  const cases: [string, string][] = [['NOPE', 'NOT_FOUND'], ['OFF', 'INACTIVE'], ['SOON', 'NOT_STARTED'], ['OLD', 'EXPIRED'], ['BIGORDER', 'BELOW_MINIMUM']];
  for (const [code, reason] of cases) {
    await couponRefused(service.quote(alice, req({ couponCode: code }), NOW), reason);
    const details = await couponRefused(service.create(alice, req({ couponCode: code }), NOW), reason);
    if (reason === 'BELOW_MINIMUM') assert.equal(details.minEligibleAmount, 500);
  }
  assert.deepEqual(counts(db), { bookings: 0, redemptions: 0, audit: 0 }, 'refused bookings leave nothing behind');
  assert.equal((await service.create(alice, req({ couponCode: 'BIGORDER', addonIds: ['add-1'] }), NOW).catch((e) => e)).getResponse?.().error?.details?.reason, 'BELOW_MINIMUM', '375.50 < 500');
});

await check('F2 Riyadh date window: start and end dates are whole Riyadh days, inclusive', async () => {
  const { db, service } = world();
  addCoupon(db, { code: 'LASTDAY', endDate: new Date('2037-11-22T00:00:00Z') });
  addCoupon(db, { code: 'FIRSTDAY', startDate: new Date('2037-11-23T00:00:00Z') });
  const at = (iso: string) => new Date(iso);
  assert.equal((await service.quote(alice, req({ couponCode: 'LASTDAY' }), at('2037-11-22T20:59:59Z'))).pricing.discountAmount, 30, '23:59:59 Riyadh on the last day');
  await couponRefused(service.quote(alice, req({ couponCode: 'LASTDAY' }), at('2037-11-22T21:00:00Z')), 'EXPIRED');
  await couponRefused(service.quote(alice, req({ couponCode: 'FIRSTDAY' }), at('2037-11-22T20:59:59Z')), 'NOT_STARTED');
  assert.equal((await service.quote(alice, req({ couponCode: 'FIRSTDAY' }), at('2037-11-22T21:00:00Z'))).pricing.discountAmount, 30, '00:00 Riyadh on the first day');
});

await check('F2 amounts: fixed coupon never discounts the delivery fee; percentage respects the maximum discount', async () => {
  const { db, service } = world();
  addCoupon(db, { code: 'HUGE', kind: 'FIXED', value: D(1000) });
  addCoupon(db, { code: 'HALF', value: D(50), maxDiscountAmount: D(100) });
  const huge = await service.quote(alice, req({ couponCode: 'HUGE' }), NOW);
  assert.deepEqual([huge.pricing.discountAmount, huge.pricing.deliveryFee, huge.pricing.totalPayable, huge.pricing.vatAmount], [300, 25, 25, 3.26]);
  const half = await service.quote(alice, req({ couponCode: 'HALF' }), NOW);
  assert.deepEqual([half.pricing.discountAmount, half.pricing.totalPayable], [100, 225]);
});

await check('F2 usage limits: total and per-customer, counted from active redemptions only', async () => {
  const { db, service } = world();
  addCoupon(db, { code: 'TWICE', totalUsageLimit: 2 });
  addCoupon(db, { code: 'ONCEEACH', perCustomerUsageLimit: 1 });
  await service.create(alice, req({ couponCode: 'TWICE' }), NOW);
  await service.create(bob, req({ couponCode: 'TWICE', startTime: '12:00' }), NOW);
  await couponRefused(service.create(carol, req({ couponCode: 'TWICE', startTime: '13:00' }), NOW), 'USAGE_LIMIT_REACHED');
  await couponRefused(service.quote(carol, req({ couponCode: 'TWICE', startTime: '13:00' }), NOW), 'USAGE_LIMIT_REACHED');
  await service.create(carol, req({ couponCode: 'ONCEEACH', startTime: '13:00' }), NOW);
  await couponRefused(service.create(carol, req({ couponCode: 'ONCEEACH', startTime: '11:00' }), NOW), 'CUSTOMER_USAGE_LIMIT_REACHED');
  assert.ok((await service.quote(alice, req({ couponCode: 'ONCEEACH', startTime: '11:00' }), NOW)).pricing.discountAmount > 0, 'another customer may still use it');
  assert.equal(db.tables.couponRedemption!.length, 3);
});

await check('F2 quote reserves nothing: a quoted coupon can be used up by someone else before the booking', async () => {
  const { db, service } = world();
  addCoupon(db, { code: 'LAST', totalUsageLimit: 1 });
  assert.equal((await service.quote(alice, req({ couponCode: 'LAST' }), NOW)).pricing.couponCode, 'LAST');
  await service.create(bob, req({ couponCode: 'LAST', startTime: '12:00' }), NOW);
  await couponRefused(service.create(alice, req({ couponCode: 'LAST' }), NOW), 'USAGE_LIMIT_REACHED');
});

await check('F2 cancellation releases the use (customer and admin paths, same transaction); confirming keeps it', async () => {
  const { db, service } = world();
  addCoupon(db, { code: 'ONE', totalUsageLimit: 1 });
  const a = await service.create(alice, req({ couponCode: 'ONE' }), NOW);
  await couponRefused(service.create(bob, req({ couponCode: 'ONE', startTime: '12:00' }), NOW), 'USAGE_LIMIT_REACHED');
  await service.cancelOwn(alice, a.id, undefined, NOW);
  const released = db.tables.couponRedemption!.find((r) => r.bookingId === a.id)!;
  assert.ok(released.releasedAt instanceof Date, 'customer cancel releases');
  assert.deepEqual(db.tables.auditLog!.find((x) => x.action === 'BOOKING_CANCELLED_BY_CUSTOMER')!.after, { status: 'CANCELLED', cancellationFeePercent: 0, couponReleased: true });
  const b = await service.create(bob, req({ couponCode: 'ONE', startTime: '12:00' }), NOW);
  await service.updateStatus(admin, b.id, 'CONFIRMED', undefined, NOW);
  assert.equal(db.tables.couponRedemption!.find((r) => r.bookingId === b.id)!.releasedAt ?? null, null, 'confirming keeps the use');
  await service.updateStatus(admin, b.id, 'CANCELLED', 'غير متاحة', NOW);
  assert.ok(db.tables.couponRedemption!.find((r) => r.bookingId === b.id)!.releasedAt instanceof Date, 'admin cancel releases');
  assert.ok(db.tables.auditLog!.some((x) => x.action === 'BOOKING_STATUS_CHANGED' && (x.after as { couponReleased?: boolean }).couponReleased === true));
  const plain = await service.create(carol, req({ startTime: '13:00' }), NOW);
  await service.cancelOwn(carol, plain.id, undefined, NOW);
  assert.equal(db.tables.couponRedemption!.length, 2, 'bookings without a coupon cancel as before');
});

await check('F2 concurrency (simulated serialization): parallel bookings never exceed total or per-customer limits', async () => {
  const total = world();
  addCoupon(total.db, { code: 'RUSH', totalUsageLimit: 1 });
  const results = await Promise.allSettled([
    total.service.create(alice, req({ couponCode: 'RUSH' }), NOW),
    total.service.create(bob, req({ couponCode: 'RUSH', startTime: '12:00' }), NOW),
    total.service.create(carol, req({ couponCode: 'RUSH', startTime: '13:00' }), NOW),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(total.db.tables.couponRedemption!.length, 1);
  assert.equal(total.db.tables.booking!.length, 1, 'refused requests leave no booking');
  assert.equal(total.db.locks.filter((l) => l === 'RUSH').length, 3, 'every request locked the coupon row');
  const each = world();
  addCoupon(each.db, { code: 'MINE', perCustomerUsageLimit: 1 });
  const mine = await Promise.allSettled([
    each.service.create(alice, req({ couponCode: 'MINE' }), NOW),
    each.service.create(alice, req({ couponCode: 'MINE', startTime: '12:00' }), NOW),
  ]);
  assert.equal(mine.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(each.db.tables.couponRedemption!.length, 1);
});

await check('F2 atomicity: if recording the redemption fails, the booking is rolled back too', async () => {
  const { db, service } = world();
  addCoupon(db);
  const realCreate = db.couponRedemption.create;
  db.couponRedemption.create = async () => { throw new Error('insert failed'); };
  await assert.rejects(service.create(alice, req({ couponCode: 'WELCOME10' }), NOW), /insert failed/);
  db.couponRedemption.create = realCreate;
  assert.deepEqual(counts(db), { bookings: 0, redemptions: 0, audit: 0 });
});

// ───────────── F4: automatic discounts at booking time ─────────────

function addAuto(db: P4Fake, over: Record<string, unknown> = {}) {
  const n = db.tables.automaticDiscount!.length + 1;
  const row = {
    id: `auto-${n}`, nameAr: `عرض ${n}`, kind: 'PERCENTAGE', value: D(10), active: true, startDate: null, endDate: null,
    minEligibleAmount: null, maxDiscountAmount: null, createdAt: new Date(NOW.getTime() + n * 1000), updatedAt: NOW, ...over,
  };
  db.tables.automaticDiscount!.push(row);
  return row;
}

await check('F4 automatic discount: applied without a code to quote and booking; snapshot AUTOMATIC + id; no redemption', async () => {
  const { db, service } = world();
  const auto = addAuto(db);
  const q = await service.quote(alice, req(), NOW);
  // 300 - 10% = 270; + 25 delivery (not discounted) = 295; VAT inside = 38.48
  assert.deepEqual(q.pricing, {
    discountableAmount: 300, discountAmount: 30, discountSource: 'AUTOMATIC', couponCode: null, deliveryFee: 25, vatRate: VAT_RATE, vatAmount: 38.48, totalPayable: 295,
  });
  const b = await service.create(alice, req(), NOW);
  assert.deepEqual(b.pricing, q.pricing, 'booking equals the quote');
  const row = db.tables.booking![0]!;
  assert.deepEqual([row.discountSource, row.discountReference], ['AUTOMATIC', auto.id]);
  assert.ok(row.discountAmount.equals(D(30)) && row.totalPayable.equals(D(295)) && row.deliveryFee.equals(D(25)));
  assert.equal(db.tables.couponRedemption!.length, 0, 'automatic discounts have no redemptions');
  assert.deepEqual(db.tables.auditLog!.find((a) => a.action === 'BOOKING_CREATED')!.after, { status: 'PENDING', source: 'WEBSITE', totalPayable: 295, automaticDiscountId: auto.id, discountAmount: 30 });
  await service.cancelOwn(alice, b.id, undefined, NOW);
  assert.equal(db.tables.booking![0]!.status, 'CANCELLED', 'cancellation unaffected');
});

await check('F4 eligibility: inactive, not started, expired (Riyadh days) and below minimum are ignored; full price, booking succeeds', async () => {
  const { db, service } = world();
  addAuto(db, { active: false });
  addAuto(db, { startDate: new Date('2037-11-23T00:00:00Z') });
  addAuto(db, { endDate: new Date('2037-11-21T00:00:00Z') });
  addAuto(db, { minEligibleAmount: D(500) });
  const q = await service.quote(alice, req(), NOW);
  assert.deepEqual([q.pricing.discountAmount, q.pricing.discountSource, q.pricing.totalPayable], [0, null, 325]);
  const withAddon = await service.quote(alice, req({ addonIds: ['add-1'] }), NOW);
  assert.equal(withAddon.pricing.discountAmount, 0, '375.50 is still below 500');
  const b = await service.create(alice, req(), NOW);
  assert.equal(b.pricing.discountSource, null);
  const { db: db2, service: s2 } = world();
  addAuto(db2, { endDate: new Date('2037-11-22T00:00:00Z') });
  assert.equal((await s2.quote(alice, req(), new Date('2037-11-22T20:59:59Z'))).pricing.discountAmount, 30, 'last Riyadh second of the end day');
  assert.equal((await s2.quote(alice, req(), new Date('2037-11-22T21:00:00Z'))).pricing.discountAmount, 0, 'next Riyadh day');
});

await check('F4 amounts: the maximum discount caps it; a fixed discount above the services never touches the delivery fee', async () => {
  const capped = world();
  addAuto(capped.db, { value: D(50), maxDiscountAmount: D(80) });
  assert.deepEqual(
    [(await capped.service.quote(alice, req(), NOW)).pricing.discountAmount, (await capped.service.quote(alice, req(), NOW)).pricing.totalPayable],
    [80, 245],
  );
  const huge = world();
  addAuto(huge.db, { kind: 'FIXED', value: D(1000) });
  const p = (await huge.service.quote(alice, req(), NOW)).pricing;
  assert.deepEqual([p.discountAmount, p.deliveryFee, p.totalPayable, p.vatAmount], [300, 25, 25, 3.26]);
});

await check('F4 one discount per booking: larger wins, coupon wins ties, a smaller coupon is refused (NOT_SELECTED); never combined', async () => {
  const { db, service } = world();
  addAuto(db); // 10% = 30
  addCoupon(db, { code: 'BIGGER', value: D(20) }); // 60
  addCoupon(db, { code: 'SMALLER', value: D(5) }); // 15
  addCoupon(db, { code: 'EQUAL', kind: 'FIXED', value: D(30) }); // 30
  const bigger = await service.create(alice, req({ couponCode: 'BIGGER' }), NOW);
  assert.deepEqual([bigger.pricing.discountSource, bigger.pricing.couponCode, bigger.pricing.discountAmount, bigger.pricing.totalPayable], ['COUPON', 'BIGGER', 60, 265]);
  assert.equal(db.tables.couponRedemption!.length, 1, 'only the coupon used is recorded');
  const details = await couponRefused(service.create(bob, req({ couponCode: 'SMALLER', startTime: '12:00' }), NOW), 'NOT_SELECTED');
  assert.equal(details.appliedDiscountAmount, 30, 'tells which amount the automatic offer gives');
  await couponRefused(service.quote(bob, req({ couponCode: 'SMALLER', startTime: '12:00' }), NOW), 'NOT_SELECTED');
  assert.equal(db.tables.booking!.length, 1, 'refused booking writes nothing');
  const equal = await service.quote(bob, req({ couponCode: 'EQUAL', startTime: '12:00' }), NOW);
  assert.deepEqual([equal.pricing.discountSource, equal.pricing.discountAmount], ['COUPON', 30], 'coupon wins a tie');
  const noCode = await service.quote(bob, req({ startTime: '12:00' }), NOW);
  assert.deepEqual([noCode.pricing.discountSource, noCode.pricing.discountAmount], ['AUTOMATIC', 30]);
});

await check('F4 several automatic discounts: the larger applies; on a tie the oldest one', async () => {
  const { db, service } = world();
  const older = addAuto(db, { value: D(10) }); // 30
  addAuto(db, { kind: 'FIXED', value: D(30) }); // 30, newer
  await service.create(alice, req(), NOW);
  assert.equal(db.tables.booking![0]!.discountReference, older.id, 'tie: oldest wins');
  const best = addAuto(db, { kind: 'FIXED', value: D(40) });
  await service.create(bob, req({ startTime: '12:00' }), NOW);
  assert.equal(db.tables.booking![1]!.discountReference, best.id, 'larger wins');
});

await check('F4 booking re-reads offers in its transaction: one deactivated after the quote is not applied', async () => {
  const { db, service } = world();
  const auto = addAuto(db);
  assert.equal((await service.quote(alice, req(), NOW)).pricing.discountAmount, 30);
  auto.active = false;
  const b = await service.create(alice, req(), NOW);
  assert.deepEqual([b.pricing.discountAmount, b.pricing.totalPayable], [0, 325]);
});

// ───────────── Customer isolation and views ─────────────

await check('customer isolation: own list/details only; another customer\'s booking is 404; no staff data exposed', async () => {
  const { service } = world();
  const a = await service.create(alice, req(), NOW);
  await service.create(bob, req({ startTime: '12:00' }), NOW);
  assert.deepEqual((await service.listOwn(alice.id)).map((b) => b.id), [a.id]);
  assert.equal((await service.getOwn(alice.id, a.id)).id, a.id);
  await rejects(service.getOwn(bob.id, a.id), 'BOOKING_NOT_FOUND', 404);
  await rejects(service.cancelOwn(bob, a.id, undefined, NOW), 'BOOKING_NOT_FOUND', 404);
  const json = JSON.stringify(await service.getOwn(alice.id, a.id));
  assert.ok(!/staffId|st-a|st-b|customerId|pricingBreakdown/.test(json));
  const adminView = await service.get(a.id);
  assert.equal(adminView.staffId, 'st-a');
  assert.equal(adminView.customerId, 'cust-alice');
});

await check('routes: create and /me/bookings are CLIENT-only; listing, details and status changes are ADMIN-only; none public', () => {
  const r = new Reflector();
  const roles = (cls: { prototype: object }, h: string) =>
    r.getAllAndOverride(ROLES_KEY, [(cls.prototype as Record<string, () => void>)[h]!, cls as never]);
  assert.deepEqual(roles(BookingsController, 'create'), ['CLIENT']);
  for (const h of ['list', 'get', 'updateStatus']) assert.deepEqual(roles(BookingsController, h), ['ADMIN']);
  for (const h of ['list', 'get', 'cancel']) assert.deepEqual(roles(MyBookingsController, h), ['CLIENT']);
  for (const cls of [BookingsController, MyBookingsController]) {
    for (const h of Object.getOwnPropertyNames(cls.prototype).filter((n) => n !== 'constructor')) {
      assert.ok(!r.get(IS_PUBLIC_KEY, (cls.prototype as unknown as Record<string, () => void>)[h]!), `${cls.name}.${h}`);
    }
  }
});

// ───────────── Cancellation and transitions ─────────────

await check('cancellation policy: >= 12 h free, 3-12 h 50 %, < 3 h 100 %, after start not allowed', () => {
  const start = new Date('2037-12-01T07:00:00Z');
  const before = (h: number) => new Date(start.getTime() - h * 3_600_000);
  assert.equal(customerCancellationFeePercent(start, before(12)), 0);
  assert.equal(customerCancellationFeePercent(start, before(11.99)), 50);
  assert.equal(customerCancellationFeePercent(start, before(3)), 50);
  assert.equal(customerCancellationFeePercent(start, before(2.99)), 100);
  assert.equal(customerCancellationFeePercent(start, start), null);
});

await check('customer cancel: records fee and frees the slot; second cancel and cancel after start -> 409', async () => {
  const { db, availability, service } = world(['st-a']);
  const b = await service.create(alice, req(), NOW);
  const fourHoursBefore = new Date('2037-12-01T03:00:00Z');
  const cancelled = await service.cancelOwn(alice, b.id, 'ظرف طارئ', fourHoursBefore);
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(cancelled.cancellationFeePercent, 50);
  assert.equal(db.tables.booking![0]!.cancelledByUserId, 'cust-alice');
  await rejects(service.cancelOwn(alice, b.id, undefined, fourHoursBefore), 'BOOKING_CANNOT_CANCEL', 409);
  assert.ok((await availability.getSlots({ serviceId: 'srv', branchId: 'br', date: DATE }, NOW)).slots.some((s) => s.startTime === '10:00'));
  const c = await service.create(bob, req(), NOW);
  await rejects(service.cancelOwn(bob, c.id, undefined, new Date('2037-12-01T07:30:00Z')), 'BOOKING_CANNOT_CANCEL', 409);
});

await check('admin transitions: valid path PENDING -> CONFIRMED -> COMPLETED; invalid ones -> 409; terminal is final', async () => {
  const { db, service } = world();
  const b = await service.create(alice, req(), NOW);
  await rejects(service.updateStatus(admin, b.id, 'COMPLETED', undefined, NOW), 'BOOKING_INVALID_TRANSITION', 409);
  await rejects(service.updateStatus(admin, b.id, 'PENDING', undefined, NOW), 'BOOKING_INVALID_TRANSITION', 409);
  assert.equal((await service.updateStatus(admin, b.id, 'CONFIRMED', undefined, NOW)).status, 'CONFIRMED');
  await rejects(service.updateStatus(admin, b.id, 'COMPLETED', undefined, NOW), 'BOOKING_INVALID_TRANSITION', 409); // not started yet
  const afterStart = new Date('2037-12-01T08:00:00Z');
  assert.equal((await service.updateStatus(admin, b.id, 'COMPLETED', undefined, afterStart)).status, 'COMPLETED');
  for (const to of ['CANCELLED', 'NO_SHOW', 'CONFIRMED'] as const) {
    await rejects(service.updateStatus(admin, b.id, to, undefined, afterStart), 'BOOKING_INVALID_TRANSITION', 409);
  }
  await rejects(service.cancelOwn(alice, b.id, undefined, NOW), 'BOOKING_CANNOT_CANCEL', 409);
  assert.ok(db.tables.auditLog!.filter((a) => a.action === 'BOOKING_STATUS_CHANGED').length === 2);
  const c = await service.create(bob, req({ startTime: '12:00' }), NOW);
  const adminCancel = await service.updateStatus(admin, c.id, 'CANCELLED', 'إغلاق', NOW);
  assert.equal(adminCancel.status, 'CANCELLED');
  assert.equal(adminCancel.cancellationFeePercent, 0, 'admin-initiated cancellation never carries a fee');
  await rejects(service.updateStatus(admin, 'ghost', 'CONFIRMED', undefined, NOW), 'BOOKING_NOT_FOUND', 404);
  assert.equal(checkAdminTransition('CONFIRMED', 'NO_SHOW', new Date(0), NOW), null);
});

await check('admin list filters by status, date and branch', async () => {
  const { service } = world();
  const b = await service.create(alice, req(), NOW);
  await service.create(bob, req({ startTime: '12:00' }), NOW);
  await service.updateStatus(admin, b.id, 'CONFIRMED', undefined, NOW);
  assert.equal((await service.list({})).length, 2);
  assert.deepEqual((await service.list({ status: 'CONFIRMED' })).map((x) => x.id), [b.id]);
  assert.equal((await service.list({ date: '2037-12-02' })).length, 0);
  assert.equal((await service.list({ branchId: 'br', date: DATE })).length, 2);
});

// ───────────── Staff: own assigned bookings ─────────────

/** World with linked staff accounts, customer users and the P7 notifier (capturing mail). */
async function staffWorld() {
  const { db } = world(['st-a', 'st-b']);
  db.tables.staff!.find((s) => s.id === 'st-a')!.userId = 'u-staff-a';
  db.tables.staff!.find((s) => s.id === 'st-b')!.userId = 'u-staff-b';
  db.tables.staff!.push({ id: 'st-off', branchId: 'br', active: false, userId: 'u-staff-off' });
  db.tables.user!.push(
    { id: 'cust-alice', name: 'سارة', phone: '+966500000001', email: 'sara@example.test', role: 'CLIENT', active: true, emailVerifiedAt: new Date() },
    { id: 'cust-bob', name: 'منى', phone: null, email: 'mona@example.test', role: 'CLIENT', active: true, emailVerifiedAt: new Date() },
  );
  const sent: string[] = [];
  const mail = { configured: true, send: async () => {}, sendNotification: async (m: { kind: string }) => { sent.push(m.kind); } };
  const notifier = new CustomerNotifier(db as never, new NotificationsService(db as never), mail as never);
  const availability = new AvailabilityService(db as never, new PrismaBookingsBusySource(db as never));
  const service = new BookingsService(db as never, availability, new AuditService(db as never), notifier);
  const a = await service.create(alice, req(), NOW); // assigned to st-a (first free in id order)
  const b = await service.create(bob, req(), NOW); // st-a busy -> st-b
  return { db, service, a, b, sent };
}
const staffA: AuthUser = { id: 'u-staff-a', role: 'STAFF' };
const staffB: AuthUser = { id: 'u-staff-b', role: 'STAFF' };
const AFTER_START = new Date('2037-12-01T08:00:00Z');

await check('one booking number: the order number is the same for the customer, the dashboard and the specialist; null without an order', async () => {
  const { db, service, a, b } = await staffWorld();
  db.tables.order!.push({ id: 'ord-1', number: 1042 });
  db.tables.booking!.find((x) => x.id === a.id)!.orderId = 'ord-1';
  assert.equal((await service.getOwn(alice.id, a.id)).orderNumber, 1042);
  assert.equal((await service.get(a.id)).orderNumber, 1042);
  const [mine] = await service.listForStaff('u-staff-a');
  assert.equal(mine!.orderNumber, 1042);
  assert.ok(!('orderId' in mine!), 'the specialist gets the number only');
  assert.equal((await service.get(b.id)).orderNumber, null);
});

await check('staff ownership: list and details show only bookings assigned to the caller; others answer 404', async () => {
  const { service, a, b } = await staffWorld();
  assert.deepEqual((await service.listForStaff('u-staff-a')).map((x) => x.id), [a.id]);
  assert.deepEqual((await service.listForStaff('u-staff-b')).map((x) => x.id), [b.id]);
  assert.equal((await service.getForStaff('u-staff-a', a.id)).id, a.id);
  await rejects(service.getForStaff('u-staff-a', b.id), 'BOOKING_NOT_FOUND', 404);
  await rejects(service.updateStatusAsStaff(staffA, b.id, 'COMPLETED', AFTER_START), 'BOOKING_NOT_FOUND', 404);
  await rejects(service.getForStaff('u-staff-a', 'ghost'), 'BOOKING_NOT_FOUND', 404);
});

await check('inactive or unlinked staff profiles are refused (403 STAFF_PROFILE_NOT_FOUND)', async () => {
  const { service, a } = await staffWorld();
  await rejects(service.listForStaff('u-staff-off'), 'STAFF_PROFILE_NOT_FOUND', 403);
  await rejects(service.listForStaff('u-nobody'), 'STAFF_PROFILE_NOT_FOUND', 403);
  await rejects(service.updateStatusAsStaff({ id: 'u-staff-off', role: 'STAFF' }, a.id, 'COMPLETED', AFTER_START), 'STAFF_PROFILE_NOT_FOUND', 403);
});

await check('customer privacy: staff view has customer name + phone only, plus the amount to collect; no ids, prices or other customers', async () => {
  const { service, a } = await staffWorld();
  const view = await service.getForStaff('u-staff-a', a.id);
  assert.deepEqual(view.customer, { name: 'سارة', phone: '+966500000001' });
  assert.equal(view.serviceNameAr, 'مساج');
  const json = JSON.stringify(await service.listForStaff('u-staff-a'));
  // totalPayable, amountDue and paymentStatus are shown on purpose: the specialist collects cash at the visit.
  assert.ok(!/customerId|staffId|pricing|"price|paidAmount|cust-alice|منى|sara@example/.test(json), json);
});

await check('admin identity: list/details include customer name, email and phone; missing phone -> null; missing account -> null', async () => {
  const { db, service, a, b } = await staffWorld();
  assert.deepEqual((await service.get(a.id)).customer, { name: 'سارة', email: 'sara@example.test', phone: '+966500000001' });
  const list = await service.list({});
  assert.deepEqual(list.find((x) => x.id === b.id)!.customer, { name: 'منى', email: 'mona@example.test', phone: null });
  db.tables.user = db.tables.user!.filter((u) => u.id !== 'cust-alice');
  const orphan = await service.get(a.id);
  assert.equal(orphan.customer, null);
  assert.equal(orphan.customerId, 'cust-alice');
});

await check('identity privacy: customer and staff booking views never include customer email or the admin contact object', async () => {
  const { service, a } = await staffWorld();
  for (const v of [await service.getOwn(alice.id, a.id), ...(await service.listOwn(alice.id))]) {
    assert.ok(!('customer' in v), 'no customer object in the customer view');
    assert.ok(!/sara@example|mona@example|email/.test(JSON.stringify(v)));
  }
  const staffView = await service.getForStaff('u-staff-a', a.id);
  assert.deepEqual(Object.keys(staffView.customer).sort(), ['name', 'phone']);
  assert.ok(!/email/.test(JSON.stringify(await service.listForStaff('u-staff-a'))));
});

await check('allowed: CONFIRMED -> COMPLETED / NO_SHOW after the start; audited as staff; completion notifies the customer', async () => {
  const { db, service, a, b, sent } = await staffWorld();
  await service.updateStatus(admin, a.id, 'CONFIRMED', undefined, NOW);
  await service.updateStatus(admin, b.id, 'CONFIRMED', undefined, NOW);
  sent.length = 0;
  const before = db.tables.notification!.length;
  assert.equal((await service.updateStatusAsStaff(staffA, a.id, 'COMPLETED', AFTER_START)).status, 'COMPLETED');
  assert.equal((await service.updateStatusAsStaff(staffB, b.id, 'NO_SHOW', AFTER_START)).status, 'NO_SHOW');
  const audit = db.tables.auditLog!.filter((x) => x.action === 'BOOKING_STATUS_CHANGED' && x.after?.byStaff);
  assert.deepEqual(audit.map((x) => [x.actorUserId, x.after.status]), [['u-staff-a', 'COMPLETED'], ['u-staff-b', 'NO_SHOW']]);
  const added = db.tables.notification!.slice(before);
  assert.deepEqual(added.map((n) => [n.userId, n.type]), [['cust-alice', 'CUSTOMER_BOOKING_COMPLETED']], 'NO_SHOW is not notified');
  assert.deepEqual(sent, ['BOOKING_COMPLETED']);
});

await check('rejected: PENDING, before the start, final statuses, and CANCELLED/CONFIRMED targets', async () => {
  const { db, service, a } = await staffWorld();
  await rejects(service.updateStatusAsStaff(staffA, a.id, 'COMPLETED', AFTER_START), 'BOOKING_INVALID_TRANSITION', 409); // PENDING
  await service.updateStatus(admin, a.id, 'CONFIRMED', undefined, NOW);
  await rejects(service.updateStatusAsStaff(staffA, a.id, 'COMPLETED', NOW), 'BOOKING_INVALID_TRANSITION', 409); // not started
  for (const to of ['CANCELLED', 'CONFIRMED', 'PENDING'] as const) {
    await rejects(service.updateStatusAsStaff(staffA, a.id, to, AFTER_START), 'BOOKING_INVALID_TRANSITION', 409);
  }
  await service.updateStatusAsStaff(staffA, a.id, 'COMPLETED', AFTER_START);
  await rejects(service.updateStatusAsStaff(staffA, a.id, 'NO_SHOW', AFTER_START), 'BOOKING_INVALID_TRANSITION', 409); // final
  assert.equal(db.tables.booking!.find((x) => x.id === a.id)!.status, 'COMPLETED');
  const v = appValidationPipe;
  const meta = { type: 'body' as const, metatype: UpdateStaffBookingStatusDto };
  for (const status of ['CANCELLED', 'CONFIRMED', 'PENDING', 'completed']) {
    await assert.rejects(Promise.resolve().then(() => v.transform({ status }, meta)), status);
  }
  await assert.rejects(Promise.resolve().then(() => v.transform({ status: 'COMPLETED', staffId: 'st-b' }, meta)), 'no extra fields');
});

await check('concurrency: admin cancels while staff completes -> exactly one wins; staff never overrides a changed status', async () => {
  const { db, service, a } = await staffWorld();
  await service.updateStatus(admin, a.id, 'CONFIRMED', undefined, NOW);
  const results = await Promise.allSettled([
    service.updateStatusAsStaff(staffA, a.id, 'COMPLETED', AFTER_START),
    service.updateStatus(admin, a.id, 'CANCELLED', 'إغلاق', AFTER_START),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const final = db.tables.booking!.find((x) => x.id === a.id)!.status;
  assert.ok(final === 'COMPLETED' || final === 'CANCELLED');
  assert.equal(db.tables.auditLog!.filter((x) => x.action === 'BOOKING_STATUS_CHANGED' && x.entityId === a.id).length, 2, 'confirm + one winner');
});

await check('routes: staff bookings are STAFF-only and not public; admin and customer booking routes unchanged', () => {
  const r = new Reflector();
  const roles = (cls: { prototype: object }, h: string) =>
    r.getAllAndOverride(ROLES_KEY, [(cls.prototype as unknown as Record<string, () => void>)[h]!, cls as never]);
  for (const h of ['list', 'get', 'updateStatus']) {
    assert.deepEqual(roles(StaffBookingsController, h), ['STAFF']);
    assert.ok(!r.get(IS_PUBLIC_KEY, (StaffBookingsController.prototype as unknown as Record<string, () => void>)[h]!));
  }
  assert.deepEqual(roles(BookingsController, 'create'), ['CLIENT']);
  for (const h of ['list', 'get', 'updateStatus']) assert.deepEqual(roles(BookingsController, h), ['ADMIN']);
  for (const h of ['list', 'get', 'cancel']) assert.deepEqual(roles(MyBookingsController, h), ['CLIENT']);
});


// ───────────── Slice 2: package bookings and safe retries ─────────────

function addPackage(db: P4Fake, over: Record<string, unknown> = {}) {
  db.tables.service!.push({ id: 'srv2', nameAr: 'تنظيف بشرة', active: true, durationMinutes: 45, price: D(200), category: { id: 'cat', active: true }, addons: [] });
  db.tables.servicePackage!.push({
    id: 'pkg', nameAr: 'باقة الاسترخاء', active: true, price: D(450), durationMinutes: 120,
    items: [
      { serviceId: 'srv', sortOrder: 1, service: { id: 'srv', active: true, category: { active: true } } },
      { serviceId: 'srv2', sortOrder: 2, service: { id: 'srv2', active: true, category: { active: true } } },
    ],
    ...over,
  });
}

await check('package booking: one visit at the package price and duration, staff must perform every service in it', async () => {
  const { db, service, availability } = world(['st-a', 'st-b']);
  addPackage(db);
  db.tables.staffService!.push({ staffId: 'st-b', serviceId: 'srv2' }); // only st-b performs both services
  const slots = await availability.getSlots({ packageId: 'pkg', branchId: 'br', date: DATE }, NOW);
  assert.equal(slots.durationMinutes, 120);
  assert.equal(slots.packageId, 'pkg');
  assert.ok(slots.slots.every((s) => s.availableStaffCount === 1));
  const b = await service.create(alice, req({ serviceId: undefined, packageId: 'pkg' }), NOW);
  assert.equal(b.durationMinutes, 120);
  assert.equal(b.endTime, '12:00');
  assert.equal(b.serviceNameAr, 'باقة الاسترخاء');
  assert.equal(b.pricing.discountableAmount, 450);
  assert.equal(b.pricing.totalPayable, 475, 'package price + delivery fee');
  const row = db.tables.booking!.at(-1)!;
  assert.equal(row.staffId, 'st-b');
  assert.equal(row.packageId, 'pkg');
  assert.equal(row.serviceId, 'srv', 'first service of the package');
});

await check('package booking: no coupon or automatic discount on top; add-ons refused; inactive package or service refused; one of service/package', async () => {
  const { db, service } = world();
  addPackage(db);
  for (const id of ['st-a', 'st-b']) db.tables.staffService!.push({ staffId: id, serviceId: 'srv2' });
  addCoupon(db);
  await couponRefused(service.create(alice, req({ serviceId: undefined, packageId: 'pkg', couponCode: 'WELCOME10' }), NOW), 'NOT_SELECTED');
  addAuto(db);
  const b = await service.create(alice, req({ serviceId: undefined, packageId: 'pkg' }), NOW);
  assert.equal(b.pricing.discountAmount, 0, 'automatic discount not applied to a package');
  await rejects(service.create(bob, req({ serviceId: undefined, packageId: 'pkg', addonIds: ['add-1'] }), NOW), 'ADDON_NOT_FOUND', 400);
  await rejects(service.create(bob, req({ packageId: 'pkg' }), NOW), 'VALIDATION_FAILED', 400);
  await rejects(service.create(bob, req({ serviceId: undefined }), NOW), 'VALIDATION_FAILED', 400);
  db.tables.service!.find((s) => s.id === 'srv2')!.active = false;
  db.tables.servicePackage![0]!.items[1].service.active = false;
  await rejects(service.create(bob, req({ serviceId: undefined, packageId: 'pkg', startTime: '12:00' }), NOW), 'PACKAGE_NOT_FOUND', 404);
});

await check('safe retries: the same requestId returns the same booking (sequential and concurrent); other keys create new ones', async () => {
  const { db, service } = world();
  const a1 = await service.create(alice, req({ requestId: 'req-00000001' }), NOW);
  const a2 = await service.create(alice, req({ requestId: 'req-00000001' }), NOW);
  assert.equal(a2.id, a1.id);
  assert.equal(db.tables.booking!.length, 1);
  const [c1, c2] = await Promise.all([
    service.create(bob, req({ startTime: '12:00', requestId: 'req-00000002' }), NOW),
    service.create(bob, req({ startTime: '12:00', requestId: 'req-00000002' }), NOW),
  ]);
  assert.equal(c1.id, c2.id, 'concurrent retry gets the first booking, not an overlap error');
  assert.equal(db.tables.booking!.length, 2);
  await rejects(service.create(alice, req({ requestId: 'req-00000003' }), NOW), 'BOOKING_CUSTOMER_OVERLAP', 409);
  const v = appValidationPipe;
  await assert.rejects(Promise.resolve().then(() => v.transform({ ...req(), requestId: 'bad key!' }, { type: 'body', metatype: CreateBookingDto })));
});


// ───────────── Slice 3: customer reschedule ─────────────

await check('reschedule: moves to a free time (same staff kept, can overlap its own old slot), price snapshot kept, audited', async () => {
  const { db, service } = world();
  const b = await service.create(alice, req({ addonIds: ['add-1'] }), NOW); // 10:00-11:30, st-a
  const moved = await service.rescheduleOwn(alice, b.id, { date: DATE, startTime: '10:30' }, NOW);
  assert.equal(moved.startTime, '10:30');
  assert.equal(moved.endTime, '12:00', 'duration kept (service + add-on)');
  assert.equal(moved.pricing.totalPayable, b.pricing.totalPayable);
  const row = db.tables.booking![0]!;
  assert.equal(row.staffId, 'st-a', 'current staff kept');
  assert.equal(row.startsAt.toISOString(), '2037-12-01T07:30:00.000Z');
  assert.ok(db.tables.auditLog!.some((a) => a.action === 'BOOKING_RESCHEDULED_BY_CUSTOMER' && a.entityId === b.id));
});

await check('reschedule: another staff member when the current one is busy; refused when nobody is free, too late, not owned, or overlapping', async () => {
  const { db, service } = world();
  const mine = await service.create(alice, req({ startTime: '10:00' }), NOW); // st-a 10-11
  await service.create(bob, req({ startTime: '12:00' }), NOW); // st-a 12-13
  await service.rescheduleOwn(alice, mine.id, { date: DATE, startTime: '12:00' }, NOW);
  assert.equal(db.tables.booking!.find((b) => b.id === mine.id)!.staffId, 'st-b', 'moved to the free staff member');
  await service.create(carol, req({ startTime: '10:00' }), NOW);
  await rejects(service.rescheduleOwn(alice, mine.id, { date: DATE, startTime: '15:00' }, NOW), 'BOOKING_SLOT_UNAVAILABLE', 409);
  await rejects(service.rescheduleOwn(bob, mine.id, { date: DATE, startTime: '10:00' }, NOW), 'BOOKING_NOT_FOUND', 404);
  const late = new Date('2037-12-01T00:30:00Z'); // 03:30 Riyadh, under 12 h before 12:00
  await rejects(service.rescheduleOwn(alice, mine.id, { date: DATE, startTime: '13:00' }, late), 'BOOKING_CANNOT_RESCHEDULE', 409);
});

await check('completion code: 4 digits on every booking, never shown to staff; required to complete only when the setting is on', async () => {
  const { db, a } = await staffWorld();
  assert.match(a.completionCode ?? '', /^\d{4}$/);
  const availability = new AvailabilityService(db as never, new PrismaBookingsBusySource(db as never));
  let required = true;
  const settings = { get: async () => ({ allowStaffChoice: false, requireCompletionCode: required }) };
  const service = new BookingsService(db as never, availability, new AuditService(db as never), undefined, undefined, undefined, undefined, settings as never);
  assert.ok(!JSON.stringify(await service.getForStaff('u-staff-a', a.id)).includes(a.completionCode!), 'staff never sees the code');
  await service.updateStatus(admin, a.id, 'CONFIRMED', undefined, NOW);
  await rejects(service.updateStatusAsStaff(staffA, a.id, 'COMPLETED', AFTER_START), 'COMPLETION_CODE_INVALID', 409);
  const wrong = a.completionCode === '0000' ? '1111' : '0000';
  await rejects(service.updateStatusAsStaff(staffA, a.id, 'COMPLETED', AFTER_START, wrong), 'COMPLETION_CODE_INVALID', 409);
  assert.equal((await service.updateStatusAsStaff(staffA, a.id, 'COMPLETED', AFTER_START, a.completionCode!)).status, 'COMPLETED');
  required = false;
  void required;
});

await check('override availability: the admin books a busy / off-hours specialist; marked; needs a staffId', async () => {
  const { db, service } = world();
  await service.create(alice, req(), NOW); // st-a busy at 10:00
  const busy = Object.assign(new AdminCreateBookingDto(), { ...req({ startTime: '10:00' }), customerId: 'cust-bob', source: 'PHONE', staffId: 'st-a' });
  db.tables.user!.push({ id: 'cust-bob', name: 'منى', phone: null, role: 'CLIENT', active: true });
  await rejects(service.adminCreate(admin, busy, NOW), 'BOOKING_SLOT_UNAVAILABLE', 409);
  const forced = await service.adminCreate(admin, Object.assign(busy, { overrideAvailability: true }), NOW);
  assert.equal(forced.staffId, 'st-a');
  assert.equal(forced.availabilityOverridden, true);
  const offHours = await service.adminCreate(admin, Object.assign(new AdminCreateBookingDto(), { ...req({ startTime: '20:00' }), customerId: 'cust-bob', source: 'PHONE', staffId: 'st-b', overrideAvailability: true }), NOW);
  assert.equal(offHours.startTime, '20:00');
  await rejects(service.adminCreate(admin, Object.assign(new AdminCreateBookingDto(), { ...req({ startTime: '13:00' }), customerId: 'cust-bob', source: 'PHONE', overrideAvailability: true }), NOW), 'VALIDATION_FAILED', 400);
});

console.log(`\n${passed} checks passed`);

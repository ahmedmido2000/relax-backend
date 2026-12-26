/**
 * P5 manual payments on the in-memory FakePrisma: cash and bank transfer submission, server-side amount validation,
 * ownership isolation, duplicate/concurrent submissions and confirmations, rejection, invalid transitions and the
 * booking payment status. No database, no network, no gateway, no file writes.
 *   npx tsx scripts/payments.test.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Reflector } from '@nestjs/core';
import { AuditService } from '../src/audit/audit.service.js';
import { IS_PUBLIC_KEY, ROLES_KEY, type AuthUser } from '../src/auth/auth.decorators.js';
import { AvailabilityService } from '../src/availability/availability.service.js';
import { BOOKING_CANCELLED_PAYMENT_REASON, BookingsService } from '../src/bookings/bookings.service.js';
import { appValidationPipe } from '../src/common/validation.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { SubmitPaymentDto } from '../src/payments/dto/payment.dto.js';
import { bookingPaymentStatus, outstandingAmount } from '../src/payments/payment-rules.js';
import { MyPaymentsController, PaymentsController } from '../src/payments/payments.controller.js';
import { PaymentsService } from '../src/payments/payments.service.js';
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

type Model = FakePrisma['user'];
/** FakePrisma + bookings/payments, booking row lock, transactions serialized like PostgreSQL row locks. */
class P5Fake extends FakePrisma {
  override booking: Model;
  bookingAddon: Model;
  payment: Model;
  locks: string[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  constructor() {
    super();
    const model = (t: string, p: string) => (this as unknown as { model: (t: string, p: string) => Model }).model(t, p);
    Object.assign(this.tables, { booking: [], bookingAddon: [], payment: [] });
    this.booking = model('booking', 'bk');
    this.bookingAddon = model('bookingAddon', 'ba');
    this.payment = model('payment', 'pay');
  }
  override async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
    const sql = strings.join('?');
    if (/FROM bookings WHERE id = \? FOR UPDATE/.test(sql)) {
      this.locks.push(String(values[0]));
      return this.tables.booking!.some((b) => b.id === values[0]) ? [{ id: values[0] }] : [];
    }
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
const alice: AuthUser = { id: 'cust-alice', role: 'CLIENT' };
const bob: AuthUser = { id: 'cust-bob', role: 'CLIENT' };
const admin: AuthUser = { id: 'adm', role: 'ADMIN' };

function world() {
  const db = new P5Fake();
  const booking = (id: string, over: Record<string, unknown> = {}) => ({
    id, customerId: 'cust-alice', branchId: 'br', serviceId: 'srv', staffId: 'st-a', date: new Date('2026-12-01T00:00:00Z'),
    startTime: '10:00', endTime: '11:00', startsAt: new Date('2026-12-01T07:00:00Z'), endsAt: new Date('2026-12-01T08:00:00Z'),
    durationMinutes: 60, status: 'PENDING', serviceNameAr: 'مساج', servicePrice: D(375.5), discountableAmount: D(375.5),
    discountAmount: D(0), discountSource: null, discountReference: null, deliveryFee: D(25), vatRate: D(0.15), vatAmount: D(52.24),
    totalPayable: D(400.5), pricingBreakdown: {}, customerNotes: null, cancelledAt: null, cancelledByUserId: null,
    cancellationReason: null, cancellationFeePercent: null, paidAmount: D(0), paymentStatus: 'UNPAID',
    createdAt: new Date(), updatedAt: new Date(), ...over,
  });
  db.tables.booking!.push(
    booking('bk-1'),
    booking('bk-done', { status: 'COMPLETED' }),
    booking('bk-cancelled', { status: 'CANCELLED' }),
    booking('bk-noshow', { status: 'NO_SHOW' }),
    booking('bk-bob', { customerId: 'cust-bob' }),
  );
  const payments = new PaymentsService(db as never, new AuditService(db as never));
  return { db, payments };
}
const cash = (amount: number) => Object.assign(new SubmitPaymentDto(), { method: 'CASH', amount });
const transfer = (amount: number, reference?: string) => Object.assign(new SubmitPaymentDto(), { method: 'BANK_TRANSFER', amount, reference });
const bk = (w: ReturnType<typeof world>, id = 'bk-1') => w.db.tables.booking!.find((b) => b.id === id)!;

// ───────────── Submission ─────────────

await check('cash: customer submits a PENDING record for the full amount; booking not yet paid', async () => {
  const w = world();
  const p = await w.payments.submit(alice, 'bk-1', cash(400.5));
  assert.equal(p.status, 'PENDING');
  assert.equal(p.method, 'CASH');
  assert.equal(p.amount, 400.5);
  assert.equal(p.reference, null);
  assert.equal(bk(w).paymentStatus, 'UNPAID');
  assert.ok(w.db.locks.includes('bk-1'), 'booking row locked');
  assert.ok(w.db.tables.auditLog!.some((a) => a.action === 'PAYMENT_SUBMITTED' && a.entityType === 'PAYMENT'));
});

await check('bank transfer: reference required and stored (trimmed); not written to the audit log', async () => {
  const w = world();
  await rejects(w.payments.submit(alice, 'bk-1', transfer(100)), 'VALIDATION_FAILED', 400);
  await rejects(w.payments.submit(alice, 'bk-1', transfer(100, '   ')), 'VALIDATION_FAILED', 400);
  const p = await w.payments.submit(alice, 'bk-1', transfer(100, ' TRX-2026/001 '));
  assert.equal(p.reference, 'TRX-2026/001');
  assert.ok(!JSON.stringify(w.db.tables.auditLog).includes('TRX-2026'));
});

await check('amount: server-side against total - confirmed - pending; invalid amounts rejected', async () => {
  const w = world();
  await rejects(w.payments.submit(alice, 'bk-1', cash(400.51)), 'PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING', 400);
  for (const bad of [0, -5, 10.005, Number.NaN, Number.POSITIVE_INFINITY]) {
    await rejects(w.payments.submit(alice, 'bk-1', cash(bad)), 'VALIDATION_FAILED', 400);
  }
  assert.equal(w.db.tables.payment!.length, 0);
  const pending = await w.payments.submit(alice, 'bk-1', cash(150));
  await w.payments.confirm(admin, pending.id);
  await rejects(w.payments.submit(alice, 'bk-1', cash(250.51)), 'PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING', 400);
  assert.equal((await w.payments.submit(alice, 'bk-1', transfer(250.5, 'TRX-2'))).amount, 250.5);
  assert.ok(outstandingAmount(D(400.5), D(150), D(250.5)).isZero());
  assert.ok(outstandingAmount(D(100), D(80), D(30)).isZero(), 'never negative');
});

await check('request validation: method enum (no CARD), amount decimals/minimum, reference charset, unknown fields', async () => {
  const meta = { type: 'body' as const, metatype: SubmitPaymentDto as never };
  const bad = (v: unknown) => assert.rejects(Promise.resolve().then(() => appValidationPipe.transform(v, meta)));
  await bad({ method: 'CARD', amount: 10 });
  await bad({ method: 'CASH', amount: 0 });
  await bad({ method: 'CASH', amount: 1.234 });
  await bad({ method: 'CASH', amount: '10' });
  await bad({ method: 'BANK_TRANSFER', amount: 10, reference: '<script>' });
  await bad({ method: 'CASH', amount: 10, status: 'CONFIRMED' });
  await appValidationPipe.transform({ method: 'BANK_TRANSFER', amount: 10.5, reference: 'حوالة 123' }, meta);
});

await check('ownership isolation: another customer\'s booking answers 404 for submit and list', async () => {
  const w = world();
  await rejects(w.payments.submit(bob, 'bk-1', cash(10)), 'BOOKING_NOT_FOUND', 404);
  await rejects(w.payments.listForBooking(bob, 'bk-1'), 'BOOKING_NOT_FOUND', 404);
  await rejects(w.payments.submit(alice, 'bk-bob', cash(10)), 'BOOKING_NOT_FOUND', 404);
  await rejects(w.payments.submit(alice, 'ghost', cash(10)), 'BOOKING_NOT_FOUND', 404);
  await w.payments.submit(alice, 'bk-1', cash(10));
  assert.equal((await w.payments.listForBooking(alice, 'bk-1')).length, 1);
  assert.ok(!JSON.stringify(await w.payments.listForBooking(alice, 'bk-1')).includes('reviewedByUserId'));
});

await check('eligibility: cancelled and no-show bookings are not payable; completed bookings are', async () => {
  const w = world();
  await rejects(w.payments.submit(alice, 'bk-cancelled', cash(10)), 'BOOKING_NOT_PAYABLE', 409);
  await rejects(w.payments.submit(alice, 'bk-noshow', cash(10)), 'BOOKING_NOT_PAYABLE', 409);
  assert.equal((await w.payments.submit(alice, 'bk-done', cash(400.5))).status, 'PENDING');
});

await check('duplicates: one PENDING record per booking; concurrent submissions -> exactly one', async () => {
  const w = world();
  await w.payments.submit(alice, 'bk-1', cash(100));
  await rejects(w.payments.submit(alice, 'bk-1', cash(50)), 'PAYMENT_PENDING_EXISTS', 409);
  const w2 = world();
  const results = await Promise.allSettled([w2.payments.submit(alice, 'bk-1', cash(400.5)), w2.payments.submit(alice, 'bk-1', cash(400.5))]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(w2.db.tables.payment!.length, 1);
});

// ───────────── Review ─────────────

await check('confirm: PENDING -> CONFIRMED with reviewer metadata; booking paid amount and status recomputed', async () => {
  const w = world();
  const first = await w.payments.submit(alice, 'bk-1', cash(100));
  const c = await w.payments.confirm(admin, first.id, new Date('2026-12-01T09:00:00Z'));
  assert.equal(c.status, 'CONFIRMED');
  assert.equal(c.reviewedByUserId, 'adm');
  assert.equal(c.reviewedAt, '2026-12-01T09:00:00.000Z');
  assert.equal(c.bookingPaidAmount, 100);
  assert.equal(bk(w).paymentStatus, 'PARTIALLY_PAID');
  assert.equal(bk(w).status, 'PENDING', 'booking lifecycle status is not changed by payments');
  const rest = await w.payments.submit(alice, 'bk-1', transfer(300.5, 'TRX-9'));
  await w.payments.confirm(admin, rest.id);
  assert.ok(bk(w).paidAmount.equals(D(400.5)));
  assert.equal(bk(w).paymentStatus, 'PAID');
  await rejects(w.payments.submit(alice, 'bk-1', cash(0.01)), 'PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING', 400);
  assert.ok(w.db.tables.auditLog!.filter((a) => a.action === 'PAYMENT_CONFIRMED').length === 2);
});

await check('duplicate confirmation: second confirm -> 409; concurrent confirms -> exactly one, amount counted once', async () => {
  const w = world();
  const p = await w.payments.submit(alice, 'bk-1', cash(200));
  await w.payments.confirm(admin, p.id);
  await rejects(w.payments.confirm(admin, p.id), 'PAYMENT_INVALID_TRANSITION', 409);
  const w2 = world();
  const q = await w2.payments.submit(alice, 'bk-1', cash(200));
  const results = await Promise.allSettled([w2.payments.confirm(admin, q.id), w2.payments.confirm(admin, q.id)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.ok(bk(w2).paidAmount.equals(D(200)), 'counted once');
});

await check('reject: reason recorded, booking unchanged, a new submission is allowed again', async () => {
  const w = world();
  const p = await w.payments.submit(alice, 'bk-1', transfer(400.5, 'TRX-404'));
  const r = await w.payments.reject(admin, p.id, ' الحوالة غير موجودة ');
  assert.equal(r.status, 'REJECTED');
  assert.equal(r.rejectionReason, 'الحوالة غير موجودة');
  assert.equal(r.reviewedByUserId, 'adm');
  assert.equal(bk(w).paymentStatus, 'UNPAID');
  assert.ok(bk(w).paidAmount.isZero());
  assert.equal((await w.payments.submit(alice, 'bk-1', cash(400.5))).status, 'PENDING', 'rejected amount is open again');
  assert.ok(w.db.tables.auditLog!.some((a) => a.action === 'PAYMENT_REJECTED'));
});

await check('invalid transitions: confirmed or rejected records are final; unknown payment -> 404', async () => {
  const w = world();
  const a = await w.payments.submit(alice, 'bk-1', cash(100));
  await w.payments.confirm(admin, a.id);
  await rejects(w.payments.reject(admin, a.id, 'late reject'), 'PAYMENT_INVALID_TRANSITION', 409);
  const b = await w.payments.submit(alice, 'bk-1', cash(100));
  await w.payments.reject(admin, b.id, 'not received');
  await rejects(w.payments.confirm(admin, b.id), 'PAYMENT_INVALID_TRANSITION', 409);
  await rejects(w.payments.reject(admin, b.id, 'again'), 'PAYMENT_INVALID_TRANSITION', 409);
  await rejects(w.payments.confirm(admin, 'ghost'), 'PAYMENT_NOT_FOUND', 404);
  assert.ok(bk(w).paidAmount.equals(D(100)));
});

await check('admin list/get: filters by status, method and booking; includes booking totals', async () => {
  const w = world();
  const a = await w.payments.submit(alice, 'bk-1', cash(100));
  await w.payments.confirm(admin, a.id);
  await w.payments.submit(alice, 'bk-done', transfer(50, 'TRX-50'));
  assert.equal((await w.payments.list({})).length, 2);
  assert.deepEqual((await w.payments.list({ status: 'PENDING' })).map((p) => p.bookingId), ['bk-done']);
  assert.equal((await w.payments.list({ method: 'CASH' })).length, 1);
  const one = await w.payments.get(a.id);
  assert.equal(one.bookingTotal, 400.5);
  assert.equal(one.bookingPaidAmount, 100);
  assert.equal(one.customerId, 'cust-alice');
});

await check('admin identity: payments include customer name, email and phone; missing account -> null; customer view excludes it', async () => {
  const w = world();
  w.db.tables.user!.push({ id: 'cust-alice', name: 'سارة', email: 'sara@example.test', phone: null, role: 'CLIENT', active: true });
  const mine = await w.payments.submit(alice, 'bk-1', cash(100));
  const other = await w.payments.submit(bob, 'bk-bob', cash(50));
  assert.deepEqual((await w.payments.get(mine.id)).customer, { name: 'سارة', email: 'sara@example.test', phone: null });
  const list = await w.payments.list({});
  assert.equal(list.find((p) => p.id === other.id)!.customer, null, 'no user row for cust-bob');
  assert.equal(list.find((p) => p.id === other.id)!.customerId, 'cust-bob');
  for (const v of [mine, ...(await w.payments.listForBooking(alice, 'bk-1'))]) {
    assert.ok(!('customer' in v));
    assert.ok(!/sara@example|email/.test(JSON.stringify(v)));
  }
});

// ───────────── Batch 3a: cancelled bookings and payments ─────────────
const BEFORE_START = new Date('2026-11-20T09:00:00Z'); // bk-* start 2026-12-01: > 12 h ahead (no fee)
const bookingsOf = (w: ReturnType<typeof world>) => new BookingsService(w.db as never, {} as AvailabilityService, new AuditService(w.db as never));

await check('customer cancellation rejects the pending payment in the same transaction (reason recorded, audited)', async () => {
  const w = world();
  const p = await w.payments.submit(alice, 'bk-1', cash(400.5));
  const view = await bookingsOf(w).cancelOwn(alice, 'bk-1', undefined, BEFORE_START);
  assert.equal(view.status, 'CANCELLED');
  const row = w.db.tables.payment!.find((x) => x.id === p.id)!;
  assert.deepEqual([row.status, row.rejectionReason, row.reviewedByUserId], ['REJECTED', BOOKING_CANCELLED_PAYMENT_REASON, null]);
  assert.ok(w.db.tables.auditLog!.some((a) => a.action === 'PAYMENT_REJECTED' && a.entityId === p.id));
  assert.equal(bk(w).paymentStatus, 'UNPAID');
  await rejects(w.payments.confirm(admin, p.id), 'BOOKING_NOT_PAYABLE', 409);
});

await check('admin cancellation rejects the pending payment; confirmed payments are left untouched', async () => {
  const w = world();
  const first = await w.payments.submit(alice, 'bk-1', cash(100));
  await w.payments.confirm(admin, first.id);
  const second = await w.payments.submit(alice, 'bk-1', cash(50));
  await bookingsOf(w).updateStatus(admin, 'bk-1', 'CANCELLED', 'test', BEFORE_START);
  const rows = Object.fromEntries(w.db.tables.payment!.map((x) => [x.id, x.status]));
  assert.deepEqual([rows[first.id], rows[second.id]], ['CONFIRMED', 'REJECTED']);
  assert.equal(Number(bk(w).paidAmount), 100, 'paid amount unchanged by the rejection');
});

await check('confirm refuses payments of cancelled or no-show bookings (409 BOOKING_NOT_PAYABLE); payment stays PENDING', async () => {
  for (const status of ['CANCELLED', 'NO_SHOW']) {
    const w = world();
    const p = await w.payments.submit(alice, 'bk-1', cash(100));
    bk(w).status = status; // e.g. a record left PENDING before this fix
    await rejects(w.payments.confirm(admin, p.id), 'BOOKING_NOT_PAYABLE', 409);
    assert.equal(w.db.tables.payment!.find((x) => x.id === p.id)!.status, 'PENDING', status);
    assert.equal(Number(bk(w).paidAmount), 0);
  }
  const w = world();
  const p = await w.payments.submit(alice, 'bk-1', cash(100));
  assert.equal((await w.payments.get(p.id)).bookingStatus, 'PENDING', 'admin payment view carries the booking status');
  assert.equal((await w.payments.confirm(admin, p.id)).status, 'CONFIRMED', 'payable bookings still confirm normally');
});

await check('booking integration: customer booking view shows paymentStatus and paidAmount from confirmed payments', async () => {
  const w = world();
  const p = await w.payments.submit(alice, 'bk-1', cash(100));
  await w.payments.confirm(admin, p.id);
  const bookings = new BookingsService(w.db as never, {} as AvailabilityService, new AuditService(w.db as never));
  const view = await bookings.getOwn(alice.id, 'bk-1');
  assert.equal(view.paymentStatus, 'PARTIALLY_PAID');
  assert.equal(view.paidAmount, 100);
  assert.equal(view.status, 'PENDING');
  assert.equal(bookingPaymentStatus(D(400.5), D(0)), 'UNPAID');
  assert.equal(bookingPaymentStatus(D(400.5), D(400.5)), 'PAID');
  assert.equal(bookingPaymentStatus(D(0), D(0)), 'PAID'); // fully discounted: nothing to pay
});

await check('routes: customer payment routes are CLIENT-only; review routes ADMIN-only; none public', () => {
  const r = new Reflector();
  const meta = (cls: { prototype: object }, h: string, key: string) =>
    r.getAllAndOverride(key, [(cls.prototype as unknown as Record<string, () => void>)[h]!, cls as never]);
  for (const h of ['submit', 'list']) assert.deepEqual(meta(MyPaymentsController, h, ROLES_KEY), ['CLIENT']);
  for (const h of ['list', 'get', 'confirm', 'reject']) assert.deepEqual(meta(PaymentsController, h, ROLES_KEY), ['ADMIN']);
  for (const [cls, hs] of [[MyPaymentsController, ['submit', 'list']], [PaymentsController, ['list', 'get', 'confirm', 'reject']]] as const) {
    for (const h of hs) assert.ok(!meta(cls, h, IS_PUBLIC_KEY), h);
  }
});

console.log(`\n${passed} checks passed`);

/**
 * P7 customer notifications on the in-memory FakePrisma: booking and payment events create exactly one in-app
 * notification for the right customer (inside the transaction), email goes out only after commit through the mail
 * abstraction (never real email), delivery failures never break the operation, and customers only see their own.
 * No database, no network, no file writes.
 *   npx tsx scripts/customer-notifications.test.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuditService } from '../src/audit/audit.service.js';
import { ROLES_KEY, type AuthUser } from '../src/auth/auth.decorators.js';
import type { AvailabilityService } from '../src/availability/availability.service.js';
import { BookingsService } from '../src/bookings/bookings.service.js';
import { CreateBookingDto } from '../src/bookings/dto/booking.dto.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { UnconfiguredMailProvider, type MailProvider, type NotificationEmail } from '../src/mail/mail.provider.js';
import { CustomerNotificationsController } from '../src/notifications/customer-notifications.controller.js';
import { CustomerNotifier, customerMessage, customerMessageEn, EXPIRED_TTL_REASON } from '../src/notifications/customer-notifier.service.js';
import { NotificationsController } from '../src/notifications/notifications.controller.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';
import { SubmitPaymentDto } from '../src/payments/dto/payment.dto.js';
import { PaymentsService } from '../src/payments/payments.service.js';
import { FakePrisma } from './support/fake-prisma.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
async function rejects(p: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(p, (e: { getResponse?: () => { error?: { code?: string } } }) => {
    assert.equal(e.getResponse?.().error?.code, code);
    return true;
  });
}

type Model = FakePrisma['user'];
/** FakePrisma + bookings/payments; transactions serialized, Decimal-safe rollback, `inTransaction` flag. */
class P7Fake extends FakePrisma {
  override booking: Model;
  bookingAddon: Model;
  payment: Model;
  inTransaction = false;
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
    if (/FROM bookings WHERE id = \? FOR UPDATE/.test(strings.join('?'))) {
      return this.tables.booking!.some((b) => b.id === values[0]) ? [{ id: values[0] }] : [];
    }
    return super.$queryRaw(strings, ...values);
  }
  override async $transaction<T>(fn: (tx: FakePrisma) => Promise<T>): Promise<T> {
    const run = async () => {
      const snapshot = Object.fromEntries(Object.entries(this.tables).map(([k, rows]) => [k, rows.map((r) => ({ ...r }))]));
      this.inTransaction = true;
      try {
        return await fn(this);
      } catch (e) {
        this.tables = snapshot;
        throw e;
      } finally {
        this.inTransaction = false;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

class CapturingMail implements MailProvider {
  readonly configured = true;
  sent: (NotificationEmail & { duringTransaction: boolean })[] = [];
  constructor(private readonly db: P7Fake, private readonly fail = false) {}
  async send(): Promise<void> {}
  async sendNotification(m: NotificationEmail): Promise<void> {
    this.sent.push({ ...m, duringTransaction: this.db.inTransaction });
    if (this.fail) throw new Error('provider down: sara@example.com');
  }
}

const D = (n: number) => new Prisma.Decimal(n);
const alice: AuthUser = { id: 'cust-alice', role: 'CLIENT' };
const bob: AuthUser = { id: 'cust-bob', role: 'CLIENT' };
const admin: AuthUser = { id: 'adm', role: 'ADMIN' };

function world(opts: { failMail?: boolean; mail?: 'capture' | 'none' } = {}) {
  const db = new P7Fake();
  db.tables.user!.push(
    { id: 'cust-alice', name: 'سارة', email: 'sara@example.com', role: 'CLIENT', active: true, emailVerifiedAt: new Date() },
    { id: 'cust-bob', name: 'منى', email: 'mona@example.com', role: 'CLIENT', active: true, emailVerifiedAt: null },
    { id: 'adm', name: 'Admin', email: 'admin@relax.sa', role: 'ADMIN', active: true },
  );
  db.tables.service!.push({ id: 'srv', nameAr: 'مساج', active: true, durationMinutes: 60, price: D(300), addons: [] });
  db.tables.branch!.push({ id: 'br', active: true, city: { id: 'riyadh', active: true, deliveryFee: D(25) } });
  db.tables.staff!.push({ id: 'st-a', branchId: 'br', active: true }, { id: 'st-b', branchId: 'br', active: true });
  const mail = new CapturingMail(db, opts.failMail);
  const provider: MailProvider = opts.mail === 'none' ? { configured: false, send: async () => {} } : mail;
  const notifications = new NotificationsService(db as never);
  const notifier = new CustomerNotifier(db as never, notifications, provider);
  const audit = new AuditService(db as never);
  const availability = { staffAvailableAt: async () => ['st-a', 'st-b'] } as unknown as AvailabilityService;
  const bookings = new BookingsService(db as never, availability, audit, notifier);
  const payments = new PaymentsService(db as never, audit, notifier);
  return { db, mail, notifications, bookings, payments };
}
type W = ReturnType<typeof world>;
const NOW = new Date('2026-11-22T06:00:00Z');
const req = (over: Partial<CreateBookingDto> = {}) =>
  Object.assign(new CreateBookingDto(), { serviceId: 'srv', branchId: 'br', date: '2026-12-01', startTime: '10:00', ...over });
const notes = (w: W, userId?: string) => w.db.tables.notification!.filter((n) => !userId || n.userId === userId);
const types = (w: W, userId?: string) => notes(w, userId).map((n) => n.type);

// ───────────── Booking events ─────────────

await check('booking created: one in-app notification for the booking customer; email to the verified customer after commit', async () => {
  const w = world();
  const b = await w.bookings.create(alice, req(), NOW);
  assert.deepEqual(types(w), ['CUSTOMER_BOOKING_CREATED']);
  const n = notes(w)[0]!;
  assert.equal(n.userId, 'cust-alice');
  assert.deepEqual(n.data, { bookingId: b.id });
  assert.ok(n.bodyAr.includes('مساج') && n.bodyAr.includes('2026-12-01') && n.bodyAr.includes('10:00'));
  assert.equal(w.mail.sent.length, 1);
  assert.equal(w.mail.sent[0]!.to, 'sara@example.com');
  assert.equal(w.mail.sent[0]!.duringTransaction, false, 'email only after the transaction committed');
  assert.match(w.mail.sent[0]!.subject, /تم استلام حجزك/);
});

await check('automatic cancellation: the customer reads the reason stored on the booking, in her language', () => {
  const e = { kind: 'BOOKING_EXPIRED' as const, customerId: 'c', bookingId: 'b', serviceNameAr: 'مساج', date: '2026-12-20', startTime: '18:00', reason: EXPIRED_TTL_REASON };
  assert.ok(customerMessage(e).bodyAr.includes(`السبب: ${EXPIRED_TTL_REASON}.`));
  const en = customerMessageEn(e, 'Massage').body;
  assert.ok(en.includes('Reason: the booking was not confirmed in time.') && !/[\u0600-\u06FF]/.test(en));
  assert.ok(!/\{[a-z_]+\}/.test(customerMessage(e).bodyAr + en), 'no placeholder left');
});

await check('unverified customer: in-app notification only, no email', async () => {
  const w = world();
  await w.bookings.create(bob, req(), NOW);
  assert.deepEqual(types(w, 'cust-bob'), ['CUSTOMER_BOOKING_CREATED']);
  assert.equal(w.mail.sent.length, 0);
});

await check('failed booking (slot taken inside the transaction): no notification and no email', async () => {
  const w = world();
  await w.bookings.create(alice, req(), NOW);
  await w.bookings.create(bob, req(), NOW); // second staff member (one customer cannot hold overlapping bookings)
  w.mail.sent = [];
  const before = notes(w).length;
  await rejects(w.bookings.create({ id: 'cust-carol', role: 'CLIENT' }, req({ startTime: '10:30' }), NOW), 'BOOKING_SLOT_UNAVAILABLE');
  assert.equal(notes(w).length, before);
  assert.equal(w.mail.sent.length, 0);
});

await check('admin status changes: confirmed, completed and cancelled notify; NO_SHOW and invalid transitions do not', async () => {
  const w = world();
  const a = await w.bookings.create(alice, req(), NOW);
  await w.bookings.updateStatus(admin, a.id, 'CONFIRMED', undefined, NOW);
  await w.bookings.updateStatus(admin, a.id, 'COMPLETED', undefined, new Date('2026-12-01T08:00:00Z'));
  await rejects(w.bookings.updateStatus(admin, a.id, 'CANCELLED', undefined, NOW), 'BOOKING_INVALID_TRANSITION');
  const b = await w.bookings.create(alice, req({ startTime: '12:00' }), NOW);
  await w.bookings.updateStatus(admin, b.id, 'CANCELLED', 'إغلاق', NOW);
  const c = await w.bookings.create(alice, req({ startTime: '13:00' }), NOW);
  await w.bookings.updateStatus(admin, c.id, 'CONFIRMED', undefined, NOW);
  await w.bookings.updateStatus(admin, c.id, 'NO_SHOW', undefined, new Date('2026-12-01T11:00:00Z'));
  assert.deepEqual(types(w, 'cust-alice'), [
    'CUSTOMER_BOOKING_CREATED', 'CUSTOMER_BOOKING_CONFIRMED', 'CUSTOMER_BOOKING_COMPLETED',
    'CUSTOMER_BOOKING_CREATED', 'CUSTOMER_BOOKING_CANCELLED',
    'CUSTOMER_BOOKING_CREATED', 'CUSTOMER_BOOKING_CONFIRMED',
  ]);
  assert.equal(w.mail.sent.length, 7, 'one email per notified event');
  assert.ok(w.mail.sent.every((m) => !m.duringTransaction));
});

await check('customer cancellation: notification mentions the policy fee; a second cancel adds nothing', async () => {
  const w = world();
  const a = await w.bookings.create(alice, req(), NOW);
  await w.bookings.cancelOwn(alice, a.id, undefined, new Date('2026-12-01T03:00:00Z')); // 4 h before -> 50 %
  await rejects(w.bookings.cancelOwn(alice, a.id, undefined, NOW), 'BOOKING_CANNOT_CANCEL');
  const cancelled = notes(w, 'cust-alice').filter((n) => n.type === 'CUSTOMER_BOOKING_CANCELLED');
  assert.equal(cancelled.length, 1);
  assert.ok(cancelled[0]!.bodyAr.includes('50%'));
});

// ───────────── Payment events ─────────────

async function payableBooking(w: W) {
  const b = await w.bookings.create(alice, req(), NOW);
  w.mail.sent = [];
  return b;
}
const cash = (amount: number) => Object.assign(new SubmitPaymentDto(), { method: 'CASH', amount });

await check('payment confirmed / rejected: one notification each with amount (and reason); emails after commit', async () => {
  const w = world();
  const b = await payableBooking(w);
  const p1 = await w.payments.submit(alice, b.id, cash(100));
  await w.payments.reject(admin, p1.id, 'لم يصل المبلغ');
  const p2 = await w.payments.submit(alice, b.id, cash(325));
  await w.payments.confirm(admin, p2.id);
  const pay = notes(w, 'cust-alice').filter((n) => n.type.startsWith('CUSTOMER_PAYMENT'));
  assert.deepEqual(pay.map((n) => n.type), ['CUSTOMER_PAYMENT_REJECTED', 'CUSTOMER_PAYMENT_CONFIRMED']);
  assert.ok(pay[0]!.bodyAr.includes('100 ر.س') && pay[0]!.bodyAr.includes('لم يصل المبلغ'));
  assert.ok(pay[1]!.bodyAr.includes('325 ر.س'));
  assert.deepEqual(pay[1]!.data, { bookingId: b.id, paymentId: p2.id });
  assert.deepEqual(w.mail.sent.map((m) => m.kind), ['PAYMENT_REJECTED', 'PAYMENT_CONFIRMED']);
  assert.ok(w.mail.sent.every((m) => !m.duringTransaction));
  assert.equal(notes(w).filter((n) => n.type === 'CUSTOMER_PAYMENT_SUBMITTED').length, 0, 'submission itself is not notified');
});

await check('duplicate prevention: double / concurrent confirmation creates exactly one notification and one email', async () => {
  const w = world();
  const b = await payableBooking(w);
  const p = await w.payments.submit(alice, b.id, cash(100));
  const results = await Promise.allSettled([w.payments.confirm(admin, p.id), w.payments.confirm(admin, p.id)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  await rejects(w.payments.confirm(admin, p.id), 'PAYMENT_INVALID_TRANSITION');
  assert.equal(notes(w).filter((n) => n.type === 'CUSTOMER_PAYMENT_CONFIRMED').length, 1);
  assert.equal(w.mail.sent.filter((m) => m.kind === 'PAYMENT_CONFIRMED').length, 1);
});

// ───────────── Email fallback and failures ─────────────

await check('delivery failure: booking and payment still succeed; failure logged without address, name or content', async () => {
  const w = world({ failMail: true });
  const logged: string[] = [];
  const original = Logger.prototype.error;
  Logger.prototype.error = function (m: unknown) { logged.push(String(m)); };
  try {
    const b = await w.bookings.create(alice, req(), NOW);
    const p = await w.payments.submit(alice, b.id, cash(100));
    const confirmed = await w.payments.confirm(admin, p.id);
    assert.equal(confirmed.status, 'CONFIRMED');
    assert.equal(w.db.tables.booking!.length, 1);
  } finally {
    Logger.prototype.error = original;
  }
  assert.equal(w.mail.sent.length, 2, 'attempted');
  assert.equal(logged.length, 2);
  assert.ok(logged.every((l) => !/sara@example\.com|سارة|مساج|provider down/.test(l)));
  assert.equal(notes(w, 'cust-alice').length, 2, 'in-app notifications are kept');
});

await check('fallback: unconfigured provider sends nothing; a provider without notification support is skipped', async () => {
  const w = world({ mail: 'none' });
  await w.bookings.create(alice, req(), NOW);
  assert.equal(notes(w).length, 1);
  const provider = new UnconfiguredMailProvider();
  const lines: string[] = [];
  const original = Logger.prototype.warn;
  Logger.prototype.warn = function (m: unknown) { lines.push(String(m)); };
  try {
    await provider.sendNotification({ kind: 'BOOKING_CONFIRMED', to: 'sara@example.com', recipientName: 'سارة', subject: 's', lines: ['x'] });
  } finally {
    Logger.prototype.warn = original;
  }
  assert.equal(lines.length, 1);
  assert.ok(!lines[0]!.includes('sara@example.com'));
});

// ───────────── Ownership and read state ─────────────

await check('ownership: each customer lists only their own; marking another customer\'s notification -> 404', async () => {
  const w = world();
  await w.bookings.create(alice, req(), NOW);
  await w.bookings.create(bob, req({ startTime: '12:00' }), NOW);
  const controller = new CustomerNotificationsController(w.notifications);
  const aliceList = await controller.list(alice, {});
  const bobList = await controller.list(bob, {});
  assert.equal(aliceList.length, 1);
  assert.equal(bobList.length, 1);
  assert.notEqual(aliceList[0]!.id, bobList[0]!.id);
  await rejects(controller.markRead(bob, aliceList[0]!.id), 'NOTIFICATION_NOT_FOUND');
  assert.equal(notes(w, 'cust-alice')[0]!.readAt ?? null, null, 'untouched');
});

await check('read state: unread count, mark one, mark all', async () => {
  const w = world();
  const a = await w.bookings.create(alice, req(), NOW);
  await w.bookings.updateStatus(admin, a.id, 'CONFIRMED', undefined, NOW);
  const controller = new CustomerNotificationsController(w.notifications);
  assert.deepEqual(await controller.unreadCount(alice), { unread: 2 });
  const [latest] = await controller.list(alice, {});
  assert.equal((await controller.markRead(alice, latest!.id)).read, true);
  assert.deepEqual(await controller.unreadCount(alice), { unread: 1 });
  assert.deepEqual(await controller.markAllRead(alice), { updated: 1 });
  assert.deepEqual(await controller.unreadCount(alice), { unread: 0 });
  assert.equal((await controller.list(alice, { unreadOnly: true })).length, 0);
});

await check('routes: customer notifications are CLIENT-only; /me/notifications is STAFF and ADMIN (own alerts) only', () => {
  const r = new Reflector();
  assert.deepEqual(r.get(ROLES_KEY, CustomerNotificationsController), ['CLIENT']);
  assert.deepEqual(r.get(ROLES_KEY, NotificationsController), ['STAFF', 'ADMIN']);
});

console.log(`\n${passed} checks passed`);

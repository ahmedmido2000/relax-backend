/**
 * F5: loyalty earning (1 point per SAR of services + add-ons after discount, excluding VAT and delivery fee, rounded
 * down), credited once a booking is BOTH COMPLETED and PAID by whichever write comes second (admin completion, staff
 * completion, payment confirmation); once per booking; atomic with that write. Plus GET /me/loyalty, the admin
 * customer read and GET/PATCH /loyalty/settings.
 *
 * Concurrency here is SIMULATED: transactions run one at a time (like PostgreSQL transactions queued on the same
 * booking row lock) and the unique (booking_id, type) key is imitated by the fake's createMany. Real PostgreSQL
 * locking and ON CONFLICT behaviour are NOT exercised.   npm run test:loyalty  (or npx tsx scripts/loyalty.test.ts)
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Reflector } from '@nestjs/core';
import { AuditService } from '../src/audit/audit.service.js';
import { IS_PUBLIC_KEY, ROLES_KEY, type AuthUser } from '../src/auth/auth.decorators.js';
import { BookingsService } from '../src/bookings/bookings.service.js';
import { appValidationPipe } from '../src/common/validation.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { creditLoyaltyIfEarned, eligibleNetAmount, pointsFor } from '../src/loyalty/loyalty-earning.js';
import {
  CustomerLoyaltyController,
  LoyaltySettingsController,
  MyLoyaltyController,
  UpdateLoyaltySettingsDto,
} from '../src/loyalty/loyalty.controller.js';
import { LoyaltyService } from '../src/loyalty/loyalty.service.js';
import { PaymentsService } from '../src/payments/payments.service.js';
import { FakePrisma } from './support/fake-prisma.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

type Model = FakePrisma['user'];
/** FakePrisma + bookings/payments with the booking row lock; transactions serialized and rolled back on error. */
class LoyaltyFake extends FakePrisma {
  override booking: Model;
  bookingAddon: Model;
  payment: Model;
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
const admin: AuthUser = { id: 'adm', role: 'ADMIN' };
const staffUser: AuthUser = { id: 'usr-staff', role: 'STAFF' };
const AFTER_START = new Date('2026-12-01T09:00:00Z');

/** One CONFIRMED booking (already started) of 375.50 services + 25 delivery; VAT 15 % inside; total 400.50. */
function world(over: Record<string, unknown> = {}) {
  const db = new LoyaltyFake();
  db.tables.user!.push({ id: 'cust-alice', role: 'CLIENT', name: 'نورة' }, { id: 'adm', role: 'ADMIN', name: 'مديرة' });
  db.tables.staff!.push({ id: 'st-a', userId: 'usr-staff', active: true });
  db.tables.loyaltySettings!.push({ id: 'default', pointsPerSar: D(1), updatedByUserId: null, updatedAt: new Date('2026-11-24T00:00:00Z') });
  db.tables.booking!.push({
    id: 'bk-1', customerId: 'cust-alice', branchId: 'br', serviceId: 'srv', staffId: 'st-a', date: new Date('2026-12-01T00:00:00Z'),
    startTime: '10:00', endTime: '11:00', startsAt: new Date('2026-12-01T07:00:00Z'), endsAt: new Date('2026-12-01T08:00:00Z'),
    durationMinutes: 60, status: 'CONFIRMED', serviceNameAr: 'مساج', servicePrice: D(375.5), discountableAmount: D(375.5),
    discountAmount: D(0), discountSource: null, discountReference: null, deliveryFee: D(25), vatRate: D(0.15), vatAmount: D(52.24),
    totalPayable: D(400.5), pricingBreakdown: {}, customerNotes: null, cancelledAt: null, cancelledByUserId: null,
    cancellationReason: null, cancellationFeePercent: null, paidAmount: D(0), paymentStatus: 'UNPAID',
    createdAt: new Date(), updatedAt: new Date(), ...over,
  });
  const pay = (id: string, amount: number) =>
    db.tables.payment!.push({ id, bookingId: 'bk-1', customerId: 'cust-alice', method: 'CASH', amount: D(amount), reference: null, status: 'PENDING', createdAt: new Date(), updatedAt: new Date() });
  const audit = new AuditService(db as never);
  const bookings = new BookingsService(db as never, {} as never, audit);
  const payments = new PaymentsService(db as never, audit);
  const loyalty = new LoyaltyService(db as never, audit);
  const ledger = () => db.tables.loyaltyTransaction!;
  const earnedAudit = () => db.tables.auditLog!.filter((a) => a.action === 'LOYALTY_POINTS_EARNED');
  return { db, pay, bookings, payments, loyalty, ledger, earnedAudit };
}

await check('calculation: services + add-ons after discount, excluding VAT and delivery fee, rounded down', () => {
  // 375.50 / 1.15 = 326.52 -> 326 points (the 25 SAR delivery fee and the VAT never count)
  const e1 = eligibleNetAmount({ discountableAmount: D(375.5), discountAmount: D(0), vatRate: D(0.15) });
  assert.equal(e1.toString(), '326.52');
  assert.equal(pointsFor(e1, D(1)), 326);
  // 300 - 30 discount = 270 / 1.15 = 234.78 -> 234
  const e2 = eligibleNetAmount({ discountableAmount: D(300), discountAmount: D(30), vatRate: D(0.15) });
  assert.equal(e2.toString(), '234.78');
  assert.equal(pointsFor(e2, D(1)), 234);
  assert.equal(pointsFor(e2, D(0.5)), 117, 'rate applies, then rounds down');
  assert.equal(pointsFor(D(0.99), D(1)), 0);
  assert.equal(eligibleNetAmount({ discountableAmount: D(300), discountAmount: D(300), vatRate: D(0.15) }).toString(), '0', 'fully discounted');
});

await check('order 1: payment confirmed first (no points), then admin completion credits once, audited', async () => {
  const w = world();
  w.pay('pay-1', 400.5);
  await w.payments.confirm(admin, 'pay-1', AFTER_START);
  assert.equal(w.db.tables.booking![0]!.paymentStatus, 'PAID');
  assert.equal(w.ledger().length, 0, 'PAID but not COMPLETED: nothing yet');
  await w.bookings.updateStatus(admin, 'bk-1', 'COMPLETED', undefined, AFTER_START);
  assert.equal(w.ledger().length, 1);
  const row = w.ledger()[0]!;
  assert.deepEqual([row.customerId, row.type, row.points, row.bookingId], ['cust-alice', 'EARNED', 326, 'bk-1']);
  assert.ok(row.eligibleAmount.equals(D(326.52)) && row.pointsPerSar.equals(D(1)), 'basis and rate snapshot');
  assert.deepEqual(w.earnedAudit().map((a) => [a.entityType, a.entityId, a.actorUserId, a.after]), [
    ['BOOKING', 'bk-1', 'adm', { customerId: 'cust-alice', points: 326, eligibleAmount: 326.52, pointsPerSar: 1, pointsPaidAmount: 0 }],
  ]);
});

await check('order 2: staff completion first (no points), then the payment that makes it PAID credits; partial pays do not', async () => {
  const w = world();
  w.pay('pay-1', 200);
  w.pay('pay-2', 200.5);
  await w.bookings.updateStatusAsStaff(staffUser, 'bk-1', 'COMPLETED', AFTER_START);
  assert.equal(w.ledger().length, 0, 'COMPLETED but UNPAID: nothing yet');
  await w.payments.confirm(admin, 'pay-1', AFTER_START);
  assert.equal(w.db.tables.booking![0]!.paymentStatus, 'PARTIALLY_PAID');
  assert.equal(w.ledger().length, 0, 'partially paid: nothing yet');
  await w.payments.confirm(admin, 'pay-2', AFTER_START);
  assert.equal(w.ledger().length, 1);
  assert.equal(w.ledger()[0]!.points, 326);
  assert.equal(w.earnedAudit()[0]!.actorUserId, 'adm', 'credited by the confirming admin');
});

await check('staff completion of an already PAID booking credits immediately', async () => {
  const w = world({ paymentStatus: 'PAID', paidAmount: D(400.5) });
  await w.bookings.updateStatusAsStaff(staffUser, 'bk-1', 'COMPLETED', AFTER_START);
  assert.deepEqual(w.ledger().map((r) => r.points), [326]);
  assert.equal(w.earnedAudit()[0]!.actorUserId, 'usr-staff');
});

await check('exactly once: repeated crediting and an already-committed earning insert nothing and audit nothing', async () => {
  const w = world({ status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: D(400.5) });
  const first = await w.db.$transaction((tx) => creditLoyaltyIfEarned(tx as never, new AuditService(w.db as never), 'bk-1', 'adm'));
  assert.equal(first?.points, 326);
  const again = await w.db.$transaction((tx) => creditLoyaltyIfEarned(tx as never, new AuditService(w.db as never), 'bk-1', 'adm'));
  assert.equal(again, null);
  assert.equal(w.ledger().length, 1);
  assert.equal(w.earnedAudit().length, 1);
  // A row committed by another transaction (unique (booking_id, type)): skipDuplicates inserts nothing.
  const w2 = world({ status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: D(400.5) });
  w2.ledger().push({ id: 'loy-other', customerId: 'cust-alice', type: 'EARNED', points: 326, bookingId: 'bk-1', eligibleAmount: D(326.52), pointsPerSar: D(1), createdAt: new Date() });
  assert.equal(await w2.db.$transaction((tx) => creditLoyaltyIfEarned(tx as never, new AuditService(w2.db as never), 'bk-1', 'adm')), null);
  assert.equal(w2.ledger().length, 1);
  assert.equal(w2.earnedAudit().length, 0);
});

await check('concurrency (simulated serialization): completion and final payment at the same time -> exactly one earning', async () => {
  for (const order of ['payment-first', 'completion-first']) {
    const w = world();
    w.pay('pay-1', 400.5);
    const ops = [() => w.payments.confirm(admin, 'pay-1', AFTER_START), () => w.bookings.updateStatus(admin, 'bk-1', 'COMPLETED', undefined, AFTER_START)];
    if (order === 'completion-first') ops.reverse();
    const results = await Promise.allSettled(ops.map((op) => op()));
    assert.ok(results.every((r) => r.status === 'fulfilled'), order);
    assert.equal(w.ledger().length, 1, order);
    assert.equal(w.earnedAudit().length, 1, order);
  }
});

await check('atomicity: if the earning cannot be recorded, the completion (or payment confirmation) is rolled back too', async () => {
  const w = world({ paymentStatus: 'PAID', paidAmount: D(400.5) });
  const realCreate = w.db.auditLog.create;
  w.db.auditLog.create = async (a: { data: { action: string } }) => {
    if (a.data.action === 'LOYALTY_POINTS_EARNED') throw new Error('audit write failed');
    return realCreate(a as never);
  };
  await assert.rejects(w.bookings.updateStatus(admin, 'bk-1', 'COMPLETED', undefined, AFTER_START), /audit write failed/);
  assert.equal(w.db.tables.booking![0]!.status, 'CONFIRMED', 'status change rolled back');
  assert.equal(w.ledger().length, 0, 'no points');
  const p = world({ status: 'COMPLETED' });
  p.pay('pay-1', 400.5);
  p.db.auditLog.create = w.db.auditLog.create;
  await assert.rejects(p.payments.confirm(admin, 'pay-1', AFTER_START), /audit write failed/);
  assert.equal(p.db.tables.payment![0]!.status, 'PENDING', 'payment confirmation rolled back');
  assert.equal(p.db.tables.booking![0]!.paymentStatus, 'UNPAID');
  assert.equal(p.ledger().length, 0);
});

await check('no points: NO_SHOW, CANCELLED, COMPLETED but unpaid, rate 0; the discounted booking earns on its net', async () => {
  const noShow = world({ paymentStatus: 'PAID', paidAmount: D(400.5) });
  await noShow.bookings.updateStatus(admin, 'bk-1', 'NO_SHOW', undefined, AFTER_START);
  const cancelled = world({ paymentStatus: 'PAID', paidAmount: D(400.5) });
  await cancelled.bookings.updateStatus(admin, 'bk-1', 'CANCELLED', undefined, AFTER_START);
  const unpaid = world();
  await unpaid.bookings.updateStatus(admin, 'bk-1', 'COMPLETED', undefined, AFTER_START);
  const zero = world({ paymentStatus: 'PAID', paidAmount: D(400.5) });
  zero.db.tables.loyaltySettings![0]!.pointsPerSar = D(0);
  await zero.bookings.updateStatus(admin, 'bk-1', 'COMPLETED', undefined, AFTER_START);
  for (const w of [noShow, cancelled, unpaid, zero]) assert.equal(w.ledger().length, 0);
  const discounted = world({ discountableAmount: D(300), discountAmount: D(30), totalPayable: D(295), vatAmount: D(38.48), paymentStatus: 'PAID', paidAmount: D(295) });
  await discounted.bookings.updateStatus(admin, 'bk-1', 'COMPLETED', undefined, AFTER_START);
  assert.equal(discounted.ledger()[0]!.points, 234);
});

await check('settings: rate read/updated (audited) and applied to later earnings with its snapshot; validation', async () => {
  const w = world({ paymentStatus: 'PAID', paidAmount: D(400.5) });
  assert.equal((await w.loyalty.getSettings()).pointsPerSar, 1);
  const updated = await w.loyalty.updateSettings(admin, { pointsPerSar: 2 });
  assert.equal(updated.pointsPerSar, 2);
  const a = w.db.tables.auditLog!.find((x) => x.action === 'LOYALTY_SETTINGS_UPDATED')!;
  assert.deepEqual([a.entityType, a.before, a.after], ['LOYALTY_SETTINGS', { pointsPerSar: 1, maxRedeemPercent: null, expiryMonths: null }, { pointsPerSar: 2, maxRedeemPercent: null, expiryMonths: null }]);
  await w.bookings.updateStatus(admin, 'bk-1', 'COMPLETED', undefined, AFTER_START);
  assert.equal(w.ledger()[0]!.points, 653, '2 x 326.52 = 653.04 -> 653');
  assert.ok(w.ledger()[0]!.pointsPerSar.equals(D(2)));
  const missing = world();
  missing.db.tables.loyaltySettings!.length = 0;
  assert.deepEqual(await missing.loyalty.getSettings(), { pointsPerSar: 1, maxRedeemPercent: null, expiryMonths: null, updatedAt: null }, 'approved default if the row is missing');
  const v = (body: Record<string, unknown>) => appValidationPipe.transform(body, { type: 'body', metatype: UpdateLoyaltySettingsDto });
  for (const bad of [{ pointsPerSar: -1 }, { pointsPerSar: 101 }, { pointsPerSar: 1.234 }, { pointsPerSar: '1' }, { pointsPerSar: 1, extra: true }, { maxRedeemPercent: 0 }, { maxRedeemPercent: 101 }, { expiryMonths: 0 }, { expiryMonths: 1.5 }]) {
    await assert.rejects(Promise.resolve().then(() => v(bad)), JSON.stringify(bad));
  }
  assert.equal(((await v({ pointsPerSar: 0.5 })) as UpdateLoyaltySettingsDto).pointsPerSar, 0.5);
});

await check('reads: balance = ledger sum, newest 20 entries; admin read 404 for unknown or non-customer accounts', async () => {
  const w = world();
  for (let i = 0; i < 22; i++) {
    w.ledger().push({ id: `loy-${i}`, customerId: 'cust-alice', type: 'EARNED', points: 10, bookingId: `bk-x${i}`, eligibleAmount: D(10), pointsPerSar: D(1), createdAt: new Date(Date.UTC(2026, 10, 1, 0, i)) });
  }
  const s = await w.loyalty.summary('cust-alice');
  assert.equal(s.balance, 220);
  assert.equal(s.entries.length, 20);
  assert.equal(s.entries[0]!.id, 'loy-21', 'newest first');
  assert.deepEqual(Object.keys(s.entries[0]!).sort(), ['amountSar', 'bookingId', 'createdAt', 'eligibleAmount', 'id', 'orderNumber', 'paymentId', 'points', 'type']);
  assert.deepEqual(await w.loyalty.summary('nobody'), { balance: 0, entries: [] });
  assert.equal((await w.loyalty.customerSummary('cust-alice')).balance, 220);
  for (const id of ['adm', 'missing']) {
    await assert.rejects(w.loyalty.customerSummary(id), (e: { getResponse(): { error: { code: string } }; getStatus(): number }) =>
      e.getResponse().error.code === 'CUSTOMER_NOT_FOUND' && e.getStatus() === 404);
  }
});

await check('routes: /me/loyalty CLIENT-only; customer read and settings ADMIN-only; none public; no write route except settings PATCH', () => {
  const r = new Reflector();
  const roles = (cls: { prototype: object }, h: string) =>
    r.getAllAndOverride(ROLES_KEY, [(cls.prototype as Record<string, () => void>)[h]!, cls as never]);
  const isPublic = (cls: { prototype: object }, h: string) =>
    r.getAllAndOverride(IS_PUBLIC_KEY, [(cls.prototype as Record<string, () => void>)[h]!, cls as never]);
  assert.equal(Reflect.getMetadata('path', MyLoyaltyController), 'me/loyalty');
  assert.deepEqual(roles(MyLoyaltyController, 'get'), ['CLIENT']);
  assert.equal(Reflect.getMetadata('path', CustomerLoyaltyController), 'customers/:customerId/loyalty');
  assert.deepEqual(roles(CustomerLoyaltyController, 'get'), ['ADMIN']);
  assert.equal(Reflect.getMetadata('path', LoyaltySettingsController), 'loyalty/settings');
  assert.deepEqual(roles(LoyaltySettingsController, 'get'), ['ADMIN']);
  assert.deepEqual(roles(LoyaltySettingsController, 'update'), ['ADMIN']);
  for (const [cls, h] of [[MyLoyaltyController, 'get'], [CustomerLoyaltyController, 'get'], [LoyaltySettingsController, 'get'], [LoyaltySettingsController, 'update']] as const) {
    assert.ok(!isPublic(cls, h), `${cls.name}.${h}`);
  }
  assert.deepEqual(Object.getOwnPropertyNames(MyLoyaltyController.prototype).filter((n) => n !== 'constructor'), ['get']);
  assert.deepEqual(Object.getOwnPropertyNames(CustomerLoyaltyController.prototype).filter((n) => n !== 'constructor'), ['get']);
});

console.log(`\n${passed} checks passed`);

/**
 * W2-F3 staff commissions on the in-memory FakePrisma: earned once a booking is BOTH COMPLETED and PAID (by whichever
 * write comes second: admin/staff completion or payment confirmation), basis = totalPayable - vatAmount from the
 * booking snapshot, amount = round(basis x rate / 100, 2), once per booking; admin list/summary/pay; staff own list.
 *   npx tsx scripts/commissions.test.ts
 *
 * Concurrency here is SIMULATED: transactions run one at a time (like PostgreSQL transactions queued on the booking
 * row lock) and the unique booking_id is imitated by the fake's createMany. Only real PostgreSQL verifies the row
 * locks, ON CONFLICT DO NOTHING and the CHECK constraints (amount >= 0, rate 0..100, paid fields).
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Reflector } from '@nestjs/core';
import { AuditService } from '../src/audit/audit.service.js';
import { IS_PUBLIC_KEY, ROLES_KEY, type AuthUser } from '../src/auth/auth.decorators.js';
import { BookingsService } from '../src/bookings/bookings.service.js';
import { appValidationPipe } from '../src/common/validation.js';
import { commissionAmount, commissionBasis, earnCommissionIfEligible } from '../src/commissions/commission-earning.js';
import { CommissionsController, MyCommissionsController } from '../src/commissions/commissions.controller.js';
import { CommissionsService } from '../src/commissions/commissions.service.js';
import { AdminCommissionQueryDto, CommissionRangeQueryDto } from '../src/commissions/dto/commission.dto.js';
import { Prisma } from '../src/generated/prisma/client.js';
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
/** FakePrisma + bookings/payments with the booking row lock; transactions serialized and rolled back on error. */
class CommissionFake extends FakePrisma {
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
const admin2: AuthUser = { id: 'adm-2', role: 'ADMIN' };
const staffUser: AuthUser = { id: 'usr-staff', role: 'STAFF' };
const otherStaffUser: AuthUser = { id: 'usr-staff-b', role: 'STAFF' };
const AFTER_START = new Date('2026-12-01T09:00:00Z');

/** One CONFIRMED booking (started) of 375.50 services + 25 delivery; VAT 52.24 inside; total 400.50; staff rate 30 %. */
function world(over: Record<string, unknown> = {}, staffOver: Record<string, unknown> = {}) {
  const db = new CommissionFake();
  db.tables.user!.push({ id: 'cust-alice', role: 'CLIENT', name: 'نورة' }, { id: 'adm', role: 'ADMIN', name: 'مديرة' });
  db.tables.staff!.push(
    { id: 'st-a', userId: 'usr-staff', nameAr: 'مريم', active: true, commissionRate: D(30), ...staffOver },
    { id: 'st-b', userId: 'usr-staff-b', nameAr: 'هند', active: true, commissionRate: D(25) },
  );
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
  const commissions = new CommissionsService(db as never, audit);
  const rows = () => db.tables.commission!;
  const audits = (action: string) => db.tables.auditLog!.filter((a) => a.action === action);
  return { db, pay, bookings, payments, commissions, rows, audits };
}

// ───────────── Earning (a–f, k) ─────────────

await check('calculation: basis = (total - delivery) / (1 + VAT rate), i.e. excluding VAT and delivery; amount half-up', () => {
  // 400.50 total incl. 25 delivery and 15 % VAT: (400.50 - 25) / 1.15 = 326.52 (the delivery fee leaves with its own VAT;
  // 400.50 - 52.24 - 25 = 323.26 would remove the delivery VAT twice).
  assert.equal(commissionBasis({ totalPayable: D(400.5), deliveryFee: D(25), vatRate: D(0.15) }).toString(), '326.52');
  assert.equal(commissionAmount(D(326.52), D(30)).toString(), '97.96', '97.956 -> 97.96');
  assert.equal(commissionAmount(D(100), D(12.5)).toString(), '12.5');
  assert.equal(commissionAmount(D(0.01), D(30)).toString(), '0', '0.003 -> 0');
  assert.equal(commissionBasis({ totalPayable: D(0), deliveryFee: D(0), vatRate: D(0.15) }).toString(), '0', 'fully discounted');
  assert.equal(commissionBasis({ totalPayable: D(25), deliveryFee: D(25), vatRate: D(0.15) }).toString(), '0', 'only delivery left');
});

await check('a. COMPLETED + PAID (payment first, then admin completion): one EARNED row from the snapshot, audited', async () => {
  const w = world();
  w.pay('pay-1', 400.5);
  await w.payments.confirm(admin, 'pay-1', AFTER_START);
  assert.equal(w.rows().length, 0, 'PAID but not COMPLETED');
  await w.bookings.updateStatus(admin, 'bk-1', 'COMPLETED', undefined, AFTER_START);
  assert.equal(w.rows().length, 1);
  const c = w.rows()[0]!;
  assert.deepEqual([c.staffId, c.bookingId, c.status, c.paidAt, c.paidByUserId], ['st-a', 'bk-1', 'EARNED', null, null]);
  assert.ok(c.basis.equals(D(326.52)) && c.rate.equals(D(30)) && c.amount.equals(D(97.96)));
  const a = w.audits('COMMISSION_EARNED');
  assert.equal(a.length, 1);
  assert.deepEqual([a[0]!.entityType, a[0]!.entityId, a[0]!.actorUserId], ['COMMISSION', c.id, 'adm']);
  assert.deepEqual(a[0]!.after, { bookingId: 'bk-1', staffId: 'st-a', basis: 326.52, rate: 30, rateSource: 'STAFF', amount: 97.96 });
  assert.equal(w.audits('LOYALTY_POINTS_EARNED').length, 1, 'loyalty unchanged and still earned');
});

await check('service rate wins over the specialist rate; the row says where the rate came from', async () => {
  const w = world();
  w.db.tables.service!.push({ id: 'srv', nameAr: 'مساج', commissionRate: D(40) });
  w.pay('pay-1', 400.5);
  await w.payments.confirm(admin, 'pay-1', AFTER_START);
  await w.bookings.updateStatus(admin, 'bk-1', 'COMPLETED', undefined, AFTER_START);
  const c = w.rows()[0]!;
  assert.ok(c.rate.equals(D(40)) && c.amount.equals(D(130.61)));
  assert.equal(c.rateSource, 'SERVICE');
});

await check('a2. other order: staff completion first, then the payment that makes it PAID earns; partial payment does not', async () => {
  const w = world();
  w.pay('pay-1', 200);
  w.pay('pay-2', 200.5);
  await w.bookings.updateStatusAsStaff(staffUser, 'bk-1', 'COMPLETED', AFTER_START);
  assert.equal(w.rows().length, 0, 'COMPLETED but UNPAID');
  await w.payments.confirm(admin, 'pay-1', AFTER_START);
  assert.equal(w.rows().length, 0, 'PARTIALLY_PAID');
  await w.payments.confirm(admin, 'pay-2', AFTER_START);
  assert.equal(w.rows().length, 1);
  assert.equal(w.audits('COMMISSION_EARNED')[0]!.actorUserId, 'adm');
  const w2 = world({ paymentStatus: 'PAID', paidAmount: D(400.5) });
  await w2.bookings.updateStatusAsStaff(staffUser, 'bk-1', 'COMPLETED', AFTER_START);
  assert.equal(w2.rows().length, 1, 'staff completion of an already PAID booking earns');
});

await check('a3. the rate is snapshotted: a later rate change does not alter an earned commission', async () => {
  const w = world({ status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: D(400.5) });
  await w.db.$transaction((tx) => earnCommissionIfEligible(tx as never, new AuditService(w.db as never), 'bk-1', 'adm'));
  w.db.tables.staff![0]!.commissionRate = D(50);
  assert.ok(w.rows()[0]!.rate.equals(D(30)) && w.rows()[0]!.amount.equals(D(97.96)));
});

await check('basis excludes the delivery fee: earning on a booking with delivery stores (total - delivery) / 1.15', async () => {
  const w = world({ status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: D(400.5), deliveryFee: D(25), vatAmount: D(52.24) });
  const earned = await w.db.$transaction((tx) => earnCommissionIfEligible(tx as never, new AuditService(w.db as never), 'bk-1', 'adm'));
  assert.deepEqual([earned?.basis, earned?.amount], [326.52, 97.96]);
  assert.ok(w.rows()[0]!.basis.equals(D(326.52)), 'not 348.26 (delivery kept) and not 323.26 (delivery VAT removed twice)');
});

await check('delivery fee null / undefined / 0 is treated as 0', async () => {
  // 230 total with no delivery, VAT 15 % inside: 230 / 1.15 = 200 -> 30 % = 60.
  for (const deliveryFee of [null, undefined, D(0)]) {
    assert.equal(commissionBasis({ totalPayable: D(230), deliveryFee, vatRate: D(0.15) }).toString(), '200', String(deliveryFee));
    const w = world({ status: 'COMPLETED', paymentStatus: 'PAID', totalPayable: D(230), paidAmount: D(230), vatAmount: D(30), deliveryFee });
    const earned = await w.db.$transaction((tx) => earnCommissionIfEligible(tx as never, new AuditService(w.db as never), 'bk-1', 'adm'));
    assert.deepEqual([earned?.basis, earned?.amount], [200, 60], String(deliveryFee));
  }
});

await check('zero amounts: a fully discounted booking (basis 0) or an amount rounding to 0 creates no row', async () => {
  // Fully discounted: only the delivery fee is payable -> basis 0.
  const w = world({ status: 'COMPLETED', paymentStatus: 'PAID', discountAmount: D(375.5), totalPayable: D(25), vatAmount: D(3.26), paidAmount: D(25) });
  assert.equal(await w.db.$transaction((tx) => earnCommissionIfEligible(tx as never, new AuditService(w.db as never), 'bk-1', 'adm')), null);
  // Fully discounted including delivery: total 0.
  const w0 = world({ status: 'COMPLETED', paymentStatus: 'PAID', discountAmount: D(375.5), deliveryFee: D(0), totalPayable: D(0), vatAmount: D(0), paidAmount: D(0) });
  assert.equal(await w0.db.$transaction((tx) => earnCommissionIfEligible(tx as never, new AuditService(w0.db as never), 'bk-1', 'adm')), null);
  // Tiny basis: 25.02 total -> basis 0.02 x 10 % = 0.002 -> 0.00.
  const wt = world({ status: 'COMPLETED', paymentStatus: 'PAID', totalPayable: D(25.02), vatAmount: D(3.27), paidAmount: D(25.02) }, { commissionRate: D(10) });
  assert.equal(commissionBasis({ totalPayable: D(25.02), deliveryFee: D(25), vatRate: D(0.15) }).toString(), '0.02');
  assert.equal(await wt.db.$transaction((tx) => earnCommissionIfEligible(tx as never, new AuditService(wt.db as never), 'bk-1', 'adm')), null);
  for (const x of [w, w0, wt]) {
    assert.equal(x.rows().length, 0);
    assert.equal(x.audits('COMMISSION_EARNED').length, 0);
  }
});

await check('b. COMPLETED only (unpaid / partially paid): no commission', async () => {
  const w = world();
  await w.bookings.updateStatus(admin, 'bk-1', 'COMPLETED', undefined, AFTER_START);
  assert.equal(w.rows().length, 0);
  w.pay('pay-1', 100);
  await w.payments.confirm(admin, 'pay-1', AFTER_START);
  assert.equal(w.rows().length, 0);
  assert.equal(w.audits('COMMISSION_EARNED').length, 0);
});

await check('c. PAID only (not completed; also after NO_SHOW or CANCELLED): no commission', async () => {
  const w = world();
  w.pay('pay-1', 400.5);
  await w.payments.confirm(admin, 'pay-1', AFTER_START);
  assert.equal(w.rows().length, 0);
  for (const status of ['CONFIRMED', 'NO_SHOW', 'CANCELLED', 'PENDING']) {
    const x = world({ status, paymentStatus: 'PAID', paidAmount: D(400.5) });
    assert.equal(await x.db.$transaction((tx) => earnCommissionIfEligible(tx as never, new AuditService(x.db as never), 'bk-1', 'adm')), null, status);
    assert.equal(x.rows().length, 0);
  }
});

await check('d. no staff on the booking (missing staff row): no commission', async () => {
  const w = world({ staffId: 'st-missing', status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: D(400.5) });
  assert.equal(await w.db.$transaction((tx) => earnCommissionIfEligible(tx as never, new AuditService(w.db as never), 'bk-1', 'adm')), null);
  const w2 = world({ staffId: null, status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: D(400.5) });
  assert.equal(await w2.db.$transaction((tx) => earnCommissionIfEligible(tx as never, new AuditService(w2.db as never), 'bk-1', 'adm')), null);
  assert.equal(w.rows().length + w2.rows().length, 0);
});

await check('e. commissionRate = 0: no commission (and completion still succeeds)', async () => {
  const w = world({ paymentStatus: 'PAID', paidAmount: D(400.5) }, { commissionRate: D(0) });
  await w.bookings.updateStatus(admin, 'bk-1', 'COMPLETED', undefined, AFTER_START);
  assert.equal(w.db.tables.booking![0]!.status, 'COMPLETED');
  assert.equal(w.rows().length, 0);
  assert.equal(w.audits('COMMISSION_EARNED').length, 0);
});

await check('f. duplicate calls and an already-committed row insert nothing and audit nothing (no abort)', async () => {
  const w = world({ status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: D(400.5) });
  const run = () => w.db.$transaction((tx) => earnCommissionIfEligible(tx as never, new AuditService(w.db as never), 'bk-1', 'adm'));
  assert.equal((await run())?.amount, 97.96);
  assert.equal(await run(), null);
  assert.equal(w.rows().length, 1);
  assert.equal(w.audits('COMMISSION_EARNED').length, 1);
  const w2 = world({ status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: D(400.5) });
  w2.rows().push({ id: 'com-other', staffId: 'st-a', bookingId: 'bk-1', basis: D(326.52), rate: D(30), amount: D(97.96), status: 'EARNED', earnedAt: new Date(), paidAt: null, paidByUserId: null });
  assert.equal(await w2.db.$transaction((tx) => earnCommissionIfEligible(tx as never, new AuditService(w2.db as never), 'bk-1', 'adm')), null);
  assert.equal(w2.rows().length, 1);
});

await check('k. concurrency (simulated serialization): completion and final payment at once -> exactly one commission', async () => {
  for (const order of ['payment-first', 'completion-first']) {
    const w = world();
    w.pay('pay-1', 400.5);
    const confirm = () => w.payments.confirm(admin, 'pay-1', AFTER_START);
    const complete = () => w.bookings.updateStatus(admin2, 'bk-1', 'COMPLETED', undefined, AFTER_START);
    await Promise.all(order === 'payment-first' ? [confirm(), complete()] : [complete(), confirm()]);
    assert.equal(w.rows().length, 1, order);
    assert.equal(w.audits('COMMISSION_EARNED').length, 1, order);
  }
  // Two admins completing at once: one completion wins (409 for the other), still one commission.
  const w = world({ paymentStatus: 'PAID', paidAmount: D(400.5) });
  const both = await Promise.allSettled([
    w.bookings.updateStatus(admin, 'bk-1', 'COMPLETED', undefined, AFTER_START),
    w.bookings.updateStatus(admin2, 'bk-1', 'COMPLETED', undefined, AFTER_START),
  ]);
  assert.equal(both.filter((s) => s.status === 'fulfilled').length, 1);
  assert.equal(w.rows().length, 1);
});

// ───────────── Admin and staff reads, payouts (g–j) ─────────────

/** Commission rows for list/summary tests (earnedAt in UTC; Riyadh = UTC+3). */
function ledger() {
  const w = world();
  const add = (id: string, staffId: string, bookingId: string, amount: number, status: string, earnedAt: string) => {
    w.db.tables.booking!.push({ ...w.db.tables.booking![0]!, id: bookingId, staffId, serviceNameAr: `خدمة ${bookingId}` });
    w.rows().push({ id, staffId, bookingId, basis: D(amount * 4), rate: D(25), amount: D(amount), status, earnedAt: new Date(earnedAt),
      paidAt: status === 'PAID' ? new Date(earnedAt) : null, paidByUserId: status === 'PAID' ? 'adm' : null, createdAt: new Date(), updatedAt: new Date() });
  };
  add('c1', 'st-a', 'bk_aaa111', 100, 'EARNED', '2026-12-01T10:00:00Z');
  add('c2', 'st-a', 'bk_aaa222', 50.25, 'PAID', '2026-12-05T10:00:00Z');
  add('c3', 'st-b', 'bk_bbb333', 80, 'EARNED', '2026-12-05T22:30:00Z'); // 2026-12-06 01:30 Riyadh
  add('c4', 'st-b', 'bk_bbb444', 20, 'EARNED', '2026-11-30T20:59:00Z'); // 2026-11-30 23:59 Riyadh
  return w;
}

await check('g. admin list: filters by staffId, status and inclusive Riyadh dates; paginated; booking, service and staff names', async () => {
  const w = ledger();
  const ids = async (q: Partial<AdminCommissionQueryDto>) => (await w.commissions.list(q as AdminCommissionQueryDto)).items.map((i) => i.id);
  assert.deepEqual(await ids({}), ['c3', 'c2', 'c1', 'c4'], 'newest first');
  assert.deepEqual(await ids({ staffId: 'st-a' }), ['c2', 'c1']);
  assert.deepEqual(await ids({ status: 'EARNED' }), ['c3', 'c1', 'c4']);
  assert.deepEqual(await ids({ from: '2026-12-01', to: '2026-12-05' }), ['c2', 'c1'], 'c3 is 12-06 and c4 is 11-30 in Riyadh');
  assert.deepEqual(await ids({ from: '2026-12-06' }), ['c3']);
  assert.deepEqual(await ids({ to: '2026-11-30' }), ['c4']);
  const page = await w.commissions.list({ pageSize: 2, page: 2 } as AdminCommissionQueryDto);
  assert.deepEqual([page.items.map((i) => i.id), page.total, page.page, page.pageSize], [['c1', 'c4'], 4, 2, 2]);
  const first = (await w.commissions.list({ staffId: 'st-b', status: 'EARNED' } as AdminCommissionQueryDto)).items[0]!;
  assert.deepEqual(
    [first.bookingRef, first.serviceNameAr, first.staffName, first.basis, first.rate, first.amount, first.status, first.paidAt],
    ['BBB333', 'خدمة bk_bbb333', 'هند', 320, 25, 80, 'EARNED', null],
  );
  await rejects(w.commissions.list({ from: '2026-12-05', to: '2026-12-01' } as AdminCommissionQueryDto), 'INVALID_DATE_RANGE', 400);
});

await check('g2. admin summary: per-staff earned / paid / pending in the range', async () => {
  const w = ledger();
  // Sorted by pending (desc), ties by Arabic name: مريم before هند.
  assert.deepEqual(await w.commissions.summary({}), [
    { staffId: 'st-a', staffName: 'مريم', earned: 150.25, paid: 50.25, pending: 100, count: 2 },
    { staffId: 'st-b', staffName: 'هند', earned: 100, paid: 0, pending: 100, count: 2 },
  ]);
  w.rows().find((r) => r.id === 'c4')!.amount = D(40);
  assert.deepEqual((await w.commissions.summary({})).map((s) => [s.staffId, s.pending]), [['st-b', 120], ['st-a', 100]], 'largest pending first');
  w.rows().find((r) => r.id === 'c4')!.amount = D(20);
  assert.deepEqual(await w.commissions.summary({ from: '2026-12-01', to: '2026-12-05' }), [
    { staffId: 'st-a', staffName: 'مريم', earned: 150.25, paid: 50.25, pending: 100, count: 2 },
  ]);
  assert.deepEqual(await w.commissions.summary({ from: '2027-01-01' }), []);
});

await check('h. admin pay: EARNED -> PAID with paidAt and paidByUserId, audited COMMISSION_PAID', async () => {
  const w = ledger();
  const at = new Date('2026-12-10T08:00:00Z');
  const paid = await w.commissions.pay(admin, 'c1', at);
  assert.deepEqual([paid.status, paid.paidAt, paid.paidByUserId, paid.amount], ['PAID', at.toISOString(), 'adm', 100]);
  const row = w.rows().find((r) => r.id === 'c1')!;
  assert.equal(row.status, 'PAID');
  const a = w.audits('COMMISSION_PAID');
  assert.equal(a.length, 1);
  assert.deepEqual([a[0]!.entityType, a[0]!.entityId, a[0]!.actorUserId], ['COMMISSION', 'c1', 'adm']);
  assert.deepEqual(a[0]!.before, { status: 'EARNED' });
  assert.deepEqual(a[0]!.after, { status: 'PAID', bookingId: 'bk_aaa111', staffId: 'st-a', amount: 100, paidByUserId: 'adm' });
});

await check('i. paying an already-PAID commission is 409 COMMISSION_ALREADY_PAID (also concurrently); unknown id 404', async () => {
  const w = ledger();
  await rejects(w.commissions.pay(admin, 'c2'), 'COMMISSION_ALREADY_PAID', 409);
  await rejects(w.commissions.pay(admin, 'missing'), 'COMMISSION_NOT_FOUND', 404);
  const both = await Promise.allSettled([w.commissions.pay(admin, 'c1'), w.commissions.pay(admin2, 'c1')]);
  assert.equal(both.filter((s) => s.status === 'fulfilled').length, 1);
  const failed = both.find((s) => s.status === 'rejected') as PromiseRejectedResult;
  assert.equal((failed.reason as { getResponse: () => { error: { code: string } } }).getResponse().error.code, 'COMMISSION_ALREADY_PAID');
  assert.equal(w.audits('COMMISSION_PAID').length, 1);
  assert.equal(w.rows().find((r) => r.id === 'c1')!.paidByUserId, both[0]!.status === 'fulfilled' ? 'adm' : 'adm-2');
});

await check('j. staff list: only the caller\'s own rows, newest first, with basis; inactive / non-staff accounts refused', async () => {
  const w = ledger();
  const mine = await w.commissions.listMine('usr-staff', {});
  assert.deepEqual(mine.map((r) => r.id), ['c2', 'c1']);
  assert.ok(mine.every((r) => typeof r.basis === 'number' && !('staffId' in r)), 'c. basis included for transparency');
  assert.equal(mine[0]!.basis, 201, 'basis of c2 (50.25 x 4)');
  assert.deepEqual([mine[0]!.bookingRef, mine[0]!.amount, mine[0]!.rate, mine[0]!.status], ['AAA222', 50.25, 25, 'PAID']);
  assert.deepEqual((await w.commissions.listMine('usr-staff-b', { from: '2026-12-06' })).map((r) => r.id), ['c3']);
  await rejects(w.commissions.listMine('cust-alice', {}), 'STAFF_PROFILE_NOT_FOUND', 403);
  w.db.tables.staff![0]!.active = false;
  await rejects(w.commissions.listMine('usr-staff', {}), 'STAFF_PROFILE_NOT_FOUND', 403);
  void otherStaffUser;
});

// ───────────── Validation and routes ─────────────

await check('request validation: dates YYYY-MM-DD, status enum, page/pageSize bounds, no unknown fields', async () => {
  const run = (metatype: unknown, v: unknown) => Promise.resolve().then(() => appValidationPipe.transform(v, { type: 'query', metatype: metatype as never }));
  for (const bad of [{ from: '01-12-2026' }, { to: '2026-1-5' }, { status: 'PENDING' }, { pageSize: '201' }, { page: '0' }, { staff: 'x' }]) {
    await assert.rejects(run(AdminCommissionQueryDto, bad), JSON.stringify(bad));
  }
  const ok = (await run(AdminCommissionQueryDto, { from: '2026-12-01', to: '2026-12-31', status: 'PAID', page: '2', pageSize: '20' })) as AdminCommissionQueryDto;
  assert.deepEqual([ok.page, ok.pageSize], [2, 20]);
  await assert.rejects(run(CommissionRangeQueryDto, { staffId: 'st-a' }), 'staff range has no staff filter');
});

await check('routes: list/summary/pay ADMIN-only; /me/commissions STAFF-only; none public', () => {
  const r = new Reflector();
  const meta = (cls: { prototype: object }, h: string, key: string) =>
    r.getAllAndOverride(key, [(cls.prototype as unknown as Record<string, () => void>)[h]!, cls as never]);
  for (const h of ['list', 'summary', 'pay']) {
    assert.deepEqual(meta(CommissionsController, h, ROLES_KEY), ['ADMIN']);
    assert.ok(!meta(CommissionsController, h, IS_PUBLIC_KEY));
  }
  assert.deepEqual(meta(MyCommissionsController, 'listMine', ROLES_KEY), ['STAFF']);
  assert.ok(!meta(MyCommissionsController, 'listMine', IS_PUBLIC_KEY));
});

console.log(`\n${passed} checks passed`);

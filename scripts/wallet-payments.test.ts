/**
 * F6: wallet (admin credits, ledger balance) and WALLET / LOYALTY_POINTS payments: conversion (0.05 SAR/point,
 * minimum 100), balance and outstanding checks, immediate confirmation with the ledger debit in the same transaction,
 * partial and mixed payments, no admin re-review, rollback, adjusted loyalty earning, unchanged cash/bank behaviour.
 *
 * Concurrency here is SIMULATED: transactions run one at a time (like PostgreSQL transactions queued on the booking and
 * customer row locks, which are recorded) and unique payment_id keys are imitated by the fake. Real PostgreSQL locking,
 * isolation and constraint behaviour are NOT exercised.   npm run test:wallet-payments
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Reflector } from '@nestjs/core';
import { AuditService } from '../src/audit/audit.service.js';
import { IS_PUBLIC_KEY, ROLES_KEY, type AuthUser } from '../src/auth/auth.decorators.js';
import { BookingsService } from '../src/bookings/bookings.service.js';
import { appValidationPipe } from '../src/common/validation.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { eligibleNetAmount } from '../src/loyalty/loyalty-earning.js';
import { LoyaltyService } from '../src/loyalty/loyalty.service.js';
import { SubmitPaymentDto } from '../src/payments/dto/payment.dto.js';
import { PaymentsService } from '../src/payments/payments.service.js';
import { pointsToSar } from '../src/wallet/ledgers.js';
import { CustomerWalletController, MyWalletController, WalletCreditDto } from '../src/wallet/wallet.controller.js';
import { WalletService } from '../src/wallet/wallet.service.js';
import { FakePrisma } from './support/fake-prisma.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
async function rejects(p: Promise<unknown>, code: string, status?: number): Promise<Record<string, unknown>> {
  let details: Record<string, unknown> = {};
  await assert.rejects(p, (e: { getResponse?: () => { error?: { code?: string; details?: Record<string, unknown> } }; getStatus?: () => number }) => {
    assert.equal(e.getResponse?.().error?.code, code);
    if (status !== undefined) assert.equal(e.getStatus?.(), status);
    details = e.getResponse?.().error?.details ?? {};
    return true;
  });
  return details;
}

type Model = FakePrisma['user'];
class F6Fake extends FakePrisma {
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
    if (/FOR UPDATE/.test(sql)) this.locks.push(`${/FROM bookings/.test(sql) ? 'booking' : /FROM users/.test(sql) ? 'user' : 'other'}:${values[0]}`);
    if (/FROM bookings WHERE id = \? FOR UPDATE/.test(sql)) return this.tables.booking!.some((b) => b.id === values[0]) ? [{ id: values[0] }] : [];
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
const admin: AuthUser = { id: 'adm', role: 'ADMIN' };
const NOW = new Date('2026-12-01T09:00:00Z');

/** Alice with two CONFIRMED bookings of 400.50 (375.50 services + 25 delivery, VAT 15 % inside). */
function world() {
  const db = new F6Fake();
  db.tables.user!.push({ id: 'cust-alice', role: 'CLIENT', name: 'نورة' }, { id: 'cust-bob', role: 'CLIENT', name: 'سارة' }, { id: 'adm', role: 'ADMIN', name: 'مديرة' });
  db.tables.loyaltySettings!.push({ id: 'default', pointsPerSar: D(1), pointValueSar: D(0.05), minRedeemPoints: 100, updatedByUserId: null, updatedAt: NOW });
  const booking = (id: string, over: Record<string, unknown> = {}) => ({
    id, customerId: 'cust-alice', branchId: 'br', serviceId: 'srv', staffId: 'st-a', date: new Date('2026-12-01T00:00:00Z'),
    startTime: '10:00', endTime: '11:00', startsAt: new Date('2026-12-01T07:00:00Z'), endsAt: new Date('2026-12-01T08:00:00Z'),
    durationMinutes: 60, status: 'CONFIRMED', serviceNameAr: 'مساج', servicePrice: D(375.5), discountableAmount: D(375.5),
    discountAmount: D(0), discountSource: null, discountReference: null, deliveryFee: D(25), vatRate: D(0.15), vatAmount: D(52.24),
    totalPayable: D(400.5), pricingBreakdown: {}, customerNotes: null, cancelledAt: null, cancelledByUserId: null,
    cancellationReason: null, cancellationFeePercent: null, paidAmount: D(0), paymentStatus: 'UNPAID', createdAt: NOW, updatedAt: NOW, ...over,
  });
  db.tables.booking!.push(booking('bk-1'), booking('bk-2'));
  const audit = new AuditService(db as never);
  const payments = new PaymentsService(db as never, audit);
  const wallet = new WalletService(db as never, audit);
  const loyalty = new LoyaltyService(db as never, audit);
  const bookings = new BookingsService(db as never, {} as never, audit);
  const givePoints = (points: number) =>
    db.tables.loyaltyTransaction!.push({ id: `earn-${db.tables.loyaltyTransaction!.length}`, customerId: 'cust-alice', type: 'EARNED', points, bookingId: `old-${points}-${db.tables.loyaltyTransaction!.length}`, eligibleAmount: D(points), pointsPerSar: D(1), createdAt: new Date('2026-01-01T00:00:00Z') });
  const pay = (bookingId: string, body: Record<string, unknown>, who: AuthUser = alice) => payments.submit(who, bookingId, body as unknown as SubmitPaymentDto, NOW);
  const bk = (id: string) => db.tables.booking!.find((b) => b.id === id)!;
  const counts = () => ({ payments: db.tables.payment!.length, wallet: db.tables.walletTransaction!.length, loyalty: db.tables.loyaltyTransaction!.length });
  return { db, payments, wallet, loyalty, bookings, givePoints, pay, bk, counts };
}

await check('wallet credits: ledger balance, newest-first entries with reason, audited; customers only; validation', async () => {
  const w = world();
  await w.wallet.credit(admin, 'cust-alice', 100, ' تعويض عن تأخير ');
  const after = await w.wallet.credit(admin, 'cust-alice', 50.5, 'هدية ترحيبية');
  assert.equal(after.balance, 150.5);
  assert.deepEqual(after.entries.map((e) => [e.type, e.amount, e.reason, e.paymentId]), [['CREDIT_ADMIN', 50.5, 'هدية ترحيبية', null], ['CREDIT_ADMIN', 100, 'تعويض عن تأخير', null]]);
  assert.deepEqual(w.db.tables.walletTransaction!.map((r) => r.createdByUserId), ['adm', 'adm'], 'the crediting admin');
  const audits = w.db.tables.auditLog!.filter((a) => a.action === 'WALLET_CREDITED');
  assert.equal(audits.length, 2);
  assert.deepEqual([audits[1]!.entityType, audits[1]!.entityId, audits[1]!.actorUserId, audits[1]!.after.balance], ['WALLET', 'cust-alice', 'adm', 150.5]);
  assert.ok(w.db.locks.includes('user:cust-alice'), 'credit runs under the customer row lock');
  await rejects(w.wallet.credit(admin, 'adm', 10, 'سبب كافٍ'), 'CUSTOMER_NOT_FOUND', 404);
  await rejects(w.wallet.credit(admin, 'nobody', 10, 'سبب كافٍ'), 'CUSTOMER_NOT_FOUND', 404);
  await rejects(w.wallet.customerSummary('adm'), 'CUSTOMER_NOT_FOUND', 404);
  assert.equal((await w.wallet.customerSummary('cust-alice')).balance, 150.5);
  const v = (body: Record<string, unknown>) => appValidationPipe.transform(body, { type: 'body', metatype: WalletCreditDto });
  for (const bad of [{ amount: 0, reason: 'سبب' }, { amount: -5, reason: 'سبب كافٍ' }, { amount: 1.234, reason: 'سبب كافٍ' }, { amount: 10 }, { amount: 10, reason: '  ' }, { amount: 10, reason: 'سبب', extra: 1 }]) {
    await assert.rejects(Promise.resolve().then(() => v(bad)), JSON.stringify(bad));
  }
});

await check('routes: /me/wallet CLIENT; customer wallet read and credits ADMIN; none public', () => {
  const r = new Reflector();
  const roles = (cls: { prototype: object }, h: string) => r.getAllAndOverride(ROLES_KEY, [(cls.prototype as Record<string, () => void>)[h]!, cls as never]);
  assert.equal(Reflect.getMetadata('path', MyWalletController), 'me/wallet');
  assert.deepEqual(roles(MyWalletController, 'get'), ['CLIENT']);
  assert.equal(Reflect.getMetadata('path', CustomerWalletController), 'customers/:customerId/wallet');
  assert.deepEqual(roles(CustomerWalletController, 'get'), ['ADMIN']);
  assert.deepEqual(roles(CustomerWalletController, 'credit'), ['ADMIN']);
  assert.equal(Reflect.getMetadata('path', CustomerWalletController.prototype.credit), 'credits');
  for (const [cls, h] of [[MyWalletController, 'get'], [CustomerWalletController, 'get'], [CustomerWalletController, 'credit']] as const) {
    assert.ok(!r.getAllAndOverride(IS_PUBLIC_KEY, [(cls.prototype as unknown as Record<string, () => void>)[h]!, cls as never]));
  }
});

await check('points conversion: 0.05 SAR per point, rounded down to halalas; minimum 100 whole points; input rules', async () => {
  assert.equal(pointsToSar(100, D(0.05)).toString(), '5');
  assert.equal(pointsToSar(1234, D(0.05)).toString(), '61.7');
  assert.equal(pointsToSar(101, D(0.0333)).toString(), '3.36', '3.3633 rounded down');
  const w = world();
  w.givePoints(1000);
  const details = await rejects(w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 99 }), 'LOYALTY_BELOW_MINIMUM_REDEMPTION', 400);
  assert.equal(details.minRedeemPoints, 100);
  await rejects(w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 100, amount: 5 }), 'VALIDATION_FAILED', 400);
  await rejects(w.pay('bk-1', { method: 'LOYALTY_POINTS' }), 'VALIDATION_FAILED', 400);
  await rejects(w.pay('bk-1', { method: 'WALLET' }), 'VALIDATION_FAILED', 400);
  await rejects(w.pay('bk-1', { method: 'WALLET', amount: 5, points: 100 }), 'VALIDATION_FAILED', 400);
  await rejects(w.pay('bk-1', { method: 'CASH', points: 100 }), 'VALIDATION_FAILED', 400);
  const v = (body: Record<string, unknown>) => appValidationPipe.transform(body, { type: 'body', metatype: SubmitPaymentDto });
  await assert.rejects(Promise.resolve().then(() => v({ method: 'LOYALTY_POINTS', points: 150.5 })), 'whole points only');
  await assert.rejects(Promise.resolve().then(() => v({ method: 'GIFT_CARD', amount: 5 })), 'unknown method');
  assert.deepEqual(w.counts(), { payments: 0, wallet: 0, loyalty: 1 }, 'refusals write nothing');
});

await check('WALLET payment: CONFIRMED at once with its debit; no reviewer identity; partial; audited; lock order booking -> customer', async () => {
  const w = world();
  await w.wallet.credit(admin, 'cust-alice', 200, 'رصيد افتتاحي');
  w.db.locks.length = 0;
  const p = await w.pay('bk-1', { method: 'WALLET', amount: 150 });
  assert.deepEqual([p.method, p.status, p.amount, p.reference], ['WALLET', 'CONFIRMED', 150, null]);
  assert.equal(p.reviewedAt, NOW.toISOString());
  assert.equal(w.db.tables.payment![0]!.reviewedByUserId ?? null, null, 'no fake admin/system identity');
  const debit = w.db.tables.walletTransaction!.find((r) => r.type === 'DEBIT_PAYMENT')!;
  assert.deepEqual([debit.paymentId, debit.customerId, debit.createdByUserId], [p.id, 'cust-alice', 'cust-alice']);
  assert.ok(debit.amount.equals(D(-150)));
  assert.equal((await w.wallet.summary('cust-alice')).balance, 50);
  assert.ok(w.bk('bk-1').paidAmount.equals(D(150)));
  assert.equal(w.bk('bk-1').paymentStatus, 'PARTIALLY_PAID');
  assert.deepEqual(w.db.locks, ['booking:bk-1', 'user:cust-alice'], 'booking row, then customer row');
  const actions = w.db.tables.auditLog!.map((a) => a.action);
  assert.ok(actions.includes('PAYMENT_SUBMITTED') && actions.includes('WALLET_DEBITED'));
  assert.equal(w.db.tables.auditLog!.find((a) => a.action === 'PAYMENT_SUBMITTED')!.after.status, 'CONFIRMED');
});

await check('LOYALTY_POINTS payment: points converted server-side, REDEEMED ledger row linked to the payment, balance reduced', async () => {
  const w = world();
  w.givePoints(1000);
  const p = await w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 500 });
  assert.deepEqual([p.method, p.status, p.amount], ['LOYALTY_POINTS', 'CONFIRMED', 25]);
  const red = w.db.tables.loyaltyTransaction!.find((r) => r.type === 'REDEEMED')!;
  assert.deepEqual([red.points, red.paymentId, red.bookingId ?? null], [-500, p.id, null]);
  assert.ok(red.amountSar.equals(D(25)) && red.pointValueSar.equals(D(0.05)), 'value snapshot');
  const s = await w.loyalty.summary('cust-alice');
  assert.equal(s.balance, 500);
  assert.deepEqual([s.entries[0]!.type, s.entries[0]!.points, s.entries[0]!.paymentId, s.entries[0]!.amountSar], ['REDEEMED', -500, p.id, 25]);
  const a = w.db.tables.auditLog!.find((x) => x.action === 'LOYALTY_POINTS_REDEEMED')!;
  assert.deepEqual(a.after, { bookingId: 'bk-1', points: 500, amountSar: 25, pointValueSar: 0.05 });
  await w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 100 });
  assert.equal((await w.loyalty.summary('cust-alice')).balance, 400, 'a booking can be paid with points more than once');
});

await check('mixed payments: points + wallet + cash (pending, then confirmed) reach PAID; internal allowed beside a pending cash record', async () => {
  const w = world();
  w.givePoints(1000);
  await w.wallet.credit(admin, 'cust-alice', 300, 'رصيد');
  const cash = await w.pay('bk-1', { method: 'CASH', amount: 200.5 });
  assert.equal(cash.status, 'PENDING');
  await w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 1000 }); // 50 SAR
  await w.pay('bk-1', { method: 'WALLET', amount: 150 });
  assert.ok(w.bk('bk-1').paidAmount.equals(D(200)), 'confirmed internal payments only');
  await rejects(w.pay('bk-1', { method: 'WALLET', amount: 0.01 }), 'PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING', 400); // pending cash counts
  await rejects(w.pay('bk-1', { method: 'CASH', amount: 1 }), 'PAYMENT_PENDING_EXISTS', 409);
  await w.payments.confirm(admin, cash.id, NOW);
  assert.equal(w.bk('bk-1').paymentStatus, 'PAID');
  assert.ok(w.bk('bk-1').paidAmount.equals(D(400.5)));
});

await check('insufficient balances and overpayment: refused, nothing written', async () => {
  const w = world();
  await w.wallet.credit(admin, 'cust-alice', 10, 'رصيد صغير');
  w.givePoints(150);
  const before = w.counts();
  const wd = await rejects(w.pay('bk-1', { method: 'WALLET', amount: 20 }), 'WALLET_INSUFFICIENT_BALANCE', 409);
  assert.equal(wd.balance, 10);
  const pd = await rejects(w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 200 }), 'LOYALTY_INSUFFICIENT_POINTS', 409);
  assert.equal(pd.balance, 150);
  await w.wallet.credit(admin, 'cust-alice', 1000, 'رصيد كبير');
  w.givePoints(10_000);
  const mid = w.counts();
  await rejects(w.pay('bk-1', { method: 'WALLET', amount: 400.51 }), 'PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING', 400);
  await rejects(w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 8020 }), 'PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING', 400); // 401 SAR
  assert.deepEqual(w.counts(), mid);
  assert.equal(before.payments, 0);
  await w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 8010 }); // exactly 400.50
  assert.equal(w.bk('bk-1').paymentStatus, 'PAID');
  await rejects(w.pay('bk-1', { method: 'WALLET', amount: 1 }), 'PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING', 400);
});

await check('concurrency (simulated serialization): parallel spends never overdraw the wallet or points, nor a booking', async () => {
  const w = world();
  await w.wallet.credit(admin, 'cust-alice', 100, 'رصيد');
  const two = await Promise.allSettled([w.pay('bk-1', { method: 'WALLET', amount: 80 }), w.pay('bk-2', { method: 'WALLET', amount: 80 })]);
  assert.equal(two.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await w.wallet.summary('cust-alice')).balance, 20);
  const p = world();
  p.givePoints(300);
  const pts = await Promise.allSettled([p.pay('bk-1', { method: 'LOYALTY_POINTS', points: 200 }), p.pay('bk-2', { method: 'LOYALTY_POINTS', points: 200 })]);
  assert.equal(pts.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await p.loyalty.summary('cust-alice')).balance, 100);
  const b = world();
  await b.wallet.credit(admin, 'cust-alice', 1000, 'رصيد');
  const same = await Promise.allSettled([b.pay('bk-1', { method: 'WALLET', amount: 300 }), b.pay('bk-1', { method: 'WALLET', amount: 300 })]);
  assert.equal(same.filter((r) => r.status === 'fulfilled').length, 1, 'outstanding re-checked under the booking lock');
  assert.ok(b.bk('bk-1').paidAmount.equals(D(300)));
});

await check('exactly one debit per payment: unique payment_id; admin confirm/reject never re-process an internal payment', async () => {
  const w = world();
  await w.wallet.credit(admin, 'cust-alice', 100, 'رصيد');
  w.givePoints(500);
  const wp = await w.pay('bk-1', { method: 'WALLET', amount: 50 });
  const pp = await w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 200 });
  await assert.rejects(w.db.walletTransaction.create({ data: { customerId: 'cust-alice', type: 'DEBIT_PAYMENT', amount: D(-50), paymentId: wp.id, createdByUserId: 'cust-alice' } }), /unique/);
  await assert.rejects(w.db.loyaltyTransaction.create({ data: { customerId: 'cust-alice', type: 'REDEEMED', points: -200, paymentId: pp.id, amountSar: D(10), pointValueSar: D(0.05) } }), /unique/);
  const before = w.counts();
  for (const id of [wp.id, pp.id]) {
    await rejects(w.payments.confirm(admin, id, NOW), 'PAYMENT_INVALID_TRANSITION', 409);
    await rejects(w.payments.reject(admin, id, 'سبب الرفض', NOW), 'PAYMENT_INVALID_TRANSITION', 409);
  }
  assert.deepEqual(w.counts(), before);
  assert.ok(w.db.tables.payment!.every((p) => p.status === 'CONFIRMED'));
});

await check('atomic rollback: a failing ledger write or audit undoes the payment, the debit and the booking update together', async () => {
  const w = world();
  await w.wallet.credit(admin, 'cust-alice', 100, 'رصيد');
  w.givePoints(500);
  const before = w.counts();
  const realCreate = w.db.walletTransaction.create;
  w.db.walletTransaction.create = async () => { throw new Error('ledger write failed'); };
  await assert.rejects(w.pay('bk-1', { method: 'WALLET', amount: 50 }), /ledger write failed/);
  w.db.walletTransaction.create = realCreate;
  const realAudit = w.db.auditLog.create;
  w.db.auditLog.create = async (a: { data: { action: string } }) => {
    if (a.data.action === 'LOYALTY_POINTS_REDEEMED') throw new Error('audit failed');
    return realAudit(a as never);
  };
  await assert.rejects(w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 200 }), /audit failed/);
  assert.deepEqual(w.counts(), before);
  assert.ok(w.bk('bk-1').paidAmount.equals(D(0)) && w.bk('bk-1').paymentStatus === 'UNPAID');
});

await check('loyalty earning excludes the points-paid share (proportional); wallet-paid amounts still earn; snapshot stored', async () => {
  // 375.50 x (400.50 - 50) / 400.50 = 328.6213 / 1.15 = 285.75 -> 285 points
  assert.equal(eligibleNetAmount({ discountableAmount: D(375.5), discountAmount: D(0), vatRate: D(0.15), totalPayable: D(400.5) }, D(50)).toString(), '285.75');
  assert.equal(eligibleNetAmount({ discountableAmount: D(375.5), discountAmount: D(0), vatRate: D(0.15), totalPayable: D(400.5) }, D(400.5)).toString(), '0');
  const w = world();
  w.givePoints(1000);
  await w.wallet.credit(admin, 'cust-alice', 350.5, 'رصيد');
  w.bk('bk-1').status = 'COMPLETED';
  await w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 1000 });
  await w.pay('bk-1', { method: 'WALLET', amount: 350.5 });
  const earned = w.db.tables.loyaltyTransaction!.find((r) => r.type === 'EARNED' && r.bookingId === 'bk-1')!;
  assert.equal(earned.points, 285);
  assert.ok(earned.pointsPaidAmount.equals(D(50)) && earned.eligibleAmount.equals(D(285.75)));
  assert.equal(w.db.tables.auditLog!.find((a) => a.action === 'LOYALTY_POINTS_EARNED')!.actorUserId, 'cust-alice', 'credited by the paying customer');
  const walletOnly = world();
  await walletOnly.wallet.credit(admin, 'cust-alice', 400.5, 'رصيد');
  walletOnly.bk('bk-1').status = 'COMPLETED';
  await walletOnly.pay('bk-1', { method: 'WALLET', amount: 400.5 });
  assert.equal(walletOnly.db.tables.loyaltyTransaction!.find((r) => r.bookingId === 'bk-1')!.points, 326, 'wallet counts as non-points');
});

await check('unchanged: cash and bank transfer stay PENDING for review; bank needs a reference; cancellation by the team refunds everything paid to the wallet', async () => {
  const w = world();
  const cash = await w.pay('bk-1', { method: 'CASH', amount: 100 });
  assert.deepEqual([cash.status, cash.reviewedAt], ['PENDING', null]);
  assert.ok(w.bk('bk-1').paidAmount.equals(D(0)));
  await w.payments.confirm(admin, cash.id, NOW);
  assert.equal(w.db.tables.payment![0]!.reviewedByUserId, 'adm');
  await rejects(w.pay('bk-2', { method: 'BANK_TRANSFER', amount: 50 }), 'VALIDATION_FAILED', 400);
  assert.equal((await w.pay('bk-2', { method: 'BANK_TRANSFER', amount: 50, reference: 'TRX-12345' })).status, 'PENDING');
  const c = world();
  await c.wallet.credit(admin, 'cust-alice', 100, 'رصيد');
  const wp = await c.pay('bk-1', { method: 'WALLET', amount: 100 });
  await c.bookings.updateStatus(admin, 'bk-1', 'CANCELLED', 'إلغاء', NOW);
  assert.equal(c.db.tables.payment!.find((p) => p.id === wp.id)!.status, 'CONFIRMED', 'the payment itself stays on record');
  assert.equal((await c.wallet.summary('cust-alice')).balance, 100, 'admin cancellation: 0% fee, the 100 SAR is back in the wallet');
});


await check('stage 7: points pay at most maxRedeemPercent of the booking total, across payments', async () => {
  const w = world();
  w.db.tables.loyaltySettings![0]!.maxRedeemPercent = 25; // 25% of 400.50 = 100.12 SAR
  w.givePoints(10_000);
  await w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 1000 }); // 50 SAR
  const d = await rejects(w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 1100 }), 'LOYALTY_REDEMPTION_LIMIT', 409); // +55 > 100.12
  assert.equal(d.maxPercent, 25);
  assert.equal(d.remaining, 50.12);
  await w.pay('bk-1', { method: 'LOYALTY_POINTS', points: 1002 }); // +50.10 -> 100.10, allowed
});

console.log(`\n${passed} checks passed`);

/**
 * Refunds to the card or Tabby account that paid a cancelled booking, on the in-memory FakePrisma with simulated
 * providers: the split with the wallet, once only, retries with the same key, refusals, the team's two actions.
 *   npx tsx scripts/gateway-refunds.test.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import type { AuthUser } from '../src/auth/auth.decorators.js';
import { AuditService } from '../src/audit/audit.service.js';
import { BookingsService } from '../src/bookings/bookings.service.js';
import { onlineMethodOf, splitRefund } from '../src/bookings/refund.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { CustomerNotifier } from '../src/notifications/customer-notifier.service.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';
import { GatewayRefundsService } from '../src/payment-links/gateway-refunds.service.js';
import { GatewayError, TapGateway, type GatewayRefundResult, type PaymentGateway, type RefundInput } from '../src/payment-links/payment-gateway.js';
import { TabbyGateway } from '../src/payment-links/tabby-gateway.js';
import { RefundsService } from '../src/reports/refunds.service.js';
import { FakePrisma } from './support/fake-prisma.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
const code = (e: unknown) => (e as { getResponse?: () => { error?: { code?: string } } }).getResponse?.().error?.code;
const D = (n: number | string) => new Prisma.Decimal(n);
const admin: AuthUser = { id: 'adm', role: 'ADMIN' };
const customer: AuthUser = { id: 'cust', role: 'CLIENT' };
const START = new Date('2037-01-05T07:00:00Z');
const FREE = new Date('2037-01-01T10:00:00Z');
const HALF = new Date('2037-01-05T02:00:00Z');
const later = (d: Date, min: number) => new Date(d.getTime() + min * 60_000);
const TABBY_ID = '3f0a2a52-7a53-4a7e-9d8b-0c5f2f6c1a11';
const config = { get: () => undefined };

class Db extends FakePrisma {
  payment = (this as unknown as { model: (t: string, p: string) => unknown }).model('payment', 'pay');
  bookingAddon = { findMany: async () => [] };
}
class FakeGateway {
  sent: RefundInput[] = [];
  next: (i: RefundInput) => GatewayRefundResult = (i) => ({ status: 'SUCCEEDED', refundId: `re_${i.key}` });
  read: GatewayRefundResult = { status: 'PENDING', refundId: 're_1' };
  constructor(readonly name: 'tap' | 'tabby') {}
  async refund(i: RefundInput) { this.sent.push(i); return this.next(i); }
  async getRefund() { return this.read; }
}
type Pay = { id: string; amount: number | string; method?: string; reference?: string | null; status?: string };

function world(pays: Pay[], opts: { gateways?: boolean } = {}) {
  const db = new Db();
  const tap = new FakeGateway('tap');
  const tabby = new FakeGateway('tabby');
  const audit = new AuditService(db as never);
  const mails: { subject: string; lines: string[] }[] = [];
  const notifier = new CustomerNotifier(db as never, new NotificationsService(db as never), { sendNotification: async (m: { subject: string; lines: string[] }) => { mails.push(m); } } as never);
  const on = opts.gateways !== false;
  const refunds = new GatewayRefundsService(db as never, audit, config as never, on ? (tap as unknown as PaymentGateway) : null, on ? (tabby as unknown as PaymentGateway) : null, notifier);
  const bookings = new BookingsService(db as never, {} as never, audit, notifier, undefined, undefined, undefined, undefined, refunds);
  db.tables.user!.push(
    { id: 'cust', name: 'تجربة', role: 'CLIENT', phone: '0500000001', email: 'a@example.test', emailVerifiedAt: FREE, active: true, locale: 'ar' },
    { id: 'adm', name: 'مدير', role: 'ADMIN', active: true },
  );
  const paid = pays.filter((p) => (p.status ?? 'CONFIRMED') === 'CONFIRMED').reduce((s, p) => s.add(D(p.amount)), D(0));
  db.tables.booking!.push({
    id: 'bk', customerId: 'cust', branchId: 'br', staffId: 'st', status: 'CONFIRMED', startsAt: START, endsAt: later(START, 60), date: new Date('2037-01-05T00:00:00Z'), startTime: '10:00', endTime: '11:00',
    durationMinutes: 60, serviceId: 'sv', serviceNameAr: 'مساج', totalPayable: paid, paidAmount: paid, paymentStatus: 'PAID', refundedAmount: null, cancelledAt: null, cancellationFeePercent: null,
    discountableAmount: paid, discountAmount: D(0), discountSource: null, deliveryFee: D(0), vatRate: D('0.15'), vatAmount: D(0), createdAt: FREE,
  });
  pays.forEach((p, i) => db.tables.payment!.push({
    id: p.id, bookingId: 'bk', customerId: 'cust', method: p.method ?? 'ONLINE', amount: D(p.amount), reference: p.reference === undefined ? 'chg_1' : p.reference, status: p.status ?? 'CONFIRMED', rejectionReason: null, createdAt: later(FREE, i),
  }));
  const actions = () => db.tables.auditLog!.map((a) => a.action);
  const notices = (userId: string) => db.tables.notification!.filter((n) => n.userId === userId);
  return { db, tap, tabby, refunds, bookings, actions, notices, mails, rows: () => db.tables.gatewayRefund!, wallet: () => db.tables.walletTransaction! };
}

await check('splitRefund: never more than the total, halalas rounding stays inside it', () => {
  const two = splitRefund(D('100.01'), [D('100.01'), D('100.01')], 50);
  assert.deepEqual(two.online.map((d) => d.toFixed(2)), ['50.01', '50.00']);
  assert.equal(two.wallet.toFixed(2), '0.00');
  assert.equal(splitRefund(D(150), [D(200)], 50).wallet.toFixed(2), '50.00');
  assert.equal(onlineMethodOf(TABBY_ID), 'TABBY');
  assert.equal(onlineMethodOf('chg_TS02A'), 'CARD');
});

await check('paid by card: the whole amount goes back to the card, nothing to the wallet; the customer is told', async () => {
  const w = world([{ id: 'p1', amount: 349 }]);
  const b = await w.bookings.cancelOwn(customer, 'bk', undefined, FREE);
  assert.deepEqual(w.tap.sent.map((s) => [s.chargeId, s.amount]), [['chg_1', 349]]);
  assert.equal(w.wallet().length, 0);
  assert.equal(w.rows()[0]!.status, 'SUCCEEDED');
  assert.equal(b.refundedAmount, 349);
  assert.deepEqual(b.refunds, [{ amount: 349, destination: 'CARD', status: 'SUCCEEDED' }]);
  assert.deepEqual(w.actions(), ['BOOKING_REFUND_REQUESTED', 'BOOKING_CANCELLED_BY_CUSTOMER', 'BOOKING_REFUNDED_ONLINE']);
  const told = w.notices('cust');
  assert.deepEqual(told.map((n) => n.type), ['CUSTOMER_BOOKING_CANCELLED', 'CUSTOMER_PAYMENT_REFUNDED']);
  assert.match(told[0]!.bodyAr, /سيُعاد 349 ر\.س إلى البطاقة التي دفعت بها/);
  assert.ok(!told[0]!.bodyAr.includes('محفظتك'));
  assert.match(told[1]!.bodyAr, /أعدنا 349 ر\.س إلى البطاقة/);
  assert.equal(w.mails.length, 2);
});

await check('mixed payment with a 50% fee: Tabby share to Tabby, cash share to the wallet; preview says the same', async () => {
  const w = world([{ id: 'p1', amount: 200, reference: TABBY_ID }, { id: 'p2', amount: 100, method: 'CASH', reference: null }]);
  await w.bookings.cancelOwn(customer, 'bk', undefined, HALF);
  assert.deepEqual(w.tabby.sent.map((s) => s.amount), [100]);
  assert.equal(w.tap.sent.length, 0);
  assert.equal(w.wallet()[0]!.amount.toFixed(2), '50.00');
  assert.equal(w.db.tables.booking![0]!.refundedAmount.toFixed(2), '150.00');
  const body = w.notices('cust')[0]!.bodyAr as string;
  assert.ok(body.includes('50 ر.س إلى محفظتك') && body.includes('100 ر.س إلى حسابك في تابي'), body);
  const report = await new RefundsService(w.db as never).list({});
  assert.equal(report.items.length, 2);
  assert.deepEqual([report.total.amount, report.total.wallet, report.total.online, report.total.open, report.total.fees], [150, 50, 100, 0, 150], 'the fee is counted once');
});

await check('preview before cancelling: card and wallet parts', async () => {
  const w = world([{ id: 'p1', amount: 200 }, { id: 'p2', amount: 100, method: 'CASH', reference: null }]);
  const start = new Date(Date.now() + 5 * 3_600_000);
  w.db.tables.booking![0]!.startsAt = start;
  assert.deepEqual((await w.bookings.getOwn('cust', 'bk')).cancelPreview, { feePercent: 50, refund: 150, wallet: 50, online: 100, onlineTo: 'CARD' });
});

await check('100% fee: nothing is sent; cash only: wallet as before', async () => {
  const w = world([{ id: 'p1', amount: 200 }]);
  await w.bookings.cancelOwn(customer, 'bk', undefined, later(START, -60));
  assert.equal(w.tap.sent.length + w.rows().length + w.wallet().length, 0);
  const cash = world([{ id: 'p1', amount: 200, method: 'CASH', reference: null }]);
  await cash.bookings.updateStatus(admin, 'bk', 'CANCELLED', undefined, FREE);
  assert.equal(cash.rows().length, 0);
  assert.equal(cash.wallet()[0]!.amount.toFixed(2), '200.00');
});

await check('cancelled by the team: full refund whatever the time; an online payment under review goes back in full too', async () => {
  const w = world([{ id: 'p1', amount: 200 }, { id: 'p2', amount: 80, reference: 'chg_2', status: 'PENDING' }]);
  await w.bookings.updateStatus(admin, 'bk', 'CANCELLED', undefined, HALF);
  assert.deepEqual(w.tap.sent.map((s) => [s.chargeId, s.amount]), [['chg_1', 200], ['chg_2', 80]]);
  assert.equal(w.db.tables.booking![0]!.refundedAmount.toFixed(2), '200.00', 'only what was counted as paid');
});

await check('provider down: the booking stays cancelled, the refund is retried later with the same key, once', async () => {
  const w = world([{ id: 'p1', amount: 349 }]);
  w.tap.next = () => { throw new GatewayError('Tap POST /refunds: TimeoutError'); };
  const b = await w.bookings.cancelOwn(customer, 'bk', undefined, FREE);
  assert.equal(b.status, 'CANCELLED');
  assert.equal(b.refunds[0]!.status, 'PENDING');
  assert.equal(w.wallet().length, 0);
  assert.equal(w.notices('cust').length, 1, 'not told it was returned');
  const real = new Date();
  assert.equal(await w.refunds.runDue(real), 0, 'not due yet');
  w.tap.next = (i) => ({ status: 'SUCCEEDED', refundId: `re_${i.key}` });
  assert.equal(await w.refunds.runDue(later(real, 11)), 1);
  assert.equal(await w.refunds.runDue(later(real, 60)), 0);
  assert.equal(w.tap.sent.length, 2);
  assert.equal(w.tap.sent[0]!.key, w.tap.sent[1]!.key);
  assert.equal(w.notices('cust').length, 2);
});

await check('no gateway configured: kept as pending, never lost', async () => {
  const w = world([{ id: 'p1', amount: 349 }], { gateways: false });
  await w.bookings.cancelOwn(customer, 'bk', undefined, FREE);
  assert.equal(w.rows()[0]!.status, 'PENDING');
  assert.match(w.rows()[0]!.lastError, /not configured/);
});

await check('processing at the provider: finished by the webhook or the jobs, told once', async () => {
  const w = world([{ id: 'p1', amount: 349 }]);
  w.tap.next = () => ({ status: 'PENDING', refundId: 're_1' });
  await w.bookings.cancelOwn(customer, 'bk', undefined, FREE);
  await w.refunds.onWebhook('re_1');
  assert.equal(w.rows()[0]!.status, 'PENDING', 'the provider still says pending');
  w.tap.read = { status: 'SUCCEEDED', refundId: 're_1' };
  await Promise.all([w.refunds.onWebhook('re_1'), w.refunds.onWebhook('re_1'), w.refunds.onWebhook('re_unknown')]);
  assert.equal(w.rows()[0]!.status, 'SUCCEEDED');
  assert.equal(w.tap.sent.length, 1);
  assert.equal(w.notices('cust').filter((n) => n.type === 'CUSTOMER_PAYMENT_REFUNDED').length, 1);
});

await check('refused: the team is alerted; retry uses a new key; a finished refund can not be repeated', async () => {
  const w = world([{ id: 'p1', amount: 349 }]);
  w.tap.next = () => ({ status: 'FAILED', refundId: null, reason: 'Tap DECLINED' });
  await w.bookings.cancelOwn(customer, 'bk', undefined, FREE);
  const row = w.rows()[0]!;
  assert.equal(row.status, 'FAILED');
  assert.equal(w.notices('adm').filter((n) => n.type === 'REFUND_NEEDS_ATTENTION').length, 1);
  assert.equal((await new RefundsService(w.db as never).list({})).total.open, 349);
  await assert.rejects(w.refunds.retry(admin, row.id, ['other'] as never), (e) => code(e) === 'BRANCH_SCOPE_FORBIDDEN');
  w.tap.next = (i) => ({ status: 'SUCCEEDED', refundId: `re_${i.key}` });
  assert.deepEqual(await w.refunds.retry(admin, row.id), { status: 'SUCCEEDED' });
  assert.notEqual(w.tap.sent[0]!.key, w.tap.sent[1]!.key);
  await assert.rejects(w.refunds.retry(admin, row.id), (e) => code(e) === 'REFUND_INVALID_STATE');
  await assert.rejects(w.refunds.toWallet(admin, row.id), (e) => code(e) === 'REFUND_INVALID_STATE');
  assert.equal(w.wallet().length, 0);
});

await check('refused, then credited to the wallet: once, next to the cash part, shown once in the report', async () => {
  const w = world([{ id: 'p1', amount: 200 }, { id: 'p2', amount: 100, method: 'CASH', reference: null }]);
  w.tap.next = () => ({ status: 'FAILED', refundId: null, reason: 'x' });
  await w.bookings.cancelOwn(customer, 'bk', undefined, FREE);
  const id = w.rows()[0]!.id;
  assert.deepEqual(await w.refunds.toWallet(admin, id), { status: 'TO_WALLET' });
  await assert.rejects(w.refunds.toWallet(admin, id), (e) => code(e) === 'REFUND_INVALID_STATE');
  await assert.rejects(w.refunds.retry(admin, id), (e) => code(e) === 'REFUND_INVALID_STATE');
  assert.deepEqual(w.wallet().map((r) => r.amount.toFixed(2)), ['100.00', '200.00']);
  const report = await new RefundsService(w.db as never).list({});
  assert.equal(report.items.length, 2);
  assert.deepEqual([report.total.amount, report.total.wallet, report.total.open, report.total.fees], [300, 300, 0, 0]);
});

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const input: RefundInput = { chargeId: 'chg_1', amount: 100.5, key: 'k-1', webhookUrl: 'https://api.test/hook' };

await check('Tap: request body, statuses, refusal (4xx) versus unknown outcome (401, 5xx, network)', async () => {
  let sent: any;
  let answer: () => Response = () => reply(200, { id: 're_9', status: 'PENDING' });
  const tap = new TapGateway('sk_test_x', (async (url: string, init: { method: string; body?: string }) => { sent = { url, method: init.method, body: init.body && JSON.parse(init.body) }; return answer(); }) as never);
  assert.deepEqual(await tap.refund(input), { status: 'PENDING', refundId: 're_9' });
  assert.equal(sent.url, 'https://api.tap.company/v2/refunds');
  assert.deepEqual(sent.body, { charge_id: 'chg_1', amount: 100.5, currency: 'SAR', reason: 'requested_by_customer', reference: { merchant: 'k-1', idempotent: 'k-1' }, post: { url: 'https://api.test/hook' } });
  answer = () => reply(200, { id: 're_9', status: 'REFUNDED' });
  assert.equal((await tap.getRefund('re_9')).status, 'SUCCEEDED');
  assert.equal(sent.url, 'https://api.tap.company/v2/refunds/re_9');
  answer = () => reply(200, { id: 're_9', status: 'DECLINED', response: { message: 'Declined' } });
  assert.deepEqual(await tap.refund(input), { status: 'FAILED', refundId: 're_9', reason: 'Tap DECLINED: Declined' });
  answer = () => reply(400, { errors: [{ code: '1', description: 'Amount too high' }] });
  assert.equal((await tap.refund(input)).status, 'FAILED');
  for (const s of [401, 429, 500]) { answer = () => reply(s, {}); await assert.rejects(tap.refund(input), GatewayError); }
  answer = () => { throw new TypeError('fetch failed'); };
  await assert.rejects(tap.refund(input), GatewayError);
});

await check('Tabby: partial refund by reference_id; a lost answer is not sent twice; refusal versus outage', async () => {
  const p: any = { id: TABBY_ID, status: 'CLOSED', amount: '300.00', refunds: [] };
  let posts = 0;
  let mode: 'ok' | 'lost' | 'refuse' | 'down' = 'lost';
  const tabby = new TabbyGateway('sk_test_x', 'code', (async (_url: string, init: { method: string; body?: string }) => {
    if (init.method === 'GET') return reply(200, p);
    posts++;
    if (mode === 'refuse') return reply(400, { error: 'no captures' });
    if (mode === 'down') return reply(503, {});
    const b = JSON.parse(init.body!);
    p.refunds.push({ id: `r${posts}`, amount: b.amount, reference_id: b.reference_id });
    if (mode === 'lost') throw new TypeError('socket');
    return reply(200, p);
  }) as never);
  const i = { ...input, chargeId: TABBY_ID };
  await assert.rejects(tabby.refund(i), GatewayError);
  assert.deepEqual(await tabby.refund(i), { status: 'SUCCEEDED', refundId: 'r1' });
  assert.equal(posts, 1);
  assert.equal(p.refunds[0].amount, '100.50');
  mode = 'refuse';
  assert.equal((await tabby.refund({ ...i, key: 'k-2' })).status, 'FAILED');
  mode = 'down';
  await assert.rejects(tabby.refund({ ...i, key: 'k-2' }), GatewayError);
  mode = 'ok';
  assert.equal((await tabby.refund({ ...i, key: 'k-2' })).status, 'SUCCEEDED');
});

console.log(`\n${passed} gateway refund checks passed`);

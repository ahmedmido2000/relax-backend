/**
 * Tabby on the in-memory FakePrisma with a simulated Tabby API: what is sent, authorized money is captured once,
 * mismatched / declined payments never pay, a link paid another way releases the authorization, refusals have codes.
 *   npx tsx scripts/tabby-payments.test.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AuthUser } from '../src/auth/auth.decorators.js';
import { AuditService } from '../src/audit/audit.service.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { DevGateway } from '../src/payment-links/payment-gateway.js';
import { createTabbyGateway } from '../src/payment-links/payment-links.module.js';
import { PaymentLinksService } from '../src/payment-links/payment-links.service.js';
import { TabbyGateway } from '../src/payment-links/tabby-gateway.js';
import { FakePrisma } from './support/fake-prisma.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
const code = (e: unknown) => (e as { getResponse?: () => { error?: { code?: string } } }).getResponse?.().error?.code;
const D = (n: number) => new Prisma.Decimal(n);
const admin: AuthUser = { id: 'adm', role: 'ADMIN' };
const NOW = new Date('2037-01-01T10:00:00Z');
const config = (extra: Record<string, string> = {}) => ({ get: (k: string) => ({ SITE_BASE_URL: 'http://site.test', PORT: '4000', ...extra } as Record<string, string>)[k] });

class Db extends FakePrisma {
  payment = (this as unknown as { model: (t: string, p: string) => unknown }).model('payment', 'pay');
  giftCardOrder = (this as unknown as { model: (t: string, p: string) => unknown }).model('giftCardOrder', 'gift');
  /** The base fake does not know the orders and gift requests row locks. */
  override async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<any> {
    if (strings.join('').includes('FROM gift_card_orders')) return this.tables.giftCardOrder!.filter((o) => o.id === values[0]);
    return strings.join('').includes('FROM orders') ? this.tables.order!.filter((o) => o.id === values[0]) : super.$queryRaw(strings, ...values);
  }
}

/** The parts of the Tabby API we use, as its documentation describes them. */
class FakeTabby {
  payments = new Map<string, any>();
  sent: any[] = [];
  captureCalls = 0;
  closeCalls = 0;
  failCapture = false;
  reject: string | null = null;
  fetch = (async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    assert.equal(init.headers.authorization, 'Bearer sk_test_x');
    const u = new URL(url);
    assert.equal(u.origin, 'https://api.tabby.sa');
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    const body = init.body ? JSON.parse(init.body) : null;
    if (u.pathname === '/api/v2/checkout') {
      this.sent.push(body);
      if (this.reject) return reply(200, { status: 'rejected', configuration: { available_products: {}, products: { installments: { rejection_reason: this.reject } } } });
      const id = randomUUID();
      this.payments.set(id, { id, status: 'CREATED', amount: body.payment.amount, currency: body.payment.currency, order: body.payment.order, captures: [], refunds: [] });
      return reply(200, { status: 'created', payment: { id }, configuration: { available_products: { installments: [{ web_url: `https://checkout.tabby.sa/?p=${id}` }] } } });
    }
    const [, id, action] = /^\/api\/v2\/payments\/([^/]+)(?:\/(\w+))?$/.exec(u.pathname)!;
    const p = this.payments.get(id!);
    if (!p) return reply(404, {});
    if (action === 'captures') {
      this.captureCalls++;
      if (this.failCapture) return reply(500, {});
      if (p.status !== 'AUTHORIZED') return reply(400, {});
      p.captures.push({ amount: body.amount });
      p.status = 'CLOSED';
    } else if (action === 'close') {
      this.closeCalls++;
      p.status = 'CLOSED';
    }
    return reply(200, p);
  }) as unknown as typeof fetch;
}

async function world() {
  const db = new Db();
  const tabby = new FakeTabby();
  const dev = new DevGateway();
  db.tables.user!.push({ id: 'cust', name: 'عميل اختبار', phone: '+966500000001', email: 'otp.success@tabby.ai', active: true, locale: 'ar', createdAt: new Date('2036-01-01T00:00:00Z') });
  db.tables.booking!.push({
    id: 'bk', customerId: 'cust', branchId: 'br', status: 'CONFIRMED', totalPayable: D(299.5), paidAmount: D(0), paymentStatus: 'UNPAID',
    serviceNameAr: 'مساج', date: new Date('2037-01-05T00:00:00Z'), startTime: '10:00', addressSnapshot: { cityNameAr: 'جدة', neighborhoodNameAr: 'الروضة', details: 'شارع 1' },
  });
  const links = new PaymentLinksService(db as never, new AuditService(db as never), config() as never, dev, undefined, new TabbyGateway('sk_test_x', 'code', tabby.fetch));
  const link = await links.create(admin, { bookingId: 'bk' }, undefined, NOW);
  return { db, tabby, dev, links, link };
}
async function authorize(w: Awaited<ReturnType<typeof world>>) {
  const { redirectUrl } = await w.links.checkout(w.link.token, NOW, 'TABBY');
  const id = new URL(redirectUrl).searchParams.get('p')!;
  w.tabby.payments.get(id).status = 'AUTHORIZED';
  return id;
}

await check('the session: exact amount, this link as reference, buyer details, both methods offered', async () => {
  const w = await world();
  assert.deepEqual((await w.links.publicView(w.link.token, NOW)).methods, ['CARD', 'TABBY']);
  await authorize(w);
  const s = w.tabby.sent[0];
  assert.equal(s.merchant_code, 'code');
  assert.equal(s.payment.amount, '299.50');
  assert.equal(s.payment.currency, 'SAR');
  assert.equal(s.payment.order.items[0].unit_price, '299.50');
  assert.equal(s.payment.order.reference_id, w.link.id);
  assert.equal(s.payment.shipping_address.city, 'جدة');
  assert.equal(s.merchant_urls.success, `http://site.test/pay/${w.link.token}/return`);
  assert.equal(s.merchant_urls.cancel, `http://site.test/pay/${w.link.token}?tabby=cancel`);
});

await check('authorized: captured in full once and recorded once, also when the webhook repeats it', async () => {
  const w = await world();
  const id = await authorize(w);
  assert.equal((await w.links.confirmByToken(w.link.token, id, NOW, 'TABBY')).status, 'PAID');
  await w.links.onTabbyWebhook(id, NOW);
  await w.links.confirmByToken(w.link.token, id, NOW, 'TABBY');
  assert.equal(w.tabby.captureCalls, 1);
  assert.equal(w.db.tables.payment!.length, 1);
  assert.equal(w.db.tables.payment![0]!.reference, id);
  assert.equal(w.db.tables.booking![0]!.paymentStatus, 'PAID');
});

await check('the webhook alone is enough (the customer closed the page)', async () => {
  const w = await world();
  await w.links.onTabbyWebhook(await authorize(w), NOW);
  assert.equal(w.db.tables.booking![0]!.paymentStatus, 'PAID');
});

await check('not finished, rejected, closed without capture, refunded or unknown: never paid, never captured', async () => {
  const w = await world();
  const id = await authorize(w);
  const p = w.tabby.payments.get(id);
  const refuse = () => assert.rejects(w.links.confirmByToken(w.link.token, id, NOW, 'TABBY'), (e) => code(e) === 'PAYMENT_NOT_COMPLETED');
  for (const status of ['CREATED', 'REJECTED', 'EXPIRED', 'CLOSED']) { p.status = status; await refuse(); }
  p.captures = [{ amount: '299.50' }]; p.refunds = [{ amount: '299.50' }];
  await refuse();
  await assert.rejects(w.links.confirmByToken(w.link.token, randomUUID(), NOW, 'TABBY'), (e) => code(e) === 'PAYMENT_NOT_COMPLETED');
  await assert.rejects(w.links.confirmByToken(w.link.token, '../x', NOW, 'TABBY'), (e) => code(e) === 'PAYMENT_NOT_COMPLETED');
  assert.equal(w.tabby.captureCalls, 0);
  assert.equal(w.db.tables.payment!.length, 0);
});

await check('another amount, currency or link is neither captured nor recorded', async () => {
  for (const change of [{ amount: '1.00' }, { currency: 'AED' }, { order: { reference_id: 'other' } }]) {
    const w = await world();
    const id = await authorize(w);
    Object.assign(w.tabby.payments.get(id), change);
    await assert.rejects(w.links.confirmByToken(w.link.token, id, NOW, 'TABBY'), (e) => code(e) === 'PAYMENT_NOT_COMPLETED');
    assert.equal(w.tabby.captureCalls, 0);
    assert.equal(w.db.tables.payment!.length, 0);
  }
});

await check('a failed capture is not recorded as paid; the webhook throws so Tabby retries, and the retry works', async () => {
  const w = await world();
  const id = await authorize(w);
  w.tabby.failCapture = true;
  await assert.rejects(w.links.onTabbyWebhook(id, NOW), (e) => code(e) === 'PAYMENT_GATEWAY_ERROR');
  assert.equal(w.db.tables.payment!.length, 0);
  w.tabby.failCapture = false;
  await w.links.onTabbyWebhook(id, NOW);
  assert.equal(w.db.tables.payment!.length, 1);
});

await check('already paid by card: the Tabby authorization is released, not captured', async () => {
  const w = await world();
  const id = await authorize(w);
  const card = new URL((await w.links.checkout(w.link.token, NOW)).redirectUrl).searchParams.get('charge')!;
  w.dev.finish(card, 'CAPTURED');
  await w.links.confirmByToken(w.link.token, card, NOW);
  await w.links.onTabbyWebhook(id, NOW);
  assert.equal(w.tabby.captureCalls, 0);
  assert.equal(w.tabby.closeCalls, 1);
  assert.equal(w.db.tables.payment!.length, 1);
});

await check('refusals and missing contact details have their own codes', async () => {
  const w = await world();
  for (const [reason, expected] of [['not_available', 'TABBY_REJECTED'], ['order_amount_too_high', 'TABBY_AMOUNT_TOO_HIGH'], ['order_amount_too_low', 'TABBY_AMOUNT_TOO_LOW']] as const) {
    w.tabby.reject = reason;
    await assert.rejects(w.links.checkout(w.link.token, NOW, 'TABBY'), (e) => code(e) === expected);
  }
  w.db.tables.user!.find((u) => u.id === 'cust')!.email = null;
  await assert.rejects(w.links.checkout(w.link.token, NOW, 'TABBY'), (e) => code(e) === 'TABBY_CONTACT_REQUIRED');
});

await check('missing contact details are named, and the ones the payer types fill the gap for this payment only', async () => {
  const w = await world();
  const user = w.db.tables.user!.find((u) => u.id === 'cust')!;
  const missing = (e: unknown) => (e as { details?: { missing?: string[] } }).details?.missing;
  const typed = { email: 'typed@example.com', phone: '0551234567' };
  // The account's own details win over typed ones.
  await w.links.checkout(w.link.token, NOW, 'TABBY', typed);
  assert.equal(w.tabby.sent.at(-1).payment.buyer.email, 'otp.success@tabby.ai');
  user.email = null;
  await assert.rejects(w.links.checkout(w.link.token, NOW, 'TABBY', { phone: typed.phone }), (e) => { assert.deepEqual(missing(e), ['email']); return true; });
  await w.links.checkout(w.link.token, NOW, 'TABBY', { email: typed.email });
  assert.equal(w.tabby.sent.at(-1).payment.buyer.email, typed.email);
  user.phone = null;
  await assert.rejects(w.links.checkout(w.link.token, NOW, 'TABBY'), (e) => { assert.deepEqual(missing(e), ['email', 'phone']); return true; });
  await w.links.checkout(w.link.token, NOW, 'TABBY', typed);
  assert.match(String(w.tabby.sent.at(-1).payment.buyer.phone), /551234567$/);
  assert.equal(user.email, null, 'not saved to the account');
  assert.equal(user.phone, null, 'not saved to the account');
  assert.ok((await w.links.checkout(w.link.token, NOW, 'CARD')).redirectUrl, 'a card needs neither');
});

await check('Tabby stays off without the merchant code or a secret key', async () => {
  const make = (e: Record<string, string>) => createTabbyGateway(config(e) as never);
  assert.equal(make({}), null);
  assert.equal(make({ TABBY_SECRET_KEY: 'sk_test_x' }), null);
  assert.equal(make({ TABBY_SECRET_KEY: 'pk_test_x', TABBY_MERCHANT_CODE: 'c' }), null);
  assert.ok(make({ TABBY_SECRET_KEY: 'sk_test_x', TABBY_MERCHANT_CODE: 'c' }));
});

await check('the customer pays her own order: the whole amount, the same link again, never someone else\'s or a paid order', async () => {
  const w = await world();
  w.db.tables.order = [{ id: 'ord', customerId: 'cust', number: 5, bookings: [{ serviceNameAr: 'مساج', status: 'CONFIRMED' }] }];
  (w.db as unknown as { order: unknown }).order = (w.db as unknown as { model: (t: string, p: string) => unknown }).model('order', 'ord');
  Object.assign(w.db.tables.booking![0]!, { orderId: 'ord', startsAt: new Date('2037-01-05T07:00:00Z') });
  const me: AuthUser = { id: 'cust', role: 'CLIENT' };
  await assert.rejects(w.links.payOwnOrder({ id: 'other', role: 'CLIENT' }, 'ord', 'TABBY', NOW), (e) => code(e) === 'ORDER_NOT_FOUND');
  await w.links.payOwnOrder(me, 'ord', 'CARD', NOW);
  const { redirectUrl } = await w.links.payOwnOrder(me, 'ord', 'TABBY', NOW);
  const own = w.db.tables.paymentLink!.filter((l) => l.orderId === 'ord');
  assert.equal(own.length, 1, 'the pending link is reused');
  assert.equal(w.tabby.sent.at(-1).payment.amount, '299.50');
  const id = new URL(redirectUrl).searchParams.get('p')!;
  w.tabby.payments.get(id).status = 'AUTHORIZED';
  await w.links.onTabbyWebhook(id, NOW);
  assert.equal(w.db.tables.booking![0]!.paymentStatus, 'PAID');
  await assert.rejects(w.links.payOwnOrder(me, 'ord', 'CARD', NOW), (e) => code(e) === 'ORDER_NOTHING_OUTSTANDING');
});

async function giftWorld(extra: Record<string, unknown> = {}) {
  const w = await world();
  w.db.tables.giftCardOrder = [{ id: 'g1', customerId: null, amount: D(300), senderName: 'سعد علي', senderPhone: '+966500000001', senderEmail: 'otp.success@tabby.ai', recipientName: 'منى', status: 'REQUESTED', paidAt: null, paidMethod: null, ...extra }];
  w.db.tables.user!.push({ id: 'adm', role: 'ADMIN', active: true });
  w.db.tables.branch!.push({ id: 'br', active: true, addressAr: 'شارع التحلية', city: { nameAr: 'جدة' }, createdAt: new Date('2036-01-01') });
  const row = () => w.db.tables.giftCardOrder![0]!;
  const authorizeGift = async () => {
    const { redirectUrl } = await w.links.payGiftOrder('g1', 'TABBY', NOW);
    const id = new URL(redirectUrl).searchParams.get('p')!;
    w.tabby.payments.get(id).status = 'AUTHORIZED';
    return id;
  };
  return { ...w, row, authorizeGift };
}

await check('gift card: a guest pays the request\'s own amount once; it is marked paid, admins told, card not issued', async () => {
  const w = await giftWorld();
  const card = await w.links.payGiftOrder('g1', 'CARD', NOW);
  const id = await w.authorizeGift();
  const own = w.db.tables.paymentLink!.filter((l) => l.giftCardOrderId === 'g1');
  assert.equal(own.length, 1, 'the pending link is reused');
  assert.equal(w.tabby.sent.at(-1).payment.amount, '300.00');
  assert.equal(w.tabby.sent.at(-1).payment.order.items[0].category, 'Gift cards');
  const view = await w.links.confirmByToken(String(own[0]!.token), id, NOW, 'TABBY');
  assert.deepEqual([view.kind, view.status, view.customerFirstName, view.date], ['GIFT_CARD', 'PAID', 'سعد', '']);
  await w.links.onTabbyWebhook(id, NOW);
  assert.equal(w.tabby.captureCalls, 1);
  assert.equal(w.row().paidMethod, 'TABBY');
  assert.equal(w.row().status, 'REQUESTED');
  assert.equal(w.db.tables.payment!.length, 0, 'no booking payment');
  assert.equal(w.db.tables.notification!.filter((n) => n.type === 'GIFT_CARD_ORDER_PAID').length, 1);
  await assert.rejects(w.links.payGiftOrder('g1', 'CARD', NOW), (e) => code(e) === 'PAYMENT_LINK_UNAVAILABLE');
  assert.ok(card.redirectUrl);
  const listed = (await w.links.list({}, undefined, NOW)).rows.find((l) => l.giftCardOrderId === 'g1')!;
  assert.equal(listed.customer?.name, 'سعد علي');
});

await check('gift card: unknown, cancelled or issued requests cannot be paid; Tabby needs an email', async () => {
  await assert.rejects((await giftWorld()).links.payGiftOrder('nope', 'CARD', NOW), (e) => code(e) === 'GIFT_CARD_ORDER_NOT_FOUND');
  for (const status of ['CANCELLED', 'ISSUED']) await assert.rejects((await giftWorld({ status })).links.payGiftOrder('g1', 'CARD', NOW), (e) => code(e) === 'PAYMENT_LINK_UNAVAILABLE');
  await assert.rejects((await giftWorld({ senderEmail: null })).links.payGiftOrder('g1', 'TABBY', NOW), (e) => code(e) === 'TABBY_CONTACT_REQUIRED');
});

await check('gift card: another amount never pays; paid after it was cancelled is kept and flagged for review', async () => {
  const w = await giftWorld();
  const id = await w.authorizeGift();
  w.tabby.payments.get(id).amount = '1.00';
  await w.links.onTabbyWebhook(id, NOW);
  assert.equal(w.row().paidAt, null);
  assert.equal(w.tabby.captureCalls, 0);
  w.tabby.payments.get(id).amount = '300.00';
  w.row().status = 'CANCELLED';
  await w.links.onTabbyWebhook(id, NOW);
  assert.ok(w.row().paidAt);
  assert.equal(w.row().status, 'CANCELLED');
  assert.match(String(w.db.tables.notification!.at(-1)!.titleAr), /مراجعة/);
});

console.log(`${passed} checks passed`);

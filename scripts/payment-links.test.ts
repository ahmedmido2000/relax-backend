/**
 * Payment links on the in-memory FakePrisma with the dev gateway: amounts fixed by the server, one pending link per
 * booking, paying records a CONFIRMED ONLINE payment once (idempotent), declined / foreign / tampered charges never
 * pay, expired links refuse, no gateway refuses, and a charge that arrives after the booking was settled stays for review.
 *   npx tsx scripts/payment-links.test.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import type { AuthUser } from '../src/auth/auth.decorators.js';
import { AuditService } from '../src/audit/audit.service.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { DevGateway } from '../src/payment-links/payment-gateway.js';
import { PaymentLinksService } from '../src/payment-links/payment-links.service.js';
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
const config = { get: (k: string) => ({ SITE_BASE_URL: 'http://site.test', PORT: '4000' } as Record<string, string>)[k] };

class Db extends FakePrisma {
  payment = (this as unknown as { model: (t: string, p: string) => unknown }).model('payment', 'pay');
}

function world(gateway: DevGateway | null = new DevGateway()) {
  const db = new Db();
  db.tables.user!.push({ id: 'cust', name: 'نورة العتيبي', phone: '+966500000001', email: null, active: true });
  db.tables.booking!.push({
    id: 'bk', customerId: 'cust', branchId: 'br', status: 'CONFIRMED', totalPayable: D(299), paidAmount: D(0), paymentStatus: 'UNPAID',
    serviceNameAr: 'مساج', date: new Date('2037-01-05T00:00:00Z'), startTime: '10:00',
  });
  const links = new PaymentLinksService(db as never, new AuditService(db as never), config as never, gateway, undefined);
  return { db, links, gateway };
}
async function pay(w: ReturnType<typeof world>, token: string, result: 'CAPTURED' | 'DECLINED') {
  const { redirectUrl } = await w.links.checkout(token, NOW);
  const charge = new URL(redirectUrl).searchParams.get('charge')!;
  w.gateway!.finish(charge, result);
  return charge;
}

await check('create: amount = outstanding by default; a new link cancels the pending one; never more than outstanding', async () => {
  const w = world();
  const a = await w.links.create(admin, { bookingId: 'bk' }, undefined, NOW);
  assert.equal(a.amount, 299);
  assert.equal(a.status, 'PENDING');
  assert.match(a.url, /^http:\/\/site\.test\/pay\/[A-Za-z0-9_-]{16}$/);
  const b = await w.links.create(admin, { bookingId: 'bk', amount: 100, expiresInHours: 2 }, undefined, NOW);
  assert.equal(w.db.tables.paymentLink!.find((l) => l.id === a.id)!.status, 'CANCELLED');
  assert.equal(b.amount, 100);
  await assert.rejects(w.links.create(admin, { bookingId: 'bk', amount: 300 }, undefined, NOW), (e) => code(e) === 'PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING');
});

await check('paying: one CONFIRMED ONLINE payment, booking PAID, link PAID; confirming again changes nothing', async () => {
  const w = world();
  const link = await w.links.create(admin, { bookingId: 'bk' }, undefined, NOW);
  const charge = await pay(w, link.token, 'CAPTURED');
  const view = await w.links.confirmByToken(link.token, charge, NOW);
  assert.equal(view.status, 'PAID');
  await w.links.confirmByToken(link.token, charge, NOW);
  await w.links.onWebhook(charge, NOW);
  const payments = w.db.tables.payment!;
  assert.equal(payments.length, 1);
  assert.equal(payments[0]!.method, 'ONLINE');
  assert.equal(payments[0]!.status, 'CONFIRMED');
  assert.equal(payments[0]!.reference, charge);
  const bk = w.db.tables.booking![0]!;
  assert.equal(bk.paymentStatus, 'PAID');
  assert.ok((bk.paidAmount as Prisma.Decimal).equals(D(299)));
  await assert.rejects(w.links.checkout(link.token, NOW), (e) => code(e) === 'PAYMENT_LINK_UNAVAILABLE');
});

await check('declined, foreign and unknown charges never pay', async () => {
  const w = world();
  const link = await w.links.create(admin, { bookingId: 'bk' }, undefined, NOW);
  const declined = await pay(w, link.token, 'DECLINED');
  await assert.rejects(w.links.confirmByToken(link.token, declined, NOW), (e) => code(e) === 'PAYMENT_NOT_COMPLETED');
  await assert.rejects(w.links.confirmByToken(link.token, 'dev_unknown', NOW), (e) => code(e) === 'PAYMENT_NOT_COMPLETED');
  // A captured charge of another link cannot pay this one.
  w.db.tables.booking!.push({ ...w.db.tables.booking![0]!, id: 'bk2' });
  const other = await w.links.create(admin, { bookingId: 'bk2' }, undefined, NOW);
  const otherCharge = await pay(w, other.token, 'CAPTURED');
  await assert.rejects(w.links.confirmByToken(link.token, otherCharge, NOW), (e) => code(e) === 'PAYMENT_NOT_COMPLETED');
  assert.equal(w.db.tables.paymentLink!.find((l) => l.id === link.id)!.status, 'PENDING');
  assert.equal(w.db.tables.payment!.length, 0);
});

await check('expired link refuses; no gateway refuses to make links', async () => {
  const w = world();
  const link = await w.links.create(admin, { bookingId: 'bk', expiresInHours: 1 }, undefined, NOW);
  const later = new Date(NOW.getTime() + 2 * 3600_000);
  assert.equal((await w.links.publicView(link.token, later)).status, 'EXPIRED');
  await assert.rejects(w.links.checkout(link.token, later), (e) => code(e) === 'PAYMENT_LINK_UNAVAILABLE');
  const none = world(null);
  await assert.rejects(none.links.create(admin, { bookingId: 'bk' }, undefined, NOW), (e) => code(e) === 'PAYMENT_GATEWAY_NOT_CONFIGURED');
});

await check('paid after the booking was settled another way: kept as a PENDING payment for review, booking untouched', async () => {
  const w = world();
  const link = await w.links.create(admin, { bookingId: 'bk' }, undefined, NOW);
  const charge = await pay(w, link.token, 'CAPTURED');
  w.db.tables.payment!.push({ id: 'cash', bookingId: 'bk', status: 'CONFIRMED', amount: D(299), method: 'CASH' });
  await w.links.confirmByToken(link.token, charge, NOW);
  const online = w.db.tables.payment!.find((p) => p.method === 'ONLINE')!;
  assert.equal(online.status, 'PENDING');
  assert.equal(w.db.tables.booking![0]!.paymentStatus, 'UNPAID');
  assert.equal(w.db.tables.paymentLink!.find((l) => l.id === link.id)!.status, 'PAID');
});

console.log(`${passed} checks passed`);

/**
 * F7 gift cards: admin-issued (50-5000 whole SAR, 12-month default expiry), only a code hash stored, full code shown
 * once; redemption in full into the wallet (exactly one CREDIT_GIFT_CARD), generic error for every unusable code,
 * Riyadh-inclusive expiry, cancel/edit of unredeemed cards, rate-limited route, spend via the existing WALLET method.
 *
 * Concurrency here is SIMULATED: transactions run one at a time (like PostgreSQL transactions queued on the card row
 * lock, which is recorded) and unique keys are imitated by the fake. Real PostgreSQL behaviour is NOT exercised.
 *   npm run test:gift-cards  (or npx tsx scripts/gift-cards.test.ts)
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Reflector } from '@nestjs/core';
import { AuditService } from '../src/audit/audit.service.js';
import { IS_PUBLIC_KEY, ROLES_KEY, type AuthUser } from '../src/auth/auth.decorators.js';
import { GIFT_CARD_REDEEM_LIMIT, throttlerOptions } from '../src/common/rate-limit.js';
import { appValidationPipe } from '../src/common/validation.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { addTwelveMonths, generateGiftCardCode, GIFT_CARD_ALPHABET, hashGiftCardCode, normalizeGiftCardCode } from '../src/gift-cards/gift-card-code.js';
import { CreateGiftCardDto, GiftCardsController, MyGiftCardsController, UpdateGiftCardDto } from '../src/gift-cards/gift-cards.controller.js';
import { GiftCardsService } from '../src/gift-cards/gift-cards.service.js';
import { PaymentsService } from '../src/payments/payments.service.js';
import { WalletService } from '../src/wallet/wallet.service.js';
import { FakePrisma } from './support/fake-prisma.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
async function rejects(p: Promise<unknown>, code: string, status?: number): Promise<unknown> {
  let details: unknown;
  await assert.rejects(p, (e: { getResponse?: () => { error?: { code?: string; details?: unknown } }; getStatus?: () => number }) => {
    assert.equal(e.getResponse?.().error?.code, code);
    if (status !== undefined) assert.equal(e.getStatus?.(), status);
    details = e.getResponse?.().error?.details;
    return true;
  });
  return details;
}

type Model = FakePrisma['user'];
class F7Fake extends FakePrisma {
  override booking: Model;
  bookingAddon: Model;
  payment: Model;
  giftCard: Model;
  giftCardOrder: Model;
  locks: string[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  constructor() {
    super();
    const model = (t: string, p: string) => (this as unknown as { model: (t: string, p: string) => Model }).model(t, p);
    Object.assign(this.tables, { booking: [], bookingAddon: [], payment: [], giftCard: [], giftCardOrder: [] });
    this.booking = model('booking', 'bk');
    this.bookingAddon = model('bookingAddon', 'ba');
    this.payment = model('payment', 'pay');
    this.giftCard = model('giftCard', 'gc');
    this.giftCardOrder = model('giftCardOrder', 'go');
  }
  override async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
    const sql = strings.join('?');
    if (/FOR UPDATE/.test(sql)) this.locks.push(`${/gift_cards/.test(sql) ? 'card' : /FROM users/.test(sql) ? 'user' : /FROM bookings/.test(sql) ? 'booking' : 'other'}`);
    if (/FROM gift_cards WHERE code_hash = \?/.test(sql)) return this.tables.giftCard!.filter((c) => c.codeHash === values[0]).map((c) => ({ id: c.id }));
    if (/FROM gift_cards WHERE id = \?/.test(sql)) return this.tables.giftCard!.filter((c) => c.id === values[0]).map((c) => ({ id: c.id }));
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
const admin: AuthUser = { id: 'adm', role: 'ADMIN' };
const alice: AuthUser = { id: 'cust-alice', role: 'CLIENT' };
const bob: AuthUser = { id: 'cust-bob', role: 'CLIENT' };
const NOW = new Date('2026-11-24T22:30:00Z'); // 01:30 on 25 Nov in Riyadh

function world() {
  const db = new F7Fake();
  db.tables.user!.push({ id: 'cust-alice', role: 'CLIENT', name: 'نورة' }, { id: 'cust-bob', role: 'CLIENT', name: 'سارة' }, { id: 'adm', role: 'ADMIN', name: 'مديرة' });
  db.tables.loyaltySettings!.push({ id: 'default', pointsPerSar: D(1), pointValueSar: D(0.05), minRedeemPoints: 100, updatedByUserId: null, updatedAt: NOW });
  const audit = new AuditService(db as never);
  const wallet = new WalletService(db as never, audit);
  const cards = new GiftCardsService(db as never, audit, wallet);
  const payments = new PaymentsService(db as never, audit);
  const issue = (amount = 200, extra: Record<string, unknown> = {}) => cards.create(admin, { amount, ...extra }, NOW);
  const counts = () => ({ wallet: db.tables.walletTransaction!.length, redeemed: db.tables.giftCard!.filter((c) => c.redeemedAt).length });
  return { db, wallet, cards, payments, issue, counts };
}

await check('codes: 16 characters from an unambiguous alphabet, grouped by 4, random; normalization; SHA-256; 12-month default', () => {
  const codes = new Set(Array.from({ length: 300 }, () => generateGiftCardCode()));
  assert.equal(codes.size, 300, 'no collisions in 300 codes');
  for (const c of codes) {
    assert.match(c, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    for (const ch of c.replace(/-/g, '')) assert.ok(GIFT_CARD_ALPHABET.includes(ch));
  }
  assert.equal(normalizeGiftCardCode(' k7q2 m9xa-p4tb-h8rd '), 'K7Q2M9XAP4TBH8RD');
  for (const bad of ['', 'K7Q2-M9XA', 'K7Q2-M9XA-P4TB-H8RD-X', 'O7Q2-M9XA-P4TB-H8RD', '17Q2-M9XA-P4TB-H8RD', 'K7Q2-M9XA-P4TB-H8R!']) {
    assert.equal(normalizeGiftCardCode(bad), null, bad);
  }
  assert.match(hashGiftCardCode('K7Q2M9XAP4TBH8RD'), /^[0-9a-f]{64}$/);
  assert.equal(hashGiftCardCode('K7Q2M9XAP4TBH8RD'), hashGiftCardCode('K7Q2M9XAP4TBH8RD'));
  assert.equal(addTwelveMonths('2026-11-25'), '2027-11-25');
  assert.equal(addTwelveMonths('2028-02-29'), '2029-02-28');
});

await check('create: whole SAR 50-5000, default expiry 12 months (Riyadh), only hash + last 4 stored, full code returned once, audited without the code', async () => {
  const v = (body: Record<string, unknown>) => appValidationPipe.transform(body, { type: 'body', metatype: CreateGiftCardDto });
  for (const bad of [{ amount: 49 }, { amount: 5001 }, { amount: 50.5 }, { amount: '100' }, {}, { amount: 100, expiresOn: '2027-1-1' }, { amount: 100, code: 'X' }]) {
    await assert.rejects(Promise.resolve().then(() => v(bad)), JSON.stringify(bad));
  }
  assert.equal(((await v({ amount: 50 })) as CreateGiftCardDto).amount, 50);
  assert.equal(((await v({ amount: 5000 })) as CreateGiftCardDto).amount, 5000);
  const w = world();
  const created = await w.issue(200, { note: ' هدية عيد ' });
  assert.match(created.code, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  assert.deepEqual([created.amount, created.expiresOn, created.status, created.note, created.codeLast4], [200, '2027-11-25', 'ACTIVE', 'هدية عيد', created.code.slice(-4)]);
  const row = w.db.tables.giftCard![0]!;
  assert.equal(row.codeHash, hashGiftCardCode(normalizeGiftCardCode(created.code)!));
  const stored = JSON.stringify(w.db.tables.giftCard) + JSON.stringify(w.db.tables.auditLog);
  assert.ok(!stored.includes(created.code) && !stored.includes(created.code.replace(/-/g, '')), 'full code never stored or audited');
  assert.ok(!JSON.stringify(w.db.tables.auditLog).includes(row.codeHash), 'hash not in the audit log');
  assert.equal(w.db.tables.auditLog![0]!.action, 'GIFT_CARD_CREATED');
  w.db.tables.giftCardOrder!.push({ id: 'go1', giftCardId: row.id, senderName: 'سعد', senderPhone: '+966500000001', recipientName: 'منى', recipientPhone: '+966500000002' });
  const { rows: listed, total } = await w.cards.list({}, NOW);
  assert.equal(total, 1);
  assert.deepEqual([listed[0]!.sender?.name, listed[0]!.recipient?.name], ['سعد', 'منى']);
  for (const [q, n] of [['منى', 1], ['0500000001', 1], [String(row.codeLast4).toLowerCase(), 1], ['لا أحد', 0]] as const) assert.equal((await w.cards.list({ q }, NOW)).total, n, `search ${q}`);
  assert.ok(!('code' in listed[0]!) && !JSON.stringify(listed).includes(row.codeHash), 'list shows last 4 only');
  await rejects(w.cards.create(admin, { amount: 100, expiresOn: '2026-11-24' }, NOW), 'INVALID_DATE_RANGE', 400);
  assert.equal((await w.cards.create(admin, { amount: 100, expiresOn: '2026-11-25' }, NOW)).expiresOn, '2026-11-25', 'today is allowed');
});

await check('redeem: full amount credited once to the wallet; card marked redeemed by the customer; lock order card -> customer; audited', async () => {
  const w = world();
  const created = await w.issue(250);
  w.db.locks.length = 0;
  const res = await w.cards.redeem(alice, `  ${created.code.toLowerCase().replace(/-/g, ' ')} `, NOW);
  assert.deepEqual([res.creditedAmount, res.balance], [250, 250]);
  assert.deepEqual(res.entries.map((e) => [e.type, e.amount]), [['CREDIT_GIFT_CARD', 250]]);
  const credit = w.db.tables.walletTransaction![0]!;
  assert.deepEqual([credit.customerId, credit.giftCardId, credit.createdByUserId], ['cust-alice', created.id, 'cust-alice']);
  const card = w.db.tables.giftCard![0]!;
  assert.deepEqual([card.redeemedByUserId, card.redeemedAt?.toISOString()], ['cust-alice', NOW.toISOString()]);
  assert.deepEqual(w.db.locks, ['card', 'user']);
  const a = w.db.tables.auditLog!.find((x) => x.action === 'GIFT_CARD_REDEEMED')!;
  assert.deepEqual([a.entityType, a.entityId, a.actorUserId, a.after], ['GIFT_CARD', created.id, 'cust-alice', { customerId: 'cust-alice', amount: 250, codeLast4: created.codeLast4 }]);
  assert.equal((await w.cards.list({ status: 'REDEEMED' }, NOW)).rows[0]!.status, 'REDEEMED');
});

await check('one generic error (400 GIFT_CARD_INVALID, no details) for unknown, malformed, expired, cancelled and already-redeemed codes', async () => {
  const w = world();
  const used = await w.issue(100);
  await w.cards.redeem(alice, used.code, NOW);
  const cancelled = await w.issue(100);
  await w.cards.cancel(admin, cancelled.id, NOW);
  const expired = await w.issue(100);
  w.db.tables.giftCard!.find((c) => c.id === expired.id)!.expiresOn = new Date('2026-11-24T00:00:00Z');
  const before = w.counts();
  const details = [];
  for (const code of ['ABCD-EFGH-JKMN-PQRS', 'not-a-code', used.code, cancelled.code, expired.code]) {
    details.push(await rejects(w.cards.redeem(bob, code, NOW), 'GIFT_CARD_INVALID', 400));
  }
  assert.ok(details.every((d) => d === undefined), 'identical answers, nothing revealing which case');
  assert.deepEqual(w.counts(), before, 'nothing written');
});

await check('expiry: inclusive of the expiry date in Riyadh time', async () => {
  const w = world();
  const last = await w.cards.create(admin, { amount: 60, expiresOn: '2026-11-25' }, NOW);
  assert.equal((await w.cards.redeem(alice, last.code, new Date('2026-11-25T20:59:59Z'))).creditedAmount, 60, '23:59:59 Riyadh on the last day');
  const late = await w.cards.create(admin, { amount: 60, expiresOn: '2026-11-25' }, NOW);
  await rejects(w.cards.redeem(alice, late.code, new Date('2026-11-25T21:00:00Z')), 'GIFT_CARD_INVALID', 400);
  assert.equal((await w.cards.list({ status: 'EXPIRED' }, new Date('2026-11-25T21:00:00Z'))).rows.length, 1);
});

await check('concurrency (simulated serialization): parallel redemptions of one card -> exactly one wallet credit; unique gift_card_id', async () => {
  const w = world();
  const created = await w.issue(300);
  const results = await Promise.allSettled([w.cards.redeem(alice, created.code, NOW), w.cards.redeem(bob, created.code, NOW), w.cards.redeem(alice, created.code, NOW)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(w.db.tables.walletTransaction!.length, 1);
  assert.equal(w.db.locks.filter((l) => l === 'card').length, 3, 'every attempt locked the card row');
  const winner = w.db.tables.giftCard![0]!.redeemedByUserId;
  assert.equal((await w.wallet.summary(winner)).balance, 300, 'the first successful redeemer owns it');
  await assert.rejects(w.db.walletTransaction.create({ data: { customerId: 'cust-bob', type: 'CREDIT_GIFT_CARD', amount: D(300), giftCardId: created.id, createdByUserId: 'cust-bob' } }), /unique/);
});

await check('atomic: if the wallet credit or audit fails, the card stays unredeemed and no wallet row exists', async () => {
  const w = world();
  const created = await w.issue(150);
  const real = w.db.auditLog.create;
  w.db.auditLog.create = async (a: { data: { action: string } }) => {
    if (a.data.action === 'GIFT_CARD_REDEEMED') throw new Error('audit failed');
    return real(a as never);
  };
  await assert.rejects(w.cards.redeem(alice, created.code, NOW), /audit failed/);
  assert.deepEqual(w.counts(), { wallet: 0, redeemed: 0 });
  w.db.auditLog.create = real;
  assert.equal((await w.cards.redeem(alice, created.code, NOW)).creditedAmount, 150, 'still redeemable afterwards');
});

await check('admin: edit expiry/note and cancel unredeemed cards (audited); redeemed or cancelled cards are not editable; 404', async () => {
  const w = world();
  const c = await w.issue(100);
  const edited = await w.cards.update(admin, c.id, { expiresOn: '2027-12-31', note: 'لعميلة مميزة' }, NOW);
  assert.deepEqual([edited.expiresOn, edited.note], ['2027-12-31', 'لعميلة مميزة']);
  await rejects(w.cards.update(admin, c.id, { expiresOn: '2026-11-01' }, NOW), 'INVALID_DATE_RANGE', 400);
  const cancelled = await w.cards.cancel(admin, c.id, NOW);
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(cancelled.cancelledAt, NOW.toISOString());
  await rejects(w.cards.cancel(admin, c.id, NOW), 'GIFT_CARD_NOT_EDITABLE', 409);
  await rejects(w.cards.update(admin, c.id, { note: 'x' }, NOW), 'GIFT_CARD_NOT_EDITABLE', 409);
  const r = await w.issue(100);
  await w.cards.redeem(alice, r.code, NOW);
  await rejects(w.cards.cancel(admin, r.id, NOW), 'GIFT_CARD_NOT_EDITABLE', 409);
  await rejects(w.cards.update(admin, 'missing', { note: 'x' }, NOW), 'GIFT_CARD_NOT_FOUND', 404);
  assert.deepEqual(w.db.tables.auditLog!.filter((a) => a.action.startsWith('GIFT_CARD_')).map((a) => a.action),
    ['GIFT_CARD_CREATED', 'GIFT_CARD_UPDATED', 'GIFT_CARD_CANCELLED', 'GIFT_CARD_CREATED', 'GIFT_CARD_REDEEMED']);
  const v = (body: Record<string, unknown>) => appValidationPipe.transform(body, { type: 'body', metatype: UpdateGiftCardDto });
  await assert.rejects(Promise.resolve().then(() => v({ amount: 500 })), 'amount cannot be edited');
});

await check('spend: gift-card wallet money pays via the existing WALLET method and still earns loyalty points', async () => {
  const w = world();
  w.db.tables.booking!.push({
    id: 'bk-1', customerId: 'cust-alice', branchId: 'br', serviceId: 'srv', staffId: 'st-a', date: new Date('2026-12-01T00:00:00Z'),
    startTime: '10:00', endTime: '11:00', startsAt: new Date('2026-12-01T07:00:00Z'), endsAt: new Date('2026-12-01T08:00:00Z'),
    durationMinutes: 60, status: 'COMPLETED', serviceNameAr: 'مساج', servicePrice: D(375.5), discountableAmount: D(375.5),
    discountAmount: D(0), discountSource: null, discountReference: null, deliveryFee: D(25), vatRate: D(0.15), vatAmount: D(52.24),
    totalPayable: D(400.5), pricingBreakdown: {}, customerNotes: null, cancelledAt: null, cancelledByUserId: null,
    cancellationReason: null, cancellationFeePercent: null, paidAmount: D(0), paymentStatus: 'UNPAID', createdAt: NOW, updatedAt: NOW,
  });
  const c1 = await w.issue(400);
  const c2 = await w.issue(50);
  await w.cards.redeem(alice, c1.code, NOW);
  await w.cards.redeem(alice, c2.code, NOW);
  const p = await w.payments.submit(alice, 'bk-1', { method: 'WALLET', amount: 400.5 } as never, NOW);
  assert.equal(p.status, 'CONFIRMED');
  assert.equal((await w.wallet.summary('cust-alice')).balance, 49.5);
  assert.equal(w.db.tables.loyaltyTransaction!.find((r) => r.bookingId === 'bk-1')!.points, 326, 'wallet (gift card) payments earn');
});

await check('routes: admin gift cards ADMIN-only; redemption CLIENT-only and rate-limited (5 / minute per IP); none public', () => {
  const r = new Reflector();
  const roles = (cls: { prototype: object }, h: string) => r.getAllAndOverride(ROLES_KEY, [(cls.prototype as unknown as Record<string, () => void>)[h]!, cls as never]);
  assert.equal(Reflect.getMetadata('path', GiftCardsController), 'gift-cards');
  for (const h of ['list', 'create', 'update', 'cancel']) assert.deepEqual(roles(GiftCardsController, h), ['ADMIN'], h);
  assert.equal(Reflect.getMetadata('path', MyGiftCardsController), 'me/gift-cards');
  assert.deepEqual(roles(MyGiftCardsController, 'redeem'), ['CLIENT']);
  for (const [cls, h] of [[GiftCardsController, 'list'], [GiftCardsController, 'create'], [MyGiftCardsController, 'redeem']] as const) {
    assert.ok(!r.getAllAndOverride(IS_PUBLIC_KEY, [(cls.prototype as unknown as Record<string, () => void>)[h]!, cls as never]));
  }
  assert.ok(!Object.getOwnPropertyNames(GiftCardsController.prototype).includes('delete'), 'no delete');
  const throttler = (throttlerOptions as { throttlers: { name: string; ttl: number; limit: number; skipIf: (ctx: unknown) => boolean }[] }).throttlers.find((t) => t.name === 'giftCard')!;
  assert.deepEqual([throttler.ttl, throttler.limit], [GIFT_CARD_REDEEM_LIMIT.ttl, 5]);
  const ctx = (handler: unknown) => ({ getHandler: () => handler });
  assert.equal(throttler.skipIf(ctx(MyGiftCardsController.prototype.redeem)), false, 'applies to redemption');
  assert.equal(throttler.skipIf(ctx(GiftCardsController.prototype.list)), true, 'not to other routes');
});

console.log(`\n${passed} checks passed`);

// Refund on cancellation: what was paid minus the cancellation fee goes back to the wallet, once per booking.
import assert from 'node:assert/strict';
import { Prisma } from '../src/generated/prisma/client.js';
import { refundAmount, refundCancelledBooking } from '../src/bookings/refund.js';
import { customerCancellationFeePercent } from '../src/bookings/booking-rules.js';
import { isAcceptableCustomerPassword, isAcceptablePassword } from '../src/auth/password-policy.js';

let failed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try { await fn(); console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}`); console.error(e); }
}
const D = (n: number | string) => new Prisma.Decimal(n);

await check('refundAmount: 0% / 50% / 100% fee, halalas rounding, nothing paid', () => {
  assert.equal(refundAmount(D(349), 0).toFixed(2), '349.00');
  assert.equal(refundAmount(D(349), 50).toFixed(2), '174.50');
  assert.equal(refundAmount(D('100.01'), 50).toFixed(2), '50.01');
  assert.equal(refundAmount(D(349), 100).toFixed(2), '0.00');
  assert.equal(refundAmount(D(0), 0).toFixed(2), '0.00');
});

await check('fee policy windows: >=12 h free, 3-12 h 50%, <3 h 100%, started -> cannot cancel', () => {
  const now = new Date('2026-12-20T10:00:00Z');
  const at = (h: number) => new Date(now.getTime() + h * 3_600_000);
  assert.equal(customerCancellationFeePercent(at(24), now), 0);
  assert.equal(customerCancellationFeePercent(at(5), now), 50);
  assert.equal(customerCancellationFeePercent(at(1), now), 100);
  assert.equal(customerCancellationFeePercent(at(-1), now), null);
});

function fakeTx(paid: number, sessionPaid = 0) {
  const packs = [{ id: 'pk-1', sessionsUsed: sessionPaid > 0 ? 1 : 0 }];
  const uses = sessionPaid > 0 ? [{ id: 'use-1', packId: 'pk-1', bookingId: 'bk-1', reversedAt: null as Date | null }] : [];
  const wallet: Record<string, unknown>[] = [];
  const booking = { id: 'bk-1', customerId: 'cust-1', paidAmount: D(paid), refundedAmount: null as Prisma.Decimal | null };
  const audits: Record<string, unknown>[] = [];
  const tx = {
    booking: {
      findUnique: async () => booking,
      update: async ({ data }: { data: { refundedAmount: Prisma.Decimal } }) => Object.assign(booking, data),
    },
    payment: {
      findMany: async ({ where }: { where: { method: string } }) => (where.method === 'SESSION_PACK' && sessionPaid > 0 ? [{ amount: D(sessionPaid) }] : []),
    },
    sessionPackUse: {
      findMany: async () => uses.filter((u) => u.reversedAt === null),
      update: async ({ where, data }: { where: { id: string }; data: { reversedAt: Date } }) => Object.assign(uses.find((u) => u.id === where.id)!, data),
    },
    sessionPack: {
      update: async ({ where }: { where: { id: string } }) => { const pk = packs.find((x) => x.id === where.id)!; pk.sessionsUsed--; return pk; },
    },
    walletTransaction: {
      findUnique: async ({ where }: { where: { bookingId: string } }) => wallet.find((w) => w.bookingId === where.bookingId) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => { wallet.push(data); return data; },
    },
  } as unknown as Prisma.TransactionClient;
  const audit = { record: async (_tx: unknown, a: Record<string, unknown>) => { audits.push(a); } } as never;
  return { tx, audit, wallet, booking, audits, packs, uses };
}

await check('refundCancelledBooking: a prepaid session goes back to its pack; only the money part is refunded (minus the fee)', async () => {
  const w = fakeTx(500, 300); // 300 paid with a session, 200 in cash
  const { wallet: refunded } = await refundCancelledBooking(w.tx, w.audit, 'bk-1', 50, 'cust-1');
  assert.equal(refunded.toFixed(2), '100.00', '50% of the 200 cash part');
  assert.equal(w.packs[0]!.sessionsUsed, 0, 'session restored');
  assert.ok(w.uses[0]!.reversedAt instanceof Date);
  assert.equal(w.audits.filter((a) => a.action === 'SESSION_RESTORED').length, 1);
  const all = fakeTx(300, 300); // fully paid by a session, 100% fee: nothing to the wallet, the session still comes back
  assert.equal((await refundCancelledBooking(all.tx, all.audit, 'bk-1', 100, 'cust-1')).wallet.toFixed(2), '0.00');
  assert.equal(all.wallet.length, 0);
  assert.equal(all.packs[0]!.sessionsUsed, 0);
});

await check('refundCancelledBooking: credits the wallet once, records the amount and an audit row', async () => {
  const w = fakeTx(349);
  const { wallet: first } = await refundCancelledBooking(w.tx, w.audit, 'bk-1', 50, 'cust-1');
  assert.equal(first.toFixed(2), '174.50');
  assert.equal(w.wallet.length, 1);
  assert.equal(w.wallet[0]!.type, 'CREDIT_REFUND');
  assert.equal((w.wallet[0]!.amount as Prisma.Decimal).toFixed(2), '174.50');
  assert.equal(w.booking.refundedAmount?.toFixed(2), '174.50');
  assert.equal(w.audits[0]!.action, 'BOOKING_REFUNDED_TO_WALLET');
  const { wallet: again } = await refundCancelledBooking(w.tx, w.audit, 'bk-1', 50, 'cust-1');
  assert.equal(again.toFixed(2), '0.00');
  assert.equal(w.wallet.length, 1, 'a booking is refunded at most once');
});

await check('refundCancelledBooking: nothing paid or a 100% fee writes nothing', async () => {
  const unpaid = fakeTx(0);
  assert.equal((await refundCancelledBooking(unpaid.tx, unpaid.audit, 'bk-1', 0, null)).wallet.toFixed(2), '0.00');
  assert.equal(unpaid.wallet.length, 0);
  const late = fakeTx(349);
  assert.equal((await refundCancelledBooking(late.tx, late.audit, 'bk-1', 100, 'cust-1')).wallet.toFixed(2), '0.00');
  assert.equal(late.wallet.length, 0);
});

await check('passwords: customers 6+ any characters; dashboard accounts keep the strong rule', () => {
  for (const p of ['123456', 'فهد الطيب', 'بطل123123', 'صالح 123']) assert.ok(isAcceptableCustomerPassword(p), p);
  for (const p of ['12345', '     1', '']) assert.ok(!isAcceptableCustomerPassword(p), p);
  assert.ok(!isAcceptablePassword('123456'));
  assert.ok(isAcceptablePassword('Temp-Pass-2026'));
});

if (failed) { console.error(`${failed} failed`); process.exit(1); }

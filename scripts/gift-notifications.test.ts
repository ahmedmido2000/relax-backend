/**
 * Gift card notices: the recipient (matched by mobile) gets the full code; the buyer gets the last 4 only (in-app and
 * email); turned-off events send nothing; an unregistered recipient is reported as not reached.
 *   npx tsx scripts/gift-notifications.test.ts
 */
import assert from 'node:assert/strict';
import { GiftNotifier, type IssuedGift } from '../src/notifications/gift-notifier.service.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void>) { await fn(); passed++; console.log(`  ok  ${name}`); }

const users = [
  { id: 'buyer', role: 'CLIENT', active: true, email: 'b@example.test', emailVerifiedAt: new Date(), locale: 'ar', phone: '+966500000001' },
  { id: 'rcpt', role: 'CLIENT', active: true, email: null, emailVerifiedAt: null, locale: 'ar', phone: '+966500000002' },
];
const db = { user: { findUnique: async ({ where }: { where: { id?: string; phone?: string } }) => users.find((u) => (where.id ? u.id === where.id : u.phone === where.phone)) ?? null } };
const gift: IssuedGift = {
  orderId: 'o1', customerId: 'buyer', senderName: 'سارة', senderEmail: null, senderPhone: '+966500000001', recipientName: 'منى', recipientPhone: '+966500000002',
  message: 'كل سنة وانتي طيبة', amount: 300, code: 'RLX-ABCD-EFGH-1234', codeLast4: '1234', expiresOn: '2027-12-17',
};
function setup(enabled = true, whatsapp?: { sent: { to: string | null | undefined; text: string }[] }) {
  const notices: { userId: string; bodyAr: string; type: string }[] = [];
  const mails: { to: string; lines: string[] }[] = [];
  const n = new GiftNotifier(
    db as never,
    { notify: async (_db: unknown, userId: string, m: { bodyAr: string; type: string }) => void notices.push({ userId, ...m }) } as never,
    { configured: true, send: async () => {}, sendNotification: async (m: { to: string; lines: string[] }) => void mails.push(m) } as never,
    { effective: async () => ({ enabled, whatsappEnabled: true, reminderMinutes: 60 }) } as never,
    whatsapp ? ({ enqueue: (to: string | null | undefined, text: string) => (whatsapp.sent.push({ to, text }), true) } as never) : undefined,
  );
  return { n, notices, mails };
}

await check('recipient gets the full code; buyer gets the last 4 only, in-app and by email', async () => {
  const { n, notices, mails } = setup();
  const r = await n.issued(gift);
  assert.deepEqual(r, { buyerNotified: true, recipientNotified: true });
  const toRcpt = notices.find((x) => x.userId === 'rcpt')!;
  assert.match(toRcpt.bodyAr, /RLX-ABCD-EFGH-1234/);
  assert.match(toRcpt.bodyAr, /كل سنة وانتي طيبة/);
  const toBuyer = notices.find((x) => x.userId === 'buyer')!;
  assert.doesNotMatch(toBuyer.bodyAr, /RLX-ABCD/);
  assert.match(toBuyer.bodyAr, /1234/);
  assert.equal(mails.length, 1);
  assert.equal(mails[0]!.to, 'b@example.test');
  assert.doesNotMatch(mails[0]!.lines.join(' '), /RLX-ABCD/);
});

await check('unregistered recipient is reported as not reached', async () => {
  const { n, notices } = setup();
  const r = await n.issued({ ...gift, recipientPhone: '+966599999999' });
  assert.equal(r.recipientNotified, false);
  assert.equal(notices.filter((x) => x.userId === 'rcpt').length, 0);
});

await check('WhatsApp linked: an unregistered recipient still gets the code; the buyer gets the last 4 only', async () => {
  const wa = { sent: [] as { to: string | null | undefined; text: string }[] };
  const { n } = setup(true, wa);
  const r = await n.issued({ ...gift, recipientPhone: '+966599999999' });
  assert.equal(r.recipientNotified, true);
  const toRcpt = wa.sent.find((m) => m.to === '+966599999999')!;
  assert.match(toRcpt.text, /RLX-ABCD-EFGH-1234/);
  const toBuyer = wa.sent.find((m) => m.to === '+966500000001')!;
  assert.doesNotMatch(toBuyer.text, /RLX-ABCD/);
  assert.match(toBuyer.text, /1234/);
});

await check('events turned off send nothing', async () => {
  const { n, notices, mails } = setup(false);
  const r = await n.issued(gift);
  assert.deepEqual(r, { buyerNotified: false, recipientNotified: false });
  assert.equal(notices.length + mails.length, 0);
});

console.log(`\n${passed} checks passed`);

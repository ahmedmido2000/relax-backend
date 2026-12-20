/**
 * Dashboard notification settings: an event turned off sends nothing; custom text replaces the built-in text with
 * placeholders filled; empty parts fall back to the built-in text.
 *   npx tsx scripts/notification-templates.test.ts
 */
import assert from 'node:assert/strict';
import { CustomerNotifier, customerMessage, type CustomerEvent } from '../src/notifications/customer-notifier.service.js';
import { DEFAULT_TEMPLATES, TEMPLATE_EVENTS, fillTemplate } from '../src/notifications/notification-templates.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

const event: CustomerEvent = { kind: 'BOOKING_CONFIRMED', customerId: 'c1', bookingId: 'b1', serviceNameAr: 'مساج', date: '2026-12-20', startTime: '18:00' };
const db = { booking: { findUnique: async () => null } };

await check('built-in text is unchanged when nothing is customized', () => {
  assert.deepEqual(customerMessage(event), { titleAr: 'تم تأكيد حجزك', bodyAr: 'تم تأكيد حجزك: مساج يوم 2026-12-20 الساعة 18:00.' });
  assert.match(customerMessage({ ...event, kind: 'BOOKING_CANCELLED', feePercent: 50 }).bodyAr, /رسوم الإلغاء 50%/);
});

await check('custom text fills placeholders; an empty part keeps the built-in one', () => {
  const m = customerMessage(event, { titleAr: null, bodyAr: 'أهلاً! موعدك {date} {time} لخدمة {service}' });
  assert.equal(m.titleAr, 'تم تأكيد حجزك');
  assert.equal(m.bodyAr, 'أهلاً! موعدك 2026-12-20 18:00 لخدمة مساج');
  assert.equal(fillTemplate('{unknown} {time}', { time: '9' }), '{unknown} 9');
});

await check('an event turned off records and emails nothing', async () => {
  const written: unknown[] = [];
  const mails: unknown[] = [];
  const notifier = new CustomerNotifier(
    db as never,
    { notify: async (...a: unknown[]) => void written.push(a) } as never,
    { configured: true, send: async () => {}, sendNotification: async (m: unknown) => void mails.push(m) } as never,
    { effective: async () => ({ enabled: false, reminderMinutes: 60 }) } as never,
  );
  await notifier.record(db as never, event);
  await notifier.email(event);
  assert.equal(written.length, 0);
  assert.equal(mails.length, 0);
});

await check('an event turned on with custom text writes that text', async () => {
  const written: { titleAr: string; bodyAr: string }[] = [];
  const notifier = new CustomerNotifier(
    db as never,
    { notify: async (_db: unknown, _id: unknown, n: { titleAr: string; bodyAr: string }) => void written.push(n) } as never,
    { configured: false, send: async () => {} } as never,
    { effective: async () => ({ enabled: true, titleAr: 'حجزك اتأكد', reminderMinutes: 60 }) } as never,
  );
  await notifier.record(db as never, event);
  assert.equal(written[0]!.titleAr, 'حجزك اتأكد');
  assert.equal(written[0]!.bodyAr, 'تم تأكيد حجزك: مساج يوم 2026-12-20 الساعة 18:00.');
});

await check('session completed: the message carries a direct link to rate the booking', () => {
  const m = customerMessage({ ...event, kind: 'BOOKING_COMPLETED', bookingId: 'bk-42' });
  assert.match(m.bodyAr, /\/client\/bookings\?review=bk-42/); // the completion notice opens the rating prompt
});

await check('every dashboard event has built-in Arabic and English text', () => {
  for (const e of TEMPLATE_EVENTS) {
    const d = DEFAULT_TEMPLATES[e.key];
    assert.ok(d.titleAr && d.bodyAr && d.titleEn && d.bodyEn, e.key);
  }
});

console.log(`\n${passed} checks passed`);

// End-to-end checks of the dashboard backend (local dev only, against a running API).
// Usage: npm run test:dashboard   (needs MAIL_PROVIDER=dev-outbox, SEED_ADMIN_EMAIL/SEED_ADMIN_PASSWORD, a seeded DB)
// Creates its own customers and bookings and cancels the bookings at the end; prints no secrets.
import pg from 'pg';

const API = process.env.API_URL ?? 'http://localhost:4000/api/v1';
const results = [];
const ok = (name, pass, info = '') => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`);
};
function session() {
  let cookie = '';
  return async (method, path, body) => {
    const r = await fetch(API + path, {
      method,
      headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', 'X-Relax-CSRF': '1', ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const sc = r.headers.getSetCookie?.() ?? [];
    if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
    let data = null;
    try { data = await r.json(); } catch {}
    return { status: r.status, data };
  };
}
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
await db.query('DELETE FROM rate_limit_hits');

const stamp = Date.now();
const anon = session();
const admin = session();
ok('admin login', (await admin('POST', '/auth/login', { email: process.env.SEED_ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD })).status < 300);
const cust = session();
const email = `e2e.dash.${stamp}@example.test`;
const password = `Dash-${stamp}-pw1`;
await cust('POST', '/auth/register', { name: 'عميلة لوحة', email, password });
await cust('POST', '/auth/verify-email', { token: (await cust('GET', `/dev/outbox/latest?to=${encodeURIComponent(email)}`)).data?.token });
ok('customer login', (await cust('POST', '/auth/login', { email, password })).status < 300);
const me = (await cust('GET', '/auth/me')).data;
const customerId = me?.user?.id ?? me?.id;

const services = (await anon('GET', '/services')).data ?? [];
const branches = (await admin('GET', '/branches')).data ?? [];
const branch = branches.find((b) => b.active) ?? branches[0];
const staff = ((await admin('GET', `/staff?branchId=${branch.id}`)).data ?? []).filter((s) => s.active);
const svc = services.find((s) => staff.filter((x) => x.serviceIds.includes(s.id)).length >= 2) ?? services[0];
const performers = staff.filter((x) => x.serviceIds.includes(svc.id));

// A day and a start where at least two specialists are free.
let date = null; let slot = null;
for (let d = 3; d <= 30 && !slot; d++) {
  date = new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
  const s = await anon('GET', `/availability/slots?serviceId=${svc.id}&branchId=${branch.id}&date=${date}`);
  slot = s.data?.slots?.find((x) => x.availableStaffCount >= 2);
}
ok('found a slot with 2 free specialists', !!slot, `${svc.nameAr} ${date} ${slot?.startTime}`);
const created = [];

// ── Manual booking from the dashboard ──
const newPhone = `05${String(stamp).slice(-8)}`;
const manual = await admin('POST', '/bookings/admin', {
  serviceId: svc.id, branchId: branch.id, date, startTime: slot.startTime, source: 'PHONE',
  newCustomer: { name: 'عميلة هاتف', phone: newPhone }, staffId: performers[0].id, confirm: true,
});
ok('admin booking for a new phone customer -> 201 CONFIRMED, chosen specialist, source PHONE',
  manual.status === 201 && manual.data?.status === 'CONFIRMED' && manual.data?.staffId === performers[0].id && manual.data?.source === 'PHONE' && !!manual.data?.createdByUserId,
  `${manual.status} ${manual.data?.error?.code ?? ''}`);
if (manual.data?.id) created.push(manual.data.id);
ok('staffName is returned', !!manual.data?.staffName, manual.data?.staffName);
const again = await admin('POST', '/bookings/admin', {
  serviceId: svc.id, branchId: branch.id, date, startTime: slot.startTime, source: 'WHATSAPP',
  newCustomer: { name: 'عميلة هاتف', phone: newPhone }, staffId: performers[0].id,
});
ok('same specialist at the same time -> 409 (no double booking)', again.status === 409, again.data?.error?.code);
const both = await admin('POST', '/bookings/admin', { serviceId: svc.id, branchId: branch.id, date, startTime: slot.startTime, source: 'PHONE' });
ok('neither customerId nor newCustomer -> 400', both.status === 400);
const forCust = await admin('POST', '/bookings/admin', {
  serviceId: svc.id, branchId: branch.id, date, startTime: slot.startTime, source: 'INSTAGRAM', customerId,
});
ok('admin booking for an existing customer -> 201 PENDING, another specialist',
  forCust.status === 201 && forCust.data?.status === 'PENDING' && forCust.data?.staffId !== performers[0].id, `${forCust.status} ${forCust.data?.error?.code ?? ''}`);
if (forCust.data?.id) created.push(forCust.data.id);
ok('customer sees the dashboard booking in her account', ((await cust('GET', '/me/bookings')).data ?? []).some((b) => b.id === forCust.data?.id));
ok('customer cannot use the admin route -> 403', (await cust('POST', '/bookings/admin', { serviceId: svc.id, branchId: branch.id, date, startTime: slot.startTime, source: 'PHONE', customerId })).status === 403);

// ── Filters ──
const bySource = (await admin('GET', `/bookings?source=PHONE&date=${date}`)).data ?? [];
ok('filter by source', bySource.length > 0 && bySource.every((b) => b.source === 'PHONE'));
const byStaff = (await admin('GET', `/bookings?staffId=${performers[0].id}&from=${date}&to=${date}`)).data ?? [];
ok('filter by specialist + date range', byStaff.some((b) => b.id === manual.data?.id) && byStaff.every((b) => b.staffId === performers[0].id));
const byQ = (await admin('GET', `/bookings?q=${encodeURIComponent(newPhone.slice(-8))}`)).data ?? [];
ok('search by customer phone', byQ.some((b) => b.id === manual.data?.id));
ok('kind=PACKAGE excludes service bookings', !((await admin('GET', `/bookings?kind=PACKAGE&date=${date}`)).data ?? []).some((b) => b.id === manual.data?.id));

// ── Change specialist / move ──
const moved = await admin('PATCH', `/bookings/${forCust.data?.id}/assignment`, { staffId: performers[0].id });
ok('give the booking to a busy specialist -> 409', moved.status === 409, moved.data?.error?.code);
const other = performers.find((p) => p.id !== forCust.data?.staffId && p.id !== performers[0].id);
if (other) {
  const m2 = await admin('PATCH', `/bookings/${forCust.data?.id}/assignment`, { staffId: other.id, reason: 'طلب العميلة' });
  ok('change specialist -> 200', m2.status === 200 && m2.data?.staffId === other.id, `${m2.status} ${m2.data?.error?.code ?? ''}`);
}
const slots2 = (await anon('GET', `/availability/slots?serviceId=${svc.id}&branchId=${branch.id}&date=${date}`)).data?.slots ?? [];
const later = slots2.find((x) => x.startTime > slot.startTime && x.availableStaffCount >= 1);
if (later) {
  const m3 = await admin('PATCH', `/bookings/${forCust.data?.id}/assignment`, { startTime: later.startTime });
  ok('move to a later time -> 200', m3.status === 200 && m3.data?.startTime === later.startTime, `${m3.status} ${m3.data?.error?.code ?? ''}`);
  const notes = (await cust('GET', '/me/customer-notifications')).data;
  const list = Array.isArray(notes) ? notes : notes?.items ?? [];
  ok('customer notified of the new time', list.some((n) => n.type === 'CUSTOMER_BOOKING_RESCHEDULED'));
}

// ── New statuses ──
const onWay = await admin('PATCH', `/bookings/${manual.data?.id}/status`, { status: 'ON_THE_WAY' });
ok('CONFIRMED -> ON_THE_WAY', onWay.status === 200 && onWay.data?.status === 'ON_THE_WAY', `${onWay.status} ${onWay.data?.error?.code ?? ''}`);
ok('ON_THE_WAY -> IN_PROGRESS', (await admin('PATCH', `/bookings/${manual.data?.id}/status`, { status: 'IN_PROGRESS' })).data?.status === 'IN_PROGRESS');
const back = await admin('PATCH', `/bookings/${manual.data?.id}/status`, { status: 'CONFIRMED' });
ok('IN_PROGRESS -> CONFIRMED refused -> 409', back.status === 409);
ok('an IN_PROGRESS booking cannot be moved -> 409', (await admin('PATCH', `/bookings/${manual.data?.id}/assignment`, { staffId: performers[1]?.id ?? 'x' })).status === 409);
ok('IN_PROGRESS still blocks the specialist (slot count drops)',
  ((await anon('GET', `/availability/slots?serviceId=${svc.id}&branchId=${branch.id}&date=${date}`)).data?.slots ?? []).find((x) => x.startTime === slot.startTime)?.availableStaffCount !== slot.availableStaffCount);
// Put it back to a cancellable state for clean-up: IN_PROGRESS can only complete (after the start), so cancel via DB.
await db.query(`UPDATE bookings SET status = 'CANCELLED', cancelled_at = now() WHERE id = $1`, [manual.data?.id]);

// ── Daily limit ──
await admin('PATCH', `/staff/${performers[0].id}`, { maxDailyBookings: 1 });
await db.query(`UPDATE bookings SET status='CONFIRMED' WHERE id = $1`, [forCust.data?.id]);
const limitedStaff = (await admin('GET', `/bookings/${forCust.data?.id}`)).data?.staffId;
await admin('PATCH', `/staff/${limitedStaff}`, { maxDailyBookings: 1 });
const tryLimited = await admin('POST', '/bookings/admin', {
  serviceId: svc.id, branchId: branch.id, date, startTime: slot.startTime, source: 'PHONE', customerId, staffId: limitedStaff,
});
ok('specialist at her daily limit is not offered -> 409', tryLimited.status === 409, tryLimited.data?.error?.code);
await admin('PATCH', `/staff/${limitedStaff}`, { maxDailyBookings: null });
await admin('PATCH', `/staff/${performers[0].id}`, { maxDailyBookings: null });
const branchLimit = await admin('PATCH', `/branches/${branch.id}`, { maxDailyBookings: 1 });
ok('branch limit saved (admin sees it)', branchLimit.data?.maxDailyBookings === 1);
ok('visitors do not see the branch limit', !('maxDailyBookings' in (((await anon('GET', '/branches')).data ?? []).find((b) => b.id === branch.id) ?? {})));
const full = (await anon('GET', `/availability/slots?serviceId=${svc.id}&branchId=${branch.id}&date=${date}`)).data;
ok('full branch offers no slots that day', (full?.slots ?? []).every((x) => x.availableStaffCount === 0) || (full?.slots ?? []).length === 0);
await admin('PATCH', `/branches/${branch.id}`, { maxDailyBookings: null });

// ── Customers ──
const detail = await admin('GET', `/customers/${customerId}`);
ok('customer page: bookings summary, wallet, points, addresses, notes',
  detail.status === 200 && typeof detail.data?.walletBalance === 'number' && Array.isArray(detail.data?.addresses) && detail.data?.bookingsCount >= 1, `${detail.status}`);
const note = await admin('POST', `/customers/${customerId}/notes`, { body: 'تفضّل الزيوت بدون عطر' });
ok('add internal note', note.status === 201 && note.data?.authorName);
ok('note listed', ((await admin('GET', `/customers/${customerId}/notes`)).data ?? []).some((n) => n.id === note.data?.id));
ok('customer cannot read notes -> 403', (await cust('GET', `/customers/${customerId}/notes`)).status === 403);
ok('delete note -> 204', (await admin('DELETE', `/customers/${customerId}/notes/${note.data?.id}`)).status === 204);
const ed = await admin('PATCH', `/customers/${customerId}`, { name: 'عميلة معدّلة' });
ok('edit customer name', ed.data?.name === 'عميلة معدّلة');
const off = await admin('PATCH', `/customers/${customerId}`, { active: false });
ok('deactivate customer', off.data?.active === false);
ok('deactivated customer is signed out', (await cust('GET', '/me/bookings')).status === 401);
await admin('PATCH', `/customers/${customerId}`, { active: true });
ok('filter inactive/active customers', ((await admin('GET', '/customers?status=active&q=' + encodeURIComponent(email))).data?.items ?? []).length === 1);
await cust('POST', '/auth/login', { email, password });

// ── Complaints ──
const comp = await cust('POST', '/public/contact-messages', { name: 'عميلة', phone: '0551234567', message: 'تأخرت الأخصائية عن الموعد', kind: 'COMPLAINT', bookingId: forCust.data?.id });
ok('customer complaint about her booking -> 201', comp.status === 201, `${comp.status} ${comp.data?.error?.code ?? ''}`);
ok('complaint about someone else\'s booking -> 404', (await anon('POST', '/public/contact-messages', { name: 'زائرة', phone: '0551234567', message: 'شكوى عن حجز', kind: 'COMPLAINT', bookingId: forCust.data?.id })).status === 404);
ok('admin filters complaints', ((await admin('GET', '/contact-messages?kind=COMPLAINT')).data ?? []).some((m) => m.id === comp.data?.id && m.bookingId === forCust.data?.id));
ok('customer sees her complaint and its status', ((await cust('GET', '/me/contact-messages')).data ?? []).some((m) => m.id === comp.data?.id && !('adminNote' in m)));

// ── Ratings, content, reports ──
const ratings = await admin('GET', '/reviews/staff-summary');
ok('specialist ratings summary', ratings.status === 200 && Array.isArray(ratings.data));
const banners = {
  items: [
    { id: 'b1', titleAr: 'عرض الشتاء', imageUrl: 'https://example.com/b1.jpg', linkUrl: '/services', active: true, sortOrder: 1 },
    { id: 'b2', titleAr: 'مخفي', imageUrl: 'https://example.com/b2.jpg', active: false },
    { id: 'b3', titleAr: 'انتهى', imageUrl: 'https://example.com/b3.jpg', endsAt: '2020-01-01T00:00:00Z' },
  ],
};
ok('save banners', (await admin('PUT', '/site-content/banners', { bodyAr: banners })).status === 200);
ok('bad banner image url -> 400', (await admin('PUT', '/site-content/banners', { bodyAr: { items: [{ id: 'x', titleAr: 'x', imageUrl: 'javascript:alert(1)' }] } })).status === 400);
const pubBanners = (await anon('GET', '/public/content/banners')).data?.bodyAr?.items ?? [];
ok('visitors get only live banners', pubBanners.length === 1 && pubBanners[0].id === 'b1', `${pubBanners.length}`);
ok('admin sees every banner', ((await admin('GET', '/site-content')).data ?? []).find((c) => c.key === 'banners')?.bodyAr?.items?.length === 3);
await admin('PUT', '/site-content/banners', { bodyAr: { items: [] } });
const home = (await anon('GET', '/public/content/home')).data;
ok('home content (hero) is seeded', !!home?.bodyAr?.hero?.titleAr);
ok('bad hidden section -> 400', (await admin('PUT', '/site-content/home', { bodyAr: { ...home.bodyAr, hiddenSections: ['nope'] } })).status === 400);
const rep = await admin('GET', `/reports/summary?from=${date}&to=${date}`);
ok('report summary', rep.status === 200 && rep.data?.bookings?.total >= 2 && rep.data?.bookings?.bySource?.PHONE >= 1 && Array.isArray(rep.data?.staff), `${rep.status}`);
ok('report range over a year -> 400', (await admin('GET', '/reports/summary?from=2026-01-01&to=2027-12-31')).status === 400);
const ov = await admin('GET', '/reports/overview');
ok('overview: today, trend, month, actions', ov.status === 200 && ov.data?.trend?.length === 14 && ov.data?.nextDays?.length === 7
  && typeof ov.data?.month?.current?.bookings === 'number' && typeof ov.data?.actions?.pendingBookings === 'number'
  && typeof ov.data?.month?.current?.billed === 'number', `${ov.status}`);
ok('customer cannot read overview -> 403', (await cust('GET', '/reports/overview')).status === 403);
ok('customer cannot read reports -> 403', (await cust('GET', `/reports/summary?from=${date}&to=${date}`)).status === 403);

// ── Scheduled jobs (cron route) ──
const runJobs = (auth) => fetch(API + '/internal/jobs/run', { headers: auth ? { authorization: auth } : {} });
ok('jobs route without the secret -> 401', (await runJobs()).status === 401);
ok('jobs route with a wrong secret -> 401', (await runJobs('Bearer wrong-secret-value-123')).status === 401);
const jobId = forCust.data?.id;
await db.query(`UPDATE bookings SET status='CONFIRMED', starts_at = now() + interval '90 minutes', created_at = now() - interval '2 hours', reminder_sent_at = NULL WHERE id = $1`, [jobId]);
const run1 = await runJobs(`Bearer ${process.env.CRON_SECRET}`);
const run1Body = await run1.json().catch(() => null);
const sentAt = (await db.query('SELECT reminder_sent_at FROM bookings WHERE id = $1', [jobId])).rows[0]?.reminder_sent_at;
ok('jobs run -> 200 with counts', run1.status === 200 && typeof run1Body?.reminders?.customers === 'number', `${run1.status}`);
ok('reminder: booking marked as reminded', !!sentAt);
const reminded = ((await cust('GET', '/me/customer-notifications')).data ?? []);
ok('reminder: customer got an in-app reminder', JSON.stringify(reminded).includes('CUSTOMER_BOOKING_REMINDER') || JSON.stringify(reminded).includes('تذكير بموعدك'));
await runJobs(`Bearer ${process.env.CRON_SECRET}`);
const sentAt2 = (await db.query('SELECT reminder_sent_at FROM bookings WHERE id = $1', [jobId])).rows[0]?.reminder_sent_at;
ok('reminder: a second run does not send it again', sentAt2?.getTime() === sentAt?.getTime());
await db.query(`UPDATE bookings SET status='PENDING', starts_at = now() - interval '1 hour' WHERE id = $1`, [jobId]);
await runJobs(`Bearer ${process.env.CRON_SECRET}`);
const expiredRow = (await db.query('SELECT status, cancellation_reason, cancelled_by_user_id FROM bookings WHERE id = $1', [jobId])).rows[0];
// Decision 2026-12-16: unconfirmed bookings wait for the team; past-start cancelling is opt-in (PENDING_CANCEL_AFTER_START=true).
if (process.env.PENDING_CANCEL_AFTER_START === 'true') {
  ok('expiry: past-start PENDING booking cancelled by the system', expiredRow?.status === 'CANCELLED' && !!expiredRow?.cancellation_reason && expiredRow?.cancelled_by_user_id === null, expiredRow?.status);
} else {
  ok('expiry: past-start PENDING booking stays PENDING (team decides)', expiredRow?.status === 'PENDING', expiredRow?.status);
}

// Clean-up: cancel what is still active.
for (const id of created) await admin('PATCH', `/bookings/${id}/status`, { status: 'CANCELLED', reason: 'تنظيف الاختبار' });
await db.end();
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);

// End-to-end checks of the storefront backend added for the public site (local dev only, against a running API).
// Usage: npm run test:site   (needs MAIL_PROVIDER=dev-outbox, SEED_ADMIN_EMAIL/SEED_ADMIN_PASSWORD, a seeded DB)
// Creates its own customers (e2e.site.*@example.test); prints no secrets.
import pg from 'pg';

const API = process.env.API_URL ?? 'http://localhost:4000/api/v1';
const results = [];
const ok = (name, pass, info = '') => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`);
};

function session() {
  let cookie = '';
  const call = async (method, path, body, extraHeaders = {}) => {
    const isForm = body instanceof FormData;
    const r = await fetch(API + path, {
      method,
      headers: {
        ...(isForm ? {} : { 'content-type': 'application/json' }),
        origin: 'http://localhost:3000',
        'X-Relax-CSRF': '1',
        ...(cookie ? { cookie } : {}),
        ...extraHeaders,
      },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    });
    const sc = r.headers.getSetCookie?.() ?? [];
    if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
    let data = null;
    try { data = await r.json(); } catch {}
    return { status: r.status, data };
  };
  return call;
}

// Dev database: reset the public-form limiter so the script can be re-run inside its 10-minute window.
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
await db.query('DELETE FROM rate_limit_hits');

const stamp = Date.now();
async function newCustomer(tag) {
  const s = session();
  const email = `e2e.site.${tag}.${stamp}@example.test`;
  const password = `Site-${stamp}-pw1`;
  await s('POST', '/auth/register', { name: 'عميلة اختبار', email, password });
  const out = await s('GET', `/dev/outbox/latest?to=${encodeURIComponent(email)}`);
  await s('POST', '/auth/verify-email', { token: out.data?.token });
  const login = await s('POST', '/auth/login', { email, password });
  return { s, email, password, loggedIn: login.status < 300 };
}

const anon = session();
const admin = session();
const adminLogin = await admin('POST', '/auth/login', { email: process.env.SEED_ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD });
ok('admin login', adminLogin.status < 300, `status ${adminLogin.status}`);
const c1 = await newCustomer('a');
ok('customer register + verify + login', c1.loggedIn);
const cust = c1.s;

// ── Content ──
const contents = await anon('GET', '/public/content');
ok('GET /public/content lists 7 blocks', contents.status === 200 && contents.data?.length === 7, `${contents.data?.length}`);
const faq = await anon('GET', '/public/content/faq');
ok('GET /public/content/faq has items', faq.status === 200 && faq.data?.bodyAr?.items?.length > 0, `${faq.data?.bodyAr?.items?.length} items`);
const about = await anon('GET', '/public/content/page:about');
ok('GET /public/content/page:about has sections', about.data?.bodyAr?.sections?.length > 0);
ok('unknown content key -> 404', (await anon('GET', '/public/content/nope')).status === 404);
const badPut = await admin('PUT', '/site-content/faq', { bodyAr: { items: [{ id: 'x' }] } });
ok('PUT content with wrong shape -> 400', badPut.status === 400, badPut.data?.error?.code);
const goodPut = await admin('PUT', '/site-content/faq', { bodyAr: faq.data.bodyAr });
ok('PUT content (admin) -> 200', goodPut.status === 200);
ok('PUT content as customer -> 403', (await cust('PUT', '/site-content/faq', { bodyAr: faq.data.bodyAr })).status === 403);

// ── Contact form ──
const msg = await anon('POST', '/public/contact-messages', { name: 'نورة', phone: '0551234567', message: 'أرغب في معرفة مواعيد الجمعة' });
ok('POST contact message -> 201', msg.status === 201 && msg.data?.id, `${msg.status}`);
const badMsg = await anon('POST', '/public/contact-messages', { name: 'ن', phone: '123', message: 'x' });
ok('contact message with bad fields -> 400', badMsg.status === 400 && badMsg.data?.error?.details?.fields?.length >= 3);
const spam = await anon('POST', '/public/contact-messages', { name: 'Bot', phone: '0551234567', message: 'buy now buy now', website: 'http://spam' });
ok('honeypot submission is discarded', spam.status === 201 && spam.data?.id === 'discarded');
const list = await admin('GET', '/contact-messages?status=NEW');
const stored = list.data?.find?.((m) => m.id === msg.data?.id);
ok('admin lists the message, phone normalised', stored?.phone === '+966551234567', stored?.phone);
ok('honeypot message not stored', !list.data?.some?.((m) => m.name === 'Bot'));
const upd = await admin('PATCH', `/contact-messages/${msg.data?.id}`, { status: 'REPLIED', adminNote: 'تم الاتصال' });
ok('admin marks message REPLIED', upd.data?.status === 'REPLIED');

// ── Gift card orders ──
const order = await cust('POST', '/public/gift-card-orders', {
  amount: 500, senderName: 'سارة', senderPhone: '0559876543', recipientName: 'ريم', recipientPhone: '+966501112233', message: 'كل عام وأنتِ بخير',
});
ok('POST gift card order -> 201', order.status === 201, `${order.status} ${order.data?.error?.code ?? ''}`);
const badAmount = await anon('POST', '/public/gift-card-orders', { amount: 50, senderName: 'سارة', senderPhone: '0559876543', recipientName: 'ريم' });
ok('gift card order below minimum -> 400', badAmount.status === 400);
// The limit counts per form: the contact form has had 3 submissions so far (valid, invalid, honeypot).
const extra = [];
for (let i = 0; i < 3; i++) extra.push((await anon('POST', '/public/contact-messages', { name: 'نورة', phone: '0551234567', message: 'رسالة إضافية للاختبار' })).status);
ok('6th contact form submission in 10 min -> 429', extra.join() === '201,201,429', extra.join());
const mine = await cust('GET', '/me/gift-card-orders');
ok('customer sees own request (admin fields hidden)', mine.data?.[0]?.id === order.data?.id && mine.data?.[0]?.adminNote === null);
const issued = await admin('POST', `/gift-card-orders/${order.data?.id}/issue`);
ok('admin issues the gift card (code returned once)', issued.status === 200 && issued.data?.status === 'ISSUED' && !!issued.data?.code && !!issued.data?.giftCardId);
ok('issuing twice -> 409', (await admin('POST', `/gift-card-orders/${order.data?.id}/issue`)).status === 409);
ok('cancelling an issued order -> 409', (await admin('PATCH', `/gift-card-orders/${order.data?.id}`, { status: 'CANCELLED' })).status === 409);
const redeem = await cust('POST', '/me/gift-cards/redeem', { code: issued.data?.code });
ok('issued card redeems into the wallet', redeem.status < 300, `${redeem.status} ${redeem.data?.error?.code ?? ''}`);

// ── Profile ──
const prof = await cust('PATCH', '/me/profile', { name: 'نورة الاختبار', phone: `05${String(stamp).slice(-8)}` });
ok('PATCH /me/profile -> 200, phone normalised', prof.status === 200 && prof.data?.phone?.startsWith('+9665'), prof.data?.phone);
ok('PATCH /me/profile bad phone -> 400', (await cust('PATCH', '/me/profile', { phone: '12345' })).status === 400);
ok('PATCH /me/profile email is not accepted', (await cust('PATCH', '/me/profile', { email: 'x@y.z' })).status === 400);
const me = await cust('GET', '/auth/me');
ok('GET /auth/me reflects the new name', me.data?.name === 'نورة الاختبار');

// ── Addresses ──
const cities = (await anon('GET', '/cities')).data ?? [];
const city = cities.find((c) => c.id === 'city-riyadh') ?? cities[0];
const otherCity = cities.find((c) => c.id !== city.id);
const nbh = city.neighborhoodItems?.[0];
const a1 = await cust('POST', '/me/addresses', { labelAr: 'المنزل', cityId: city.id, neighborhoodId: nbh?.id ?? null, details: 'شارع التحلية، عمارة 4، الدور 2', mapUrl: 'https://maps.google.com/?q=24.7,46.6' });
ok('POST /me/addresses -> 201, first is default, neighborhood named', a1.status === 201 && a1.data?.isDefault === true && a1.data?.neighborhoodNameAr === nbh?.nameAr, `${a1.status} ${a1.data?.error?.code ?? ''}`);
const a2 = await cust('POST', '/me/addresses', { labelAr: 'بيت أهلي', cityId: otherCity.id, details: 'حي الروضة، فيلا 7', isDefault: true });
ok('second address can become default', a2.data?.isDefault === true);
let addrs = (await cust('GET', '/me/addresses')).data ?? [];
ok('only one default address', addrs.filter((a) => a.isDefault).length === 1 && addrs[0].id === a2.data?.id);
ok('neighborhood of another city -> 400', !!nbh && (await cust('PATCH', `/me/addresses/${a2.data?.id}`, { neighborhoodId: nbh.id })).status === 400);
ok('mapUrl must be https', (await cust('PATCH', `/me/addresses/${a1.data?.id}`, { mapUrl: 'javascript:alert(1)' })).status === 400);
const c2 = await newCustomer('b');
ok("another customer's address -> 404", (await c2.s('PATCH', `/me/addresses/${a1.data?.id}`, { labelAr: 'x' })).status === 404);
ok('delete default address -> 204', (await cust('DELETE', `/me/addresses/${a2.data?.id}`)).status === 204);
addrs = (await cust('GET', '/me/addresses')).data ?? [];
ok('remaining address becomes default', addrs.length === 1 && addrs[0].isDefault === true);

// ── Favourites ──
const services = (await anon('GET', '/services')).data ?? [];
const packages = (await anon('GET', '/packages')).data ?? [];
const f1 = await cust('POST', '/me/favorites', { kind: 'SERVICE', itemId: services[0].id });
ok('POST /me/favorites service -> 200', f1.status === 200 && f1.data?.length === 1);
await cust('POST', '/me/favorites', { kind: 'SERVICE', itemId: services[0].id });
const f2 = await cust('POST', '/me/favorites', { kind: 'PACKAGE', itemId: packages[0].id });
ok('adding twice is idempotent; package added', f2.data?.length === 2);
ok('unknown item -> 404', (await cust('POST', '/me/favorites', { kind: 'SERVICE', itemId: 'nope' })).status === 404);
ok('remove by item id -> 204', (await cust('DELETE', `/me/favorites/${services[0].id}`)).status === 204);
ok('GET /me/favorites -> 1 left', (await cust('GET', '/me/favorites')).data?.length === 1);

// ── Booking with a saved address ──
const branches = (await anon('GET', '/branches')).data ?? [];
const branch = branches.find((b) => b.cityId === city.id) ?? branches[0];
const svc = services[0];
let slot = null; let date = null;
for (let d = 1; d <= 21 && !slot; d++) {
  date = new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
  const s = await cust('GET', `/availability/slots?serviceId=${svc.id}&branchId=${branch.id}&date=${date}`);
  slot = s.data?.slots?.find((x) => x.available !== false);
}
if (slot) {
  const otherBranch = branches.find((b) => b.cityId !== city.id);
  if (otherBranch) {
    const mism = await cust('POST', '/bookings', { serviceId: svc.id, branchId: otherBranch.id, date, startTime: slot.startTime, addressId: addrs[0].id });
    ok('address in another city than the branch -> 400', mism.status === 400 && mism.data?.error?.code === 'ADDRESS_CITY_MISMATCH', mism.data?.error?.code);
  }
  const bk = await cust('POST', '/bookings', { serviceId: svc.id, branchId: branch.id, date, startTime: slot.startTime, addressId: addrs[0].id, requestId: `site-${stamp}` });
  ok('booking with saved address -> 201, address copied', bk.status === 201 && bk.data?.address?.id === addrs[0].id, `${bk.status} ${bk.data?.error?.code ?? ''}`);
  const del = await cust('POST', '/me/delete-account', { password: c1.password });
  ok('delete account with an upcoming booking -> 409', del.status === 409 && del.data?.error?.code === 'ACCOUNT_HAS_ACTIVE_BOOKINGS', del.data?.error?.code);
  await cust('POST', `/me/bookings/${bk.data?.id}/cancel`, { reason: 'اختبار' });
} else ok('booking with saved address', false, 'no free slot in 21 days');

// ── Package booking + manual payment confirmed by the admin (re-check of the earlier 400, which came from the old
// test sending amount 0) ──
{
  const pb = c2.s;
  const pkg = packages.find((p) => p.slug === 'full-spa-day') ?? packages[0];
  let pslot = null; let pdate = null;
  for (let d = 2; d <= 21 && !pslot; d++) {
    pdate = new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
    const s = await pb('GET', `/availability/slots?packageId=${pkg.id}&branchId=${branch.id}&date=${pdate}`);
    pslot = s.data?.slots?.find((x) => x.available !== false);
  }
  ok(`package ${pkg.slug} has slots in ${branch.id}`, !!pslot);
  if (pslot) {
    const pbk = await pb('POST', '/bookings', { packageId: pkg.id, branchId: branch.id, date: pdate, startTime: pslot.startTime, visitAddress: { details: 'DEMO-DATA شارع التجربة' }, requestId: `site-pkg-${stamp}` });
    ok('package booking -> 201', pbk.status === 201, `${pbk.status} ${pbk.data?.error?.code ?? ''}`);
    const total = pbk.data?.pricing?.totalPayable;
    ok('booking response carries pricing.totalPayable', total > 0, `${total}`);
    const zero = await pb('POST', `/me/bookings/${pbk.data?.id}/payments`, { method: 'BANK_TRANSFER', amount: 0, reference: 'E2E-ZERO' });
    ok('payment of 0 -> 400 (what the old test sent)', zero.status === 400);
    const pay = await pb('POST', `/me/bookings/${pbk.data?.id}/payments`, { method: 'BANK_TRANSFER', amount: total, reference: `E2E-${stamp}` });
    ok('bank transfer for the full amount -> 201 PENDING', pay.status === 201 && pay.data?.status === 'PENDING', `${pay.status} ${pay.data?.error?.code ?? ''}`);
    const conf = await admin('POST', `/payments/${pay.data?.id}/confirm`);
    ok('admin confirms the transfer', conf.status < 300, `${conf.status} ${conf.data?.error?.code ?? ''}`);
    const after = await pb('GET', `/me/bookings/${pbk.data?.id}`);
    ok('booking becomes PAID', after.data?.paymentStatus === 'PAID', after.data?.paymentStatus);
    const over = await pb('POST', `/me/bookings/${pbk.data?.id}/payments`, { method: 'CASH', amount: 1 });
    ok('paying more than the outstanding amount -> 400', over.status === 400 && over.data?.error?.code === 'PAYMENT_AMOUNT_EXCEEDS_OUTSTANDING', over.data?.error?.code);
    await admin('PATCH', `/bookings/${pbk.data?.id}/status`, { status: 'CANCELLED', reason: 'اختبار' });
  }
}

// ── Catalog: images, offer window, groups, popularity ──
const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const fd = new FormData(); fd.append('file', new Blob([png], { type: 'image/png' }), 'x.png');
const up = await admin('POST', '/uploads/images', fd);
ok('POST /uploads/images (png) -> 201', up.status === 201 && up.data?.url?.startsWith('/api/v1/uploads/images/'), `${up.status} ${up.data?.error?.code ?? ''}`);
const served = up.data?.url ? await fetch(new URL(up.data.url, API).toString()) : null;
ok('uploaded image is served', served?.status === 200 && served.headers.get('content-type') === 'image/png');
const fdBad = new FormData(); fdBad.append('file', new Blob(['<svg onload=alert(1)>'], { type: 'image/png' }), 'x.png');
ok('non-image upload -> 400', (await admin('POST', '/uploads/images', fdBad)).status === 400);
ok('upload as customer -> 403', (await cust('POST', '/uploads/images', fd)).status === 403);

const offerSvc = services.find((s) => s.originalPrice) ?? null;
if (offerSvc) {
  const future = new Date(Date.now() + 5 * 86400000).toISOString();
  const r1 = await admin('PATCH', `/services/${offerSvc.id}`, { imageUrl: up.data?.url, offerEndsAt: future });
  ok('PATCH service imageUrl + offerEndsAt', r1.status === 200, `${r1.status} ${r1.data?.error?.code ?? ''}`);
  const pub1 = await anon('GET', `/services/${offerSvc.id}`);
  ok('public service shows image and offer end', pub1.data?.imageUrl === up.data?.url && pub1.data?.offerEndsAt === future && pub1.data?.originalPrice > 0);
  const past = new Date(Date.now() - 86400000).toISOString();
  await admin('PATCH', `/services/${offerSvc.id}`, { offerStartsAt: null, offerEndsAt: past });
  const pub2 = await anon('GET', `/services/${offerSvc.id}`);
  ok('expired offer: public hides originalPrice and dates', pub2.data?.originalPrice === undefined && pub2.data?.offerEndsAt === null);
  ok('end before start -> 400', (await admin('PATCH', `/services/${offerSvc.id}`, { offerStartsAt: future, offerEndsAt: past })).status === 400);
  ok('imageUrl must be https or an upload path', (await admin('PATCH', `/services/${offerSvc.id}`, { imageUrl: 'http://x.y/a.jpg' })).status === 400);
  await admin('PATCH', `/services/${offerSvc.id}`, { imageUrl: null, offerEndsAt: null });
} else ok('offer window checks', false, 'no service with originalPrice');

const pkgPatch = await admin('PATCH', `/packages/${packages[0].id}`, { imageUrl: 'https://example.com/p.jpg' });
ok('PATCH package imageUrl', pkgPatch.status === 200 && pkgPatch.data?.imageUrl === 'https://example.com/p.jpg', `${pkgPatch.status}`);
await admin('PATCH', `/packages/${packages[0].id}`, { imageUrl: null });
const cats = (await anon('GET', '/service-categories')).data ?? [];
ok('categories expose groupKey (seeded)', cats.some((c) => c.groupKey === 'massage'));
ok('services expose bookingsCount', typeof services[0].bookingsCount === 'number');

// ── Account deletion ──
const c3 = await newCustomer('del');
ok('delete account wrong password -> 400', (await c3.s('POST', '/me/delete-account', { password: 'wrong-pass-1' })).status === 400);
const delOk = await c3.s('POST', '/me/delete-account', { password: c3.password });
ok('delete account -> 204', delOk.status === 204, `${delOk.status} ${delOk.data?.error?.code ?? ''}`);
ok('deleted session no longer works', (await c3.s('GET', '/auth/me')).status === 401);
const relog = await session()('POST', '/auth/login', { email: c3.email, password: c3.password });
ok('deleted account cannot sign in', relog.status === 401);
const anonymised = await db.query('SELECT name, email, phone, password_hash, active, deleted_at FROM users WHERE id = (SELECT entity_id FROM audit_logs WHERE action = $1 ORDER BY created_at DESC LIMIT 1)', ['CUSTOMER_ACCOUNT_DELETED']);
const u = anonymised.rows[0];
ok('personal data cleared, row kept', u && u.email === null && u.phone === null && u.password_hash === null && u.active === false && u.deleted_at !== null);
const c4 = await newCustomer('wallet');
const gift = await admin('POST', '/gift-cards', { amount: 100 });
await c4.s('POST', '/me/gift-cards/redeem', { code: gift.data?.code });
const delWallet = await c4.s('POST', '/me/delete-account', { password: c4.password });
ok('delete account with wallet credit -> 409', delWallet.status === 409 && delWallet.data?.error?.code === 'ACCOUNT_HAS_OPEN_BALANCE', delWallet.data?.error?.code);

await db.end();
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);

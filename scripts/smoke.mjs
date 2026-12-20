// End-to-end smoke test for slice W0 against a running API.
// Usage: npm run test:smoke   (needs the DB and API running, and SEED_ADMIN_* in .env)
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

const base = `http://localhost:${process.env.PORT ?? 4000}/api/v1`;
const results = [];

async function call(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, setCookie: res.headers.getSetCookie?.() ?? [] };
}

async function check(name, fn) {
  await fn();
  results.push(name);
  console.log(`  ok  ${name}`);
}

await check('public GET /cities returns 4 seeded cities with Arabic intact', async () => {
  const { status, json } = await call('GET', '/cities');
  assert.equal(status, 200);
  assert.ok(json.length >= 3); // Makkah was switched off (client request)
  const riyadh = json.find((c) => c.id === 'city-riyadh');
  assert.equal(riyadh.nameAr, 'الرياض');
  assert.equal(riyadh.nameEn, 'Riyadh');
  assert.equal(typeof riyadh.deliveryFee, 'number');
  assert.ok(riyadh.neighborhoods.includes('النرجس'));
  assert.equal(json.find((c) => c.id === 'city-dammam').deliveryFee, 25);
  assert.ok(riyadh.neighborhoodItems.some((n) => n.nameAr === 'النرجس' && 'nameEn' in n && n.id));
});

await check('public GET /branches returns cityName and address', async () => {
  const { status, json } = await call('GET', '/branches');
  assert.equal(status, 200);
  const b = json.find((x) => x.id === 'branch-dammam');
  assert.equal(b.cityName, 'الدمام');
  assert.equal(b.address, 'طريق الملك فيصل، حي الشاطئ، الخبر');
});

await check('login with wrong password -> 401 AUTH_INVALID_CREDENTIALS', async () => {
  const { status, json } = await call('POST', '/auth/login', {
    body: { email: process.env.SEED_ADMIN_EMAIL, password: 'wrong-password' },
  });
  assert.equal(status, 401);
  assert.equal(json.error.code, 'AUTH_INVALID_CREDENTIALS');
});

await check('login with unknown email -> same 401 code', async () => {
  const { status, json } = await call('POST', '/auth/login', { body: { email: 'nobody@relax.sa', password: 'x' } });
  assert.equal(status, 401);
  assert.equal(json.error.code, 'AUTH_INVALID_CREDENTIALS');
});

await check('invalid body -> 400 VALIDATION_FAILED', async () => {
  const { status, json } = await call('POST', '/auth/login', { body: { email: 'not-an-email' } });
  assert.equal(status, 400);
  assert.equal(json.error.code, 'VALIDATION_FAILED');
});

await check('PATCH /branches without token -> 401 UNAUTHENTICATED', async () => {
  const { status, json } = await call('PATCH', '/branches/branch-riyadh', { body: { active: false } });
  assert.equal(status, 401);
  assert.equal(json.error.code, 'UNAUTHENTICATED');
});

const login = await call('POST', '/auth/login', {
  body: { email: process.env.SEED_ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD },
});
// The JWT travels only in the httpOnly session cookie (never in the body); Bearer with the same JWT stays accepted.
const token = login.setCookie.map((c) => c.split(';')[0]).find((c) => c.startsWith('relax_session='))?.slice('relax_session='.length);

await check('admin login -> token + ADMIN user, GET /auth/me works', async () => {
  assert.equal(login.status, 200);
  assert.ok(token);
  assert.equal(login.json.user.role, 'ADMIN');
  assert.equal(login.json.user.passwordHash, undefined);
  const me = await call('GET', '/auth/me', { token });
  assert.equal(me.status, 200);
  assert.equal(me.json.email, process.env.SEED_ADMIN_EMAIL);
});

await check('admin toggles branch active and back', async () => {
  const off = await call('PATCH', '/branches/branch-jeddah', { token, body: { active: false } });
  assert.equal(off.status, 200);
  assert.equal(off.json.active, false);
  const on = await call('PATCH', '/branches/branch-jeddah', { token, body: { active: true } });
  assert.equal(on.json.active, true);
});

await check('unknown branch -> 404 BRANCH_NOT_FOUND', async () => {
  const { status, json } = await call('PATCH', '/branches/nope', { token, body: { active: true } });
  assert.equal(status, 404);
  assert.equal(json.error.code, 'BRANCH_NOT_FOUND');
});

await check('validation details are field + constraint codes (no English text)', async () => {
  const { status, json } = await call('POST', '/branches', {
    token,
    body: { cityId: 'city-riyadh', nameAr: '   ', phone: '0501234567', addressAr: 'x' },
  });
  assert.equal(status, 400);
  assert.equal(json.error.code, 'VALIDATION_FAILED');
  const byField = Object.fromEntries(json.error.details.fields.map((f) => [f.field, f.errors]));
  assert.deepEqual(byField.nameAr, ['minLength']);
  assert.deepEqual(byField.phone, ['matches']);
  const nested = await call('PATCH', '/cities/city-riyadh', { token, body: { neighborhoods: [{ nameAr: '' }] } });
  assert.equal(nested.status, 400);
  assert.equal(nested.json.error.details.fields[0].field, 'neighborhoods.0.nameAr');
});

await check('PATCH with null clears optional branch text, then restores', async () => {
  const before = (await call('GET', '/branches/branch-jeddah')).json;
  const cleared = await call('PATCH', '/branches/branch-jeddah', {
    token,
    body: { workingHoursSummaryAr: null, workingHoursSummaryEn: null, nameEn: null },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.workingHoursSummary, '');
  assert.equal(cleared.json.workingHoursSummaryEn, null);
  assert.equal(cleared.json.nameEn, null);
  const restored = await call('PATCH', '/branches/branch-jeddah', {
    token,
    body: {
      workingHoursSummaryAr: before.workingHoursSummary || null,
      workingHoursSummaryEn: before.workingHoursSummaryEn,
      nameEn: before.nameEn,
    },
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.json.workingHoursSummary, before.workingHoursSummary);
  assert.equal(restored.json.nameEn, before.nameEn);
});

await check('PATCH with null on a required field -> 400 (not 500)', async () => {
  const branch = await call('PATCH', '/branches/branch-jeddah', { token, body: { phone: null, active: null } });
  assert.equal(branch.status, 400);
  assert.deepEqual(branch.json.error.details.fields.map((f) => f.field).sort(), ['active', 'phone']);
  const city = await call('PATCH', '/cities/city-makkah', { token, body: { nameAr: null } });
  assert.equal(city.status, 400);
  assert.equal(city.json.error.code, 'VALIDATION_FAILED');
});

await check('unknown field rejected (whitelist) -> 400', async () => {
  const { status } = await call('PATCH', '/branches/branch-riyadh', { token, body: { staffCount: 99 } });
  assert.equal(status, 400);
});

await check('money with >2 decimals rejected; 2 decimals round-trips', async () => {
  const bad = await call('PATCH', '/cities/city-dammam', { token, body: { deliveryFee: 25.123 } });
  assert.equal(bad.status, 400);
  const ok = await call('PATCH', '/cities/city-dammam', { token, body: { deliveryFee: 25.5 } });
  assert.equal(ok.json.deliveryFee, 25.5);
  const back = await call('PATCH', '/cities/city-dammam', { token, body: { deliveryFee: 25 } });
  assert.equal(back.json.deliveryFee, 25);
});

// ───────────── W1: services ─────────────
const mockServices = JSON.parse(readFileSync(new URL('../prisma/seed-data/services.json', import.meta.url), 'utf8'));

/**
 * CONTRACT check: shape and types, not exact values, so admins can edit seeded services without breaking smoke.
 * Exact seed values are checked by `npm run seed:parity` (fresh databases only).
 */
const hasArabic = (v) => typeof v === 'string' && /[؀-ۿ]/.test(v) && v.trim().length > 0;
const typeOf = (v) => (Array.isArray(v) ? 'array' : typeof v);

await check('public GET /services honours the SpaService contract (ids, fields, types, Arabic, add-ons)', async () => {
  const { status, json } = await call('GET', '/services');
  assert.equal(status, 200);
  assert.ok(json.every((s) => s.active === true), 'anonymous list must only contain active services');
  const byId = new Map(json.map((s) => [s.id, s]));
  // Seeded ids that are still active keep seed order.
  const seededIds = json.filter((s) => s.id.startsWith('srv-')).map((s) => s.id);
  assert.deepEqual(seededIds, mockServices.map((m) => m.id).filter((id) => byId.has(id)));
  for (const mock of mockServices) {
    const s = byId.get(mock.id);
    if (!s) continue; // deactivated by an admin
    for (const [key, value] of Object.entries(mock)) {
      if (key === 'originalPrice') continue; // optional: present only when set
      assert.ok(key in s, `${mock.id}.${key} missing`);
      assert.equal(typeOf(s[key]), typeOf(value), `${mock.id}.${key} type`);
    }
    if ('originalPrice' in s) assert.equal(typeof s.originalPrice, 'number');
    for (const key of ['nameAr', 'category', 'shortDescription', 'description']) assert.ok(hasArabic(s[key]), `${mock.id}.${key} Arabic`);
    assert.ok(s.benefits.every(hasArabic) && s.includes.every(hasArabic), `${mock.id} highlights Arabic`);
    assert.equal(typeof s.categoryId, 'string');
    // Add-ons: the mock add-on shape. Ids are not compared: admins can add/reorder/deactivate add-ons since S3B
    // (exact seeded add-on ids are checked by `npm run seed:parity` on fresh databases).
    for (const a of s.addons) {
      assert.deepEqual(Object.keys(a).sort(), ['descriptionAr', 'descriptionEn', 'durationMinutes', 'id', 'nameAr', 'nameEn', 'price']); // En copies added for the English site
      assert.ok(hasArabic(a.nameAr) && hasArabic(a.descriptionAr));
      assert.ok(typeof a.price === 'number' && Number.isInteger(a.durationMinutes));
    }
  }
});

const SMOKE_SLUG = 'zz-smoke-service';
let smokeServiceId;

await check('admin create service (inactive, fixed slug) -> 201, or 409 SERVICE_SLUG_TAKEN if it exists', async () => {
  const body = {
    slug: SMOKE_SLUG, categoryId: 'cat-aromatherapy', nameAr: '  خدمة اختبار  ', shortDescriptionAr: 'وصف قصير',
    descriptionAr: 'وصف كامل', price: 100.5, durationMinutes: 30, active: false,
  };
  const { status, json } = await call('POST', '/services', { token, body });
  if (status === 201) {
    assert.equal(json.nameAr, 'خدمة اختبار');
    assert.equal(json.category, 'العلاج العطري');
    assert.equal(json.price, 100.5);
    assert.equal('originalPrice' in json, false);
    assert.deepEqual(json.addons, []);
    console.log('      (created fresh)');
  } else {
    assert.equal(status, 409);
    assert.equal(json.error.code, 'SERVICE_SLUG_TAKEN');
    console.log('      (already existed from a previous run)');
  }
  const adminList = await call('GET', '/services', { token });
  smokeServiceId = adminList.json.find((s) => s.slug === SMOKE_SLUG)?.id;
  assert.ok(smokeServiceId, 'admin list includes inactive services');
  const publicList = await call('GET', '/services');
  assert.equal(publicList.json.some((s) => s.slug === SMOKE_SLUG), false, 'inactive service hidden from public list');
  const publicGet = await call('GET', `/services/${smokeServiceId}`);
  assert.equal(publicGet.status, 404);
});

await check('admin PATCH service price round-trip (2 decimals) and originalPrice null', async () => {
  const a = await call('PATCH', `/services/${smokeServiceId}`, { token, body: { price: 199.99, originalPrice: 250 } });
  assert.equal(a.status, 200);
  assert.equal(a.json.price, 199.99);
  assert.equal(a.json.originalPrice, 250);
  const b = await call('PATCH', `/services/${smokeServiceId}`, { token, body: { price: 100.5, originalPrice: null } });
  assert.equal(b.json.price, 100.5);
  assert.equal('originalPrice' in b.json, false);
});

await check('services: unknown field 400, >2 decimals 400, unknown id 404, unknown category 400, duplicate slug 409', async () => {
  const unknownField = await call('PATCH', `/services/${smokeServiceId}`, { token, body: { rating: 5 } });
  assert.equal(unknownField.status, 400);
  assert.deepEqual(unknownField.json.error.details.fields, [{ field: 'rating', errors: ['whitelistValidation'] }]);
  const decimals = await call('PATCH', `/services/${smokeServiceId}`, { token, body: { price: 10.123 } });
  assert.equal(decimals.status, 400);
  assert.equal(decimals.json.error.details.fields[0].field, 'price');
  const missing = await call('PATCH', '/services/nope', { token, body: { price: 1 } });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'SERVICE_NOT_FOUND');
  const badCategory = await call('PATCH', `/services/${smokeServiceId}`, { token, body: { categoryId: 'cat-nope' } });
  assert.equal(badCategory.status, 400);
  assert.equal(badCategory.json.error.code, 'CATEGORY_NOT_FOUND');
  const dupSlug = await call('PATCH', `/services/${smokeServiceId}`, { token, body: { slug: 'moroccan-royal-bath' } });
  assert.equal(dupSlug.status, 409);
  assert.equal(dupSlug.json.error.code, 'SERVICE_SLUG_TAKEN');
});

// ───────────── W1 S3A: service highlights (benefits / includes) ─────────────
// All writes go to the inactive test service, never to seeded services.
const hl = (path = '') => `/services/${smokeServiceId}/highlights${path}`;
const stamp = Date.now();
let benefitId;
let includeId;

await check('admin creates a BENEFIT (trimmed, empty textEn -> null) and an INCLUDE (with textEn)', async () => {
  const b = await call('POST', hl(), { token, body: { kind: 'BENEFIT', textAr: `  فائدة اختبار ${stamp}  `, textEn: '' } });
  assert.equal(b.status, 201);
  assert.equal(b.json.kind, 'BENEFIT');
  assert.equal(b.json.textAr, `فائدة اختبار ${stamp}`);
  assert.equal(b.json.textEn, null);
  assert.equal(b.json.active, true);
  benefitId = b.json.id;
  const i = await call('POST', hl(), { token, body: { kind: 'INCLUDE', textAr: `محتوى اختبار ${stamp}`, textEn: `Test kit item ${stamp}` } });
  assert.equal(i.status, 201);
  assert.equal(i.json.kind, 'INCLUDE');
  assert.equal(i.json.textEn, `Test kit item ${stamp}`);
  includeId = i.json.id;
});

await check('admin updates both kinds; kind is immutable (400)', async () => {
  const b = await call('PATCH', hl(`/${benefitId}`), { token, body: { textAr: `فائدة معدلة ${stamp}`, textEn: `Edited benefit ${stamp}` } });
  assert.equal(b.status, 200);
  assert.equal(b.json.textAr, `فائدة معدلة ${stamp}`);
  assert.equal(b.json.textEn, `Edited benefit ${stamp}`);
  const i = await call('PATCH', hl(`/${includeId}`), { token, body: { textEn: null, sortOrder: 7 } });
  assert.equal(i.status, 200);
  assert.equal(i.json.textEn, null);
  assert.equal(i.json.sortOrder, 7);
  const kind = await call('PATCH', hl(`/${benefitId}`), { token, body: { kind: 'INCLUDE' } });
  assert.equal(kind.status, 400);
});

await check('reorder: full id list sets 1..n; partial list -> 400 HIGHLIGHT_ORDER_MISMATCH', async () => {
  const svc = await call('GET', `/services/${smokeServiceId}`, { token });
  const ids = svc.json.highlights.filter((h) => h.kind === 'BENEFIT').map((h) => h.id).reverse();
  const ok = await call('PUT', hl('/order'), { token, body: { kind: 'BENEFIT', ids } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.map((h) => [h.id, h.sortOrder]), ids.map((id, n) => [id, n + 1]));
  const bad = await call('PUT', hl('/order'), { token, body: { kind: 'BENEFIT', ids: [ids[0]].concat(ids.length > 1 ? [] : ['nope']) } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'HIGHLIGHT_ORDER_MISMATCH');
});

await check('highlight validation: invalid kind, missing/blank Arabic text -> 400 with field codes', async () => {
  const kind = await call('POST', hl(), { token, body: { kind: 'FEATURE', textAr: 'نص' } });
  assert.equal(kind.status, 400);
  assert.deepEqual(kind.json.error.details.fields, [{ field: 'kind', errors: ['isIn'] }]);
  const missing = await call('POST', hl(), { token, body: { kind: 'BENEFIT' } });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error.details.fields[0].field, 'textAr');
  const blank = await call('POST', hl(), { token, body: { kind: 'BENEFIT', textAr: '   ' } });
  assert.equal(blank.status, 400);
  assert.deepEqual(blank.json.error.details.fields, [{ field: 'textAr', errors: ['minLength'] }]);
});

await check('unknown service -> 404 SERVICE_NOT_FOUND; unknown or foreign highlight -> 404 HIGHLIGHT_NOT_FOUND', async () => {
  const svc = await call('POST', '/services/nope/highlights', { token, body: { kind: 'BENEFIT', textAr: 'نص' } });
  assert.equal(svc.status, 404);
  assert.equal(svc.json.error.code, 'SERVICE_NOT_FOUND');
  const missing = await call('PATCH', hl('/nope'), { token, body: { active: false } });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'HIGHLIGHT_NOT_FOUND');
  const foreign = await call('PATCH', hl('/srv-1-benefit-1'), { token, body: { active: false } });
  assert.equal(foreign.status, 404, 'a seeded highlight of another service must not be reachable here');
});

await check('deactivated highlight is hidden from public details, still visible to admin; no DELETE route', async () => {
  const off = await call('PATCH', hl(`/${benefitId}`), { token, body: { active: false } });
  assert.equal(off.status, 200);
  assert.equal(off.json.active, false);
  const del = await call('DELETE', hl(`/${benefitId}`), { token });
  assert.equal(del.status, 404, 'hard delete is not exposed');
  // Briefly make the test service public to check what anonymous callers see; always switch it back.
  await call('PATCH', `/services/${smokeServiceId}`, { token, body: { active: true } });
  try {
    const pub = await call('GET', `/services/${smokeServiceId}`);
    assert.equal(pub.status, 200);
    assert.equal(pub.json.benefits.includes(`فائدة معدلة ${stamp}`), false);
    assert.ok(pub.json.includes.includes(`محتوى اختبار ${stamp}`));
    assert.ok(pub.json.highlights.every((h) => h.active === true));
    assert.equal(pub.json.highlights.some((h) => h.id === benefitId), false);
    assert.ok(pub.json.benefits.every((t) => typeof t === 'string') && pub.json.includes.every((t) => typeof t === 'string'));
  } finally {
    await call('PATCH', `/services/${smokeServiceId}`, { token, body: { active: false } });
  }
  const admin = await call('GET', `/services/${smokeServiceId}`, { token });
  assert.equal(admin.json.active, false);
  assert.ok(admin.json.highlights.some((h) => h.id === benefitId && h.active === false));
});

await check('public highlights[] is additive: textAr/textEn per item, benefits/includes unchanged', async () => {
  const { json } = await call('GET', '/services/srv-1');
  assert.deepEqual(json.benefits, json.highlights.filter((h) => h.kind === 'BENEFIT').map((h) => h.textAr));
  assert.deepEqual(json.includes, json.highlights.filter((h) => h.kind === 'INCLUDE').map((h) => h.textAr));
  for (const h of json.highlights) {
    assert.deepEqual(Object.keys(h).sort(), ['active', 'id', 'kind', 'serviceId', 'sortOrder', 'textAr', 'textEn']);
  }
});

// ───────────── W1 S3B: service add-ons ─────────────
// All writes go to the inactive test service, never to seeded services/add-ons.
const ad = (path = '') => `/services/${smokeServiceId}/addons${path}`;
let addonA;
let addonB;

await check('admin creates add-ons (201, trimmed, money 2dp, empty nameEn -> null, default order at the end)', async () => {
  const before = await call('GET', ad(), { token });
  assert.equal(before.status, 200);
  const a = await call('POST', ad(), {
    token,
    body: { nameAr: `  إضافة اختبار ${stamp}  `, nameEn: '', descriptionAr: 'وصف الإضافة', price: 45.5, durationMinutes: 15 },
  });
  assert.equal(a.status, 201);
  assert.equal(a.json.nameAr, `إضافة اختبار ${stamp}`);
  assert.equal(a.json.nameEn, null);
  assert.equal(a.json.price, 45.5);
  assert.equal(a.json.active, true);
  assert.equal(a.json.serviceId, smokeServiceId);
  assert.deepEqual(Object.keys(a.json).sort(), [
    'active', 'descriptionAr', 'descriptionEn', 'durationMinutes', 'id', 'nameAr', 'nameEn', 'price', 'serviceId', 'sortOrder',
  ]);
  addonA = a.json.id;
  const b = await call('POST', ad(), {
    token,
    body: { nameAr: `إضافة ثانية ${stamp}`, nameEn: `Second add-on ${stamp}`, descriptionAr: 'وصف', descriptionEn: 'Desc', price: 20, durationMinutes: 0 },
  });
  assert.equal(b.status, 201);
  assert.ok(b.json.sortOrder > a.json.sortOrder);
  addonB = b.json.id;
});

await check('admin updates names, descriptions, price, duration, sortOrder', async () => {
  const u = await call('PATCH', ad(`/${addonA}`), {
    token,
    body: { nameAr: `إضافة معدلة ${stamp}`, nameEn: `Edited add-on ${stamp}`, descriptionAr: 'وصف معدل', descriptionEn: 'Edited', price: 99.99, durationMinutes: 30, sortOrder: 50 },
  });
  assert.equal(u.status, 200);
  assert.equal(u.json.nameAr, `إضافة معدلة ${stamp}`);
  assert.equal(u.json.nameEn, `Edited add-on ${stamp}`);
  assert.equal(u.json.descriptionEn, 'Edited');
  assert.equal(u.json.price, 99.99);
  assert.equal(u.json.durationMinutes, 30);
  assert.equal(u.json.sortOrder, 50);
  const clear = await call('PATCH', ad(`/${addonA}`), { token, body: { nameEn: null, descriptionEn: '' } });
  assert.equal(clear.json.nameEn, null);
  assert.equal(clear.json.descriptionEn, null);
});

await check('add-on reorder: full list sets 1..n; partial list -> 400 ADDON_ORDER_MISMATCH', async () => {
  const list = await call('GET', ad(), { token });
  const ids = list.json.map((x) => x.id).reverse();
  const ok = await call('PUT', ad('/order'), { token, body: { ids } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.map((x) => [x.id, x.sortOrder]), ids.map((id, n) => [id, n + 1]));
  const after = await call('GET', ad(), { token });
  assert.deepEqual(after.json.map((x) => x.id), ids, 'admin list follows the new order');
  const bad = await call('PUT', ad('/order'), { token, body: { ids: [ids[0]] } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'ADDON_ORDER_MISMATCH');
});

await check('add-on validation: >2 decimals, negative price, missing/blank Arabic, unknown field -> 400 with field codes', async () => {
  const dec = await call('PATCH', ad(`/${addonA}`), { token, body: { price: 1.234 } });
  assert.equal(dec.status, 400);
  // class-validator reports IsNumber({ maxDecimalPlaces }) failures under the `isNumber` constraint.
  assert.deepEqual(dec.json.error.details.fields, [{ field: 'price', errors: ['isNumber'] }]);
  const neg = await call('PATCH', ad(`/${addonA}`), { token, body: { price: -1 } });
  assert.deepEqual(neg.json.error.details.fields, [{ field: 'price', errors: ['min'] }]);
  const missing = await call('POST', ad(), { token, body: { descriptionAr: 'وصف', price: 1, durationMinutes: 5 } });
  assert.equal(missing.status, 400);
  assert.ok(missing.json.error.details.fields.some((f) => f.field === 'nameAr'));
  const blank = await call('POST', ad(), { token, body: { nameAr: 'اسم', descriptionAr: '   ', price: 1, durationMinutes: 5 } });
  assert.deepEqual(blank.json.error.details.fields, [{ field: 'descriptionAr', errors: ['minLength'] }]);
  const unknown = await call('PATCH', ad(`/${addonA}`), { token, body: { serviceId: 'srv-1' } });
  assert.equal(unknown.status, 400, 'serviceId cannot be moved via PATCH');
  const nullRequired = await call('PATCH', ad(`/${addonA}`), { token, body: { price: null } });
  assert.equal(nullRequired.status, 400);
});

await check('add-ons: unknown service 404, unknown add-on 404, another service\'s add-on 404 (ownership)', async () => {
  const svc = await call('GET', '/services/nope/addons', { token });
  assert.equal(svc.status, 404);
  assert.equal(svc.json.error.code, 'SERVICE_NOT_FOUND');
  const missing = await call('PATCH', ad('/nope'), { token, body: { active: false } });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'ADDON_NOT_FOUND');
  const foreign = await call('PATCH', ad('/add-1'), { token, body: { active: false } });
  assert.equal(foreign.status, 404, 'seeded add-on of srv-1 is not reachable through another service');
  assert.equal(foreign.json.error.code, 'ADDON_NOT_FOUND');
  const seeded = await call('GET', '/services/srv-1/addons', { token });
  assert.deepEqual(seeded.json.slice(0, 2).map((x) => x.id), ['add-1', 'add-2']);
});

await check('add-on deactivate/activate: admin sees inactive; public sees active only in the mock shape; no DELETE', async () => {
  const off = await call('PATCH', ad(`/${addonB}`), { token, body: { active: false } });
  assert.equal(off.status, 200);
  assert.equal(off.json.active, false);
  const admin = await call('GET', ad(), { token });
  assert.ok(admin.json.some((x) => x.id === addonB && x.active === false));
  const del = await call('DELETE', ad(`/${addonB}`), { token });
  assert.equal(del.status, 404, 'hard delete is not exposed');
  const anon = await call('GET', ad());
  assert.equal(anon.status, 401, 'admin read path requires a token');
  const staff = await call('GET', ad(), { token: signTestJwt({ sub: 'smoke-staff', role: 'STAFF' }) });
  assert.equal(staff.status, 403);
  await call('PATCH', `/services/${smokeServiceId}`, { token, body: { active: true } });
  try {
    const pub = await call('GET', `/services/${smokeServiceId}`);
    assert.equal(pub.status, 200);
    assert.equal(pub.json.addons.some((x) => x.id === addonB), false, 'inactive add-on hidden from public');
    const visibleA = pub.json.addons.find((x) => x.id === addonA);
    assert.deepEqual(visibleA, { id: addonA, nameAr: `إضافة معدلة ${stamp}`, nameEn: null, price: 99.99, durationMinutes: 30, descriptionAr: 'وصف معدل', descriptionEn: null });
  } finally {
    await call('PATCH', `/services/${smokeServiceId}`, { token, body: { active: false } });
  }
  const on = await call('PATCH', ad(`/${addonB}`), { token, body: { active: true } });
  assert.equal(on.json.active, true);
  const offAgain = await call('PATCH', ad(`/${addonB}`), { token, body: { active: false } });
  assert.equal(offAgain.json.active, false);
});

await check('GET /service-categories: public sees active only, admin token sees all; Arabic names', async () => {
  const pub = await call('GET', '/service-categories');
  const admin = await call('GET', '/service-categories', { token });
  assert.equal(pub.status, 200);
  assert.equal(admin.status, 200);
  assert.ok(pub.json.every((c) => c.active === true));
  assert.ok(admin.json.length >= pub.json.length);
  for (const c of pub.json) {
    assert.deepEqual(Object.keys(c).sort(), ['active', 'groupKey', 'id', 'imageUrl', 'nameAr', 'nameEn', 'slug', 'sortOrder'], 'public shape (site: + groupKey, imageUrl)');
  }
  for (const c of admin.json) {
    // Admin shape = public fields + service counts (S4).
    assert.deepEqual(Object.keys(c).sort(), ['active', 'activeServicesCount', 'groupKey', 'id', 'imageUrl', 'nameAr', 'nameEn', 'servicesCount', 'slug', 'sortOrder']);
    assert.ok(hasArabic(c.nameAr));
  }
  assert.ok(pub.json.some((c) => c.id === 'cat-royal-bath' && c.nameAr === 'الحمام الملكي'));
});

// ───────────── W1 S4: service category management ─────────────
// Writes go to one fixed test category (`zz-smoke-category`, left inactive) and the inactive test service.
const SMOKE_CAT_SLUG = 'zz-smoke-category';
let smokeCatId;

await check('admin creates a category (201, trimmed, default order last) or 409 CATEGORY_SLUG_TAKEN if it exists', async () => {
  const c = await call('POST', '/service-categories', {
    token,
    body: { slug: SMOKE_CAT_SLUG, nameAr: '  تصنيف اختبار  ', nameEn: '', active: false },
  });
  if (c.status === 201) {
    assert.equal(c.json.nameAr, 'تصنيف اختبار');
    assert.equal(c.json.nameEn, null);
    assert.equal(c.json.servicesCount, 0);
    console.log('      (created fresh)');
  } else {
    assert.equal(c.status, 409);
    assert.equal(c.json.error.code, 'CATEGORY_SLUG_TAKEN');
    console.log('      (already existed from a previous run)');
  }
  const admin = await call('GET', '/service-categories', { token });
  smokeCatId = admin.json.find((x) => x.slug === SMOKE_CAT_SLUG)?.id;
  assert.ok(smokeCatId);
});

await check('category update: names, slug change + revert; duplicate slug 409; validation 400; unknown id 404', async () => {
  const u = await call('PATCH', `/service-categories/${smokeCatId}`, {
    token,
    body: { nameAr: `تصنيف معدل ${stamp}`, nameEn: `Edited ${stamp}`, slug: `${SMOKE_CAT_SLUG}-tmp` },
  });
  assert.equal(u.status, 200);
  assert.equal(u.json.nameEn, `Edited ${stamp}`);
  assert.equal(u.json.slug, `${SMOKE_CAT_SLUG}-tmp`);
  const back = await call('PATCH', `/service-categories/${smokeCatId}`, { token, body: { slug: SMOKE_CAT_SLUG, nameEn: null } });
  assert.equal(back.json.slug, SMOKE_CAT_SLUG);
  assert.equal(back.json.nameEn, null);
  const dupCreate = await call('POST', '/service-categories', { token, body: { slug: 'royal-bath', nameAr: 'مكرر' } });
  assert.equal(dupCreate.status, 409);
  assert.equal(dupCreate.json.error.code, 'CATEGORY_SLUG_TAKEN');
  const dupPatch = await call('PATCH', `/service-categories/${smokeCatId}`, { token, body: { slug: 'royal-bath' } });
  assert.equal(dupPatch.status, 409);
  const badSlug = await call('POST', '/service-categories', { token, body: { slug: 'Bad Slug', nameAr: 'اسم' } });
  assert.deepEqual(badSlug.json.error.details.fields, [{ field: 'slug', errors: ['matches'] }]);
  const blank = await call('PATCH', `/service-categories/${smokeCatId}`, { token, body: { nameAr: '   ' } });
  assert.deepEqual(blank.json.error.details.fields, [{ field: 'nameAr', errors: ['minLength'] }]);
  const nullName = await call('PATCH', `/service-categories/${smokeCatId}`, { token, body: { nameAr: null } });
  assert.equal(nullName.status, 400);
  const unknownField = await call('PATCH', `/service-categories/${smokeCatId}`, { token, body: { servicesCount: 3 } });
  assert.equal(unknownField.status, 400);
  const missing = await call('PATCH', '/service-categories/nope', { token, body: { nameAr: 'اسم' } });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'CATEGORY_NOT_FOUND');
});

await check('category reorder: full list sets 1..n (then every original sortOrder is restored); partial -> 400', async () => {
  const before = (await call('GET', '/service-categories', { token })).json;
  const ids = before.map((c) => c.id).reverse();
  try {
    const ok = await call('PUT', '/service-categories/order', { token, body: { ids } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.map((c) => [c.id, c.sortOrder]), ids.map((id, n) => [id, n + 1]));
    const listed = (await call('GET', '/service-categories', { token })).json.map((c) => c.id);
    assert.deepEqual(listed, ids, 'admin list follows the new order');
    const bad = await call('PUT', '/service-categories/order', { token, body: { ids: ids.slice(1) } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, 'CATEGORY_ORDER_MISMATCH');
  } finally {
    for (const c of before) await call('PATCH', `/service-categories/${c.id}`, { token, body: { sortOrder: c.sortOrder } });
  }
  const after = (await call('GET', '/service-categories', { token })).json;
  assert.deepEqual(after.map((c) => [c.id, c.sortOrder]), before.map((c) => [c.id, c.sortOrder]), 'seeded sortOrder restored');
});

await check('deactivation policy: refuse while active services exist; no cascade, no reassignment; public/admin visibility', async () => {
  // Move the inactive test service into the inactive test category (allowed: inactive service).
  const moved = await call('PATCH', `/services/${smokeServiceId}`, { token, body: { categoryId: smokeCatId, active: false } });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.categoryId, smokeCatId);
  try {
    // An active service cannot live in an inactive category.
    const activateSvc = await call('PATCH', `/services/${smokeServiceId}`, { token, body: { active: true } });
    assert.equal(activateSvc.status, 400);
    assert.equal(activateSvc.json.error.code, 'CATEGORY_INACTIVE');
    // Inactive category: hidden from public, visible to admin with counts.
    assert.equal((await call('GET', '/service-categories')).json.some((c) => c.id === smokeCatId), false);
    const adminCat = (await call('GET', '/service-categories', { token })).json.find((c) => c.id === smokeCatId);
    assert.equal(adminCat.active, false);
    assert.ok(adminCat.servicesCount >= 1);
    assert.equal(adminCat.activeServicesCount, 0);
    // Activate category, then service -> publicly visible under that category.
    assert.equal((await call('PATCH', `/service-categories/${smokeCatId}`, { token, body: { active: true } })).status, 200);
    assert.equal((await call('PATCH', `/services/${smokeServiceId}`, { token, body: { active: true } })).status, 200);
    const pubSvc = await call('GET', `/services/${smokeServiceId}`);
    assert.equal(pubSvc.status, 200);
    assert.equal(pubSvc.json.categoryId, smokeCatId);
    // Deactivating a category with active services is refused and lists them.
    const refused = await call('PATCH', `/service-categories/${smokeCatId}`, { token, body: { active: false } });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error.code, 'CATEGORY_HAS_ACTIVE_SERVICES');
    assert.ok(refused.json.error.details.activeServiceIds.includes(smokeServiceId));
    // Deactivate the service first, then the category succeeds; the service is untouched (no cascade/reassignment).
    assert.equal((await call('PATCH', `/services/${smokeServiceId}`, { token, body: { active: false } })).status, 200);
    const off = await call('PATCH', `/service-categories/${smokeCatId}`, { token, body: { active: false } });
    assert.equal(off.status, 200);
    assert.equal(off.json.active, false);
    const svcAfter = await call('GET', `/services/${smokeServiceId}`, { token });
    assert.equal(svcAfter.status, 200);
    assert.equal(svcAfter.json.categoryId, smokeCatId, 'service keeps its category');
    assert.equal(svcAfter.json.category, adminCat.nameAr);
    assert.equal((await call('GET', `/services/${smokeServiceId}`)).status, 404, 'hidden from public');
  } finally {
    // Restore: test service inactive in its original category; test category inactive.
    await call('PATCH', `/services/${smokeServiceId}`, { token, body: { active: false } });
    await call('PATCH', `/services/${smokeServiceId}`, { token, body: { categoryId: 'cat-aromatherapy' } });
    await call('PATCH', `/service-categories/${smokeCatId}`, { token, body: { active: false } });
  }
  const restored = await call('GET', `/services/${smokeServiceId}`, { token });
  assert.equal(restored.json.categoryId, 'cat-aromatherapy');
  assert.equal(restored.json.active, false);
});

await check('categories: no DELETE route; write routes need ADMIN (401 anonymous, 403 staff)', async () => {
  const del = await call('DELETE', `/service-categories/${smokeCatId}`, { token });
  assert.equal(del.status, 404);
  const anon = await call('POST', '/service-categories', { body: { slug: 'zz-anon', nameAr: 'اسم' } });
  assert.equal(anon.status, 401);
  const staff = await call('PATCH', `/service-categories/${smokeCatId}`, {
    token: signTestJwt({ sub: 'smoke-staff', role: 'STAFF' }),
    body: { nameAr: 'اسم' },
  });
  assert.equal(staff.status, 403);
  // Seeded categories are all still active and seeded services still appear publicly.
  const pubCats = (await call('GET', '/service-categories')).json.map((c) => c.id);
  for (const id of ['cat-royal-bath', 'cat-therapeutic-massage', 'cat-maternity-care', 'cat-skin-care', 'cat-aromatherapy']) {
    assert.ok(pubCats.includes(id), `${id} still public`);
  }
});

// ───────────── W1 S5A: packages (read only) ─────────────
const mockPackages = JSON.parse(readFileSync(new URL('../prisma/seed-data/packages.json', import.meta.url), 'utf8'));
const PKG_KEYS = ['id', 'slug', 'nameAr', 'nameEn', 'price', 'savings', 'durationMinutes', 'serviceIds', 'serviceNames',
  'description', 'badgeText', 'active', 'featured'];

await check('public GET /packages: seeded ids in seed order, SpaPackage contract, derived savings, current service names', async () => {
  const [pub, svcs] = await Promise.all([call('GET', '/packages'), call('GET', '/services', { token })]);
  assert.equal(pub.status, 200);
  const nameById = new Map(svcs.json.map((s) => [s.id, s.nameAr]));
  const seededIds = pub.json.filter((p) => p.id.startsWith('pkg-')).map((p) => p.id);
  assert.deepEqual(seededIds, mockPackages.map((m) => m.id).filter((id) => seededIds.includes(id)));
  assert.ok(seededIds.length === 3, 'all three seeded packages are public in the current data');
  for (const p of pub.json) {
    for (const key of PKG_KEYS) assert.ok(key in p, `${p.id}.${key}`);
    assert.equal('services' in p, false, 'admin fields not public');
    assert.ok(p.active === true);
    assert.ok(hasArabic(p.nameAr) && hasArabic(p.description));
    assert.deepEqual(p.serviceNames, p.serviceIds.map((id) => nameById.get(id)), 'names come from current services');
    assert.equal(p.savings, 'originalPrice' in p ? Math.max(0, Math.round((p.originalPrice - p.price) * 100) / 100) : 0);
  }
  const pkg1 = pub.json.find((p) => p.id === 'pkg-1');
  assert.deepEqual(pkg1.serviceIds, ['srv-2', 'srv-5', 'srv-8'], 'membership and order preserved');
  assert.equal(pkg1.badgeText, 'الأكثر اختياراً');
});

await check('package detail by id and by slug; unknown -> 404 PACKAGE_NOT_FOUND; no DELETE route', async () => {
  const byId = await call('GET', '/packages/pkg-2');
  const bySlug = await call('GET', '/packages/full-spa-day');
  assert.equal(byId.status, 200);
  assert.deepEqual(bySlug.json, byId.json);
  const missing = await call('GET', '/packages/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'PACKAGE_NOT_FOUND');
  // S5B added POST/PATCH/PUT (checked below); hard delete must still not exist.
  assert.equal((await call('DELETE', '/packages/pkg-1', { token })).status, 404, 'DELETE /packages/:id must not exist');
});

await check('admin GET /packages: all packages + services availability, totals, hasUnavailableServices', async () => {
  const admin = await call('GET', '/packages', { token });
  assert.equal(admin.status, 200);
  const pkg1 = admin.json.find((p) => p.id === 'pkg-1');
  assert.deepEqual(pkg1.services.map((s) => s.id), pkg1.serviceIds);
  assert.equal(pkg1.servicesTotalPrice, Math.round(pkg1.services.reduce((a, s) => a + s.price, 0) * 100) / 100);
  assert.equal(pkg1.servicesTotalDuration, pkg1.services.reduce((a, s) => a + s.durationMinutes, 0));
  assert.equal(pkg1.durationMinutes, 120, 'admin-set duration, independent of services total');
  assert.equal(pkg1.hasUnavailableServices, pkg1.services.some((s) => !s.available));
});

await check('package visibility is consistent (read only): public list = active packages without unavailable services', async () => {
  // Replaces the S5A check that toggled seeded srv-8. Seeded services/packages are only read here; the
  // "service becomes unavailable -> package hidden" case is exercised on the test fixtures in the S5B Q1 check.
  const [pub, admin] = await Promise.all([call('GET', '/packages'), call('GET', '/packages', { token })]);
  const expected = admin.json.filter((p) => p.active && !p.hasUnavailableServices).map((p) => p.id);
  assert.deepEqual(pub.json.map((p) => p.id), expected);
  for (const p of admin.json.filter((x) => !expected.includes(x.id))) {
    assert.equal((await call('GET', `/packages/${p.slug}`)).status, 404, `${p.slug} hidden from visitors`);
  }
});

// ───────────── W1 S5B: package writes ─────────────
// Fixtures only: `zz-smoke-package` (kept inactive) and `zz-smoke-service` (restored to its original state).
// Seeded packages and services are only read; they are snapshotted here and compared at the end.
const SMOKE_PKG_SLUG = 'zz-smoke-package';
const seededPkgSnapshot = JSON.stringify((await call('GET', '/packages', { token })).json.filter((p) => p.id.startsWith('pkg-')));
const seededSvcSnapshot = JSON.stringify((await call('GET', '/services', { token })).json.filter((s) => s.id.startsWith('srv-')));
const PKG_BASELINE = {
  nameAr: 'باقة اختبار', nameEn: null, descriptionAr: 'وصف باقة الاختبار', descriptionEn: null, badgeAr: null, badgeEn: null,
  price: 300, originalPrice: 400, durationMinutes: 90, featured: false, active: false,
};
const smokeSvcOriginalActive = (await call('GET', `/services/${smokeServiceId}`, { token })).json.active;
let smokePkgId;

/** Runs every cleanup step even if an earlier one fails; rethrows the first failure afterwards. */
async function cleanup(...steps) {
  const errors = [];
  for (const step of steps) {
    try {
      await step();
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length) throw errors[0];
}
/** Baseline: inactive, known fields, services [zz-smoke-service, srv-1]. Valid in any state (inactive => no activation check). */
const restorePackageBaseline = async () => {
  const r = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { ...PKG_BASELINE, serviceIds: [smokeServiceId, 'srv-1'] } });
  if (r.status !== 200) throw new Error(`zz-smoke-package baseline restore failed: ${r.status} ${JSON.stringify(r.json)}`);
};
const restoreSmokeService = async () => {
  const r = await call('PATCH', `/services/${smokeServiceId}`, { token, body: { active: smokeSvcOriginalActive } });
  if (r.status !== 200) throw new Error(`zz-smoke-service restore failed: ${r.status} ${JSON.stringify(r.json)}`);
};

await check('fixture: create inactive draft with an unavailable service (Q3) -> 201, or 409 if it exists; reset to baseline', async () => {
  const c = await call('POST', '/packages', {
    token,
    body: { ...PKG_BASELINE, nameAr: '  باقة اختبار  ', slug: SMOKE_PKG_SLUG, serviceIds: [smokeServiceId, 'srv-1'] },
  });
  if (c.status === 201) {
    assert.equal(c.json.nameAr, 'باقة اختبار', 'trimmed');
    assert.equal(c.json.active, false);
    assert.equal(c.json.hasUnavailableServices, true, 'draft may contain an unavailable service');
    console.log('      (created fresh)');
  } else {
    assert.equal(c.status, 409);
    assert.equal(c.json.error.code, 'PACKAGE_SLUG_TAKEN');
    console.log('      (already existed from a previous run)');
  }
  smokePkgId = (await call('GET', `/packages/${SMOKE_PKG_SLUG}`, { token })).json.id;
  assert.ok(smokePkgId);
  await restorePackageBaseline(); // known starting values for every check below, whatever a previous run left
  const base = (await call('GET', `/packages/${smokePkgId}`, { token })).json;
  assert.deepEqual([base.active, base.price, base.originalPrice, base.serviceIds], [false, 300, 400, [smokeServiceId, 'srv-1']]);
  assert.equal((await call('GET', `/packages/${SMOKE_PKG_SLUG}`)).status, 404, 'inactive package hidden from visitors');
});

await check('package validation codes (slug, D2 price on final values, D3 services, decimals, duration, null, unknown field)', async () => {
  try {
    const dupSlug = await call('POST', '/packages', {
      token,
      body: { ...PKG_BASELINE, slug: 'relax-escape', serviceIds: [smokeServiceId, 'srv-1'] },
    });
    assert.equal(dupSlug.status, 409);
    assert.equal(dupSlug.json.error.code, 'PACKAGE_SLUG_TAKEN');
    const badSlug = await call('POST', '/packages', { token, body: { ...PKG_BASELINE, slug: 'Bad Slug', serviceIds: ['srv-1', 'srv-2'] } });
    assert.deepEqual(badSlug.json.error.details.fields, [{ field: 'slug', errors: ['matches'] }]);
    const origEq = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { price: 400, originalPrice: 400 } });
    assert.equal(origEq.json.error.code, 'PACKAGE_ORIGINAL_PRICE_INVALID');
    const priceAboveStoredOrig = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { price: 500 } });
    assert.equal(priceAboveStoredOrig.json.error.code, 'PACKAGE_ORIGINAL_PRICE_INVALID', 'checked against the stored originalPrice (400)');
    const origBelowStoredPrice = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { originalPrice: 250 } });
    assert.equal(origBelowStoredPrice.json.error.code, 'PACKAGE_ORIGINAL_PRICE_INVALID', 'checked against the stored price (300)');
    const oneService = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { serviceIds: ['srv-1'] } });
    assert.equal(oneService.json.error.code, 'PACKAGE_MIN_SERVICES');
    const dup = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { serviceIds: ['srv-1', 'srv-1'] } });
    assert.deepEqual(dup.json.error.details.fields, [{ field: 'serviceIds', errors: ['arrayUnique'] }]);
    const unknown = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { serviceIds: ['srv-1', 'srv-nope'] } });
    assert.equal(unknown.json.error.code, 'PACKAGE_SERVICE_NOT_FOUND');
    assert.deepEqual(unknown.json.error.details.missingServiceIds, ['srv-nope']);
    const decimals = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { price: 10.555 } });
    assert.equal(decimals.json.error.details.fields[0].field, 'price');
    const duration = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { durationMinutes: 10 } });
    assert.deepEqual(duration.json.error.details.fields, [{ field: 'durationMinutes', errors: ['min'] }]);
    assert.equal((await call('PATCH', `/packages/${smokePkgId}`, { token, body: { nameAr: null } })).status, 400);
    assert.equal((await call('PATCH', `/packages/${smokePkgId}`, { token, body: { serviceIds: null } })).status, 400);
    assert.equal((await call('PATCH', `/packages/${smokePkgId}`, { token, body: { savings: 5 } })).status, 400);
    const missingPkg = await call('PATCH', '/packages/nope', { token, body: { nameAr: 'اسم' } });
    assert.equal(missingPkg.status, 404);
    assert.equal(missingPkg.json.error.code, 'PACKAGE_NOT_FOUND');
  } finally {
    await cleanup(restorePackageBaseline);
  }
});

await check('package update round-trip: fields, money 2dp, originalPrice null, ordered service replacement', async () => {
  try {
    const u = await call('PATCH', `/packages/${smokePkgId}`, {
      token,
      body: { nameAr: `باقة معدلة ${stamp}`, nameEn: 'Test package', badgeAr: 'شارة', price: 250.5, originalPrice: 300.75,
        durationMinutes: 120, featured: true, serviceIds: ['srv-2', smokeServiceId, 'srv-1'] },
    });
    assert.equal(u.status, 200);
    assert.equal(u.json.nameAr, `باقة معدلة ${stamp}`);
    assert.equal(u.json.badgeText, 'شارة');
    assert.equal(u.json.price, 250.5);
    assert.equal(u.json.originalPrice, 300.75);
    assert.equal(u.json.savings, 50.25);
    assert.equal(u.json.featured, true);
    assert.deepEqual(u.json.serviceIds, ['srv-2', smokeServiceId, 'srv-1'], 'replaced in the given order');
    const cleared = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { originalPrice: null, badgeAr: null } });
    assert.equal('originalPrice' in cleared.json, false, 'explicit null removes originalPrice');
    assert.equal(cleared.json.savings, 0);
    assert.equal(cleared.json.badgeText, '');
    const omitted = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { durationMinutes: 100 } });
    assert.equal(omitted.json.nameAr, `باقة معدلة ${stamp}`, 'omitted fields keep their values');
    assert.equal(omitted.json.featured, true);
  } finally {
    await cleanup(restorePackageBaseline);
  }
});

await check('activation refused with an unavailable service (PATCH and create); no record is ever created', async () => {
  try {
    const blocked = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { active: true } });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.json.error.code, 'PACKAGE_HAS_INACTIVE_SERVICES');
    assert.deepEqual(blocked.json.error.details.unavailableServiceIds, [smokeServiceId]);
    // Uses the EXISTING fixture slug: the activation check runs before the slug check, and if it ever regressed the
    // request would still fail with PACKAGE_SLUG_TAKEN, so this can never create a package.
    const createActive = await call('POST', '/packages', {
      token,
      body: { ...PKG_BASELINE, slug: SMOKE_PKG_SLUG, active: true, serviceIds: [smokeServiceId, 'srv-1'] },
    });
    assert.equal(createActive.status, 400);
    assert.equal(createActive.json.error.code, 'PACKAGE_HAS_INACTIVE_SERVICES');
  } finally {
    await cleanup(restorePackageBaseline);
  }
});

await check('activation succeeds with two available seeded services (read only); changing to an unavailable set while active is refused', async () => {
  try {
    const on = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { serviceIds: ['srv-1', 'srv-2'], active: true } });
    assert.equal(on.status, 200);
    assert.equal(on.json.active, true);
    assert.equal((await call('GET', `/packages/${SMOKE_PKG_SLUG}`)).status, 200, 'public once active and all services available');
    const swapBlocked = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { serviceIds: [smokeServiceId, 'srv-2'] } });
    assert.equal(swapBlocked.json.error.code, 'PACKAGE_HAS_INACTIVE_SERVICES', 'service change re-checked while active');
    assert.equal((await call('PATCH', `/packages/${smokePkgId}`, { token, body: { nameAr: `باقة مفعلة ${stamp}` } })).status, 200);
  } finally {
    await cleanup(restorePackageBaseline);
  }
});

await check('Q1: a service becomes unavailable after activation -> package stays active, hidden, still editable (fixture service)', async () => {
  // Needs a service inside an ACTIVE package to become unavailable afterwards. Only the test service is used for this,
  // so no seeded service is ever modified; its original state is restored in `finally`.
  try {
    assert.equal((await call('PATCH', `/services/${smokeServiceId}`, { token, body: { active: true } })).status, 200);
    const on = await call('PATCH', `/packages/${smokePkgId}`, { token, body: { serviceIds: ['srv-1', smokeServiceId], active: true } });
    assert.equal(on.status, 200);
    assert.equal((await call('PATCH', `/services/${smokeServiceId}`, { token, body: { active: false } })).status, 200);
    assert.equal((await call('GET', `/packages/${SMOKE_PKG_SLUG}`)).status, 404, 'hidden from visitors');
    const admin = await call('GET', `/packages/${smokePkgId}`, { token });
    assert.equal(admin.json.active, true, 'not auto-deactivated');
    assert.equal(admin.json.hasUnavailableServices, true);
    assert.equal((await call('PATCH', `/packages/${smokePkgId}`, { token, body: { nameAr: `باقة مخفية ${stamp}` } })).status, 200);
  } finally {
    await cleanup(restorePackageBaseline, restoreSmokeService);
  }
});

await check('R1 concurrency: simultaneous service-list replacements never merge (5 rounds)', async () => {
  const A = ['srv-1', 'srv-2'];
  const B = ['srv-5', 'srv-6'];
  try {
    for (let round = 0; round < 5; round++) {
      const [ra, rb] = await Promise.all([
        call('PATCH', `/packages/${smokePkgId}`, { token, body: { serviceIds: A } }),
        call('PATCH', `/packages/${smokePkgId}`, { token, body: { serviceIds: B } }),
      ]);
      assert.deepEqual([ra.status, rb.status], [200, 200]);
      const final = (await call('GET', `/packages/${smokePkgId}`, { token })).json.serviceIds;
      assert.ok(JSON.stringify(final) === JSON.stringify(A) || JSON.stringify(final) === JSON.stringify(B),
        `round ${round}: expected exactly one list, got ${JSON.stringify(final)}`);
    }
  } finally {
    await cleanup(restorePackageBaseline);
  }
});

await check('package reorder: mismatch -> 400; same-order PUT returns the current order and writes nothing', async () => {
  const before = (await call('GET', '/packages', { token })).json;
  const ids = before.map((p) => p.id);
  const bad = await call('PUT', '/packages/order', { token, body: { ids: ids.slice(1) } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'PACKAGE_ORDER_MISMATCH');
  // Only rows whose sortOrder changes are written; with contiguous 1..n values this PUT changes nothing.
  // (A real reorder would rewrite seeded sortOrder values and is not exercised here.)
  if (before.every((p, i) => p.sortOrder === i + 1)) {
    const same = await call('PUT', '/packages/order', { token, body: { ids } });
    assert.equal(same.status, 200);
    assert.deepEqual(same.json.map((p) => [p.id, p.sortOrder]), before.map((p) => [p.id, p.sortOrder]));
  } else {
    console.log('      (same-order PUT skipped: current sortOrder values are not contiguous)');
  }
});

await check('package writes: ADMIN only, no DELETE; fixtures inactive; seeded packages and services unchanged', async () => {
  assert.equal((await call('POST', '/packages', { body: { ...PKG_BASELINE, slug: 'zz-anon', serviceIds: ['srv-1', 'srv-2'] } })).status, 401);
  const staff = signTestJwt({ sub: 'smoke-staff', role: 'STAFF' });
  assert.equal((await call('PATCH', `/packages/${smokePkgId}`, { token: staff, body: { nameAr: 'اسم' } })).status, 403);
  assert.equal((await call('PUT', '/packages/order', { token: staff, body: { ids: [] } })).status, 403);
  assert.equal((await call('DELETE', `/packages/${smokePkgId}`, { token })).status, 404);
  assert.equal((await call('GET', `/packages/${smokePkgId}`, { token })).json.active, false, 'zz-smoke-package inactive');
  assert.equal((await call('GET', `/services/${smokeServiceId}`, { token })).json.active, smokeSvcOriginalActive, 'zz-smoke-service restored');
  const pkgs = (await call('GET', '/packages', { token })).json;
  assert.equal(pkgs.filter((p) => p.slug.startsWith('zz-smoke-never')).length, 0, 'no stray packages');
  assert.equal(JSON.stringify(pkgs.filter((p) => p.id.startsWith('pkg-'))), seededPkgSnapshot, 'pkg-1..3 identical');
  const svcs = (await call('GET', '/services', { token })).json.filter((s) => s.id.startsWith('srv-'));
  assert.equal(JSON.stringify(svcs), seededSvcSnapshot, 'seeded services identical');
});

// ───────────── W1 closure: public visibility of cities and branches ─────────────
// Fixtures only (created once, found by name, never deleted, left INACTIVE):
//   CITY_OFF  (inactive) with BRANCH_IN_OFF (active)  -> an active branch inside an inactive city
//   CITY_EMPTY (inactive) with BRANCH_OFF (inactive)   -> switched on briefly: an active city with no active branch
// Seeded cities and branches are only read.
const CITY_OFF = 'zz مدينة اختبار موقوفة';
const CITY_EMPTY = 'zz مدينة اختبار بلا فروع';
const BRANCH_IN_OFF = 'zz فرع اختبار في مدينة موقوفة';
const BRANCH_OFF = 'zz فرع اختبار موقوف';
const clientToken = signTestJwt({ sub: 'smoke-client', role: 'CLIENT' });
const staffTokenVis = signTestJwt({ sub: 'smoke-staff', role: 'STAFF' });

async function ensureCity(nameAr) {
  const all = (await call('GET', '/cities', { token })).json;
  const found = all.find((c) => c.nameAr === nameAr);
  if (found) {
    const r = await call('PATCH', `/cities/${found.id}`, { token, body: { active: false } });
    assert.equal(r.status, 200, 'admin can edit an inactive city');
    return r.json;
  }
  const r = await call('POST', '/cities', { token, body: { nameAr, active: false, deliveryFee: 0, sortOrder: 999 } });
  assert.equal(r.status, 201);
  return r.json;
}
async function ensureBranch(cityId, nameAr, active) {
  const all = (await call('GET', '/branches', { token })).json;
  const found = all.find((b) => b.nameAr === nameAr);
  if (found) {
    const r = await call('PATCH', `/branches/${found.id}`, { token, body: { cityId, active } });
    assert.equal(r.status, 200, 'admin can edit a hidden branch');
    return r.json;
  }
  const r = await call('POST', '/branches', { token, body: { cityId, nameAr, phone: '+966500000000', addressAr: 'عنوان اختبار', active } });
  assert.equal(r.status, 201);
  return r.json;
}
const cityOff = await ensureCity(CITY_OFF);
const cityEmpty = await ensureCity(CITY_EMPTY);
const branchInOff = await ensureBranch(cityOff.id, BRANCH_IN_OFF, true);
const branchOff = await ensureBranch(cityEmpty.id, BRANCH_OFF, false);
const hiddenCityIds = [cityOff.id, cityEmpty.id];
const hiddenBranchIds = [branchInOff.id, branchOff.id];

/** Lists and single lookups as a caller who must NOT see the fixtures (visitor view). */
async function assertVisitorView(callerToken, label) {
  const cities = await call('GET', '/cities', { token: callerToken });
  assert.equal(cities.status, 200);
  assert.ok(cities.json.length >= 3, `${label}: seeded cities still listed`);
  assert.ok(cities.json.every((c) => c.active === true), `${label}: only active cities`);
  for (const id of hiddenCityIds) {
    assert.ok(!cities.json.some((c) => c.id === id), `${label}: inactive city hidden from the list`);
    const one = await call('GET', `/cities/${id}`, { token: callerToken });
    assert.deepEqual([one.status, one.json], [404, { error: { code: 'CITY_NOT_FOUND' } }], `${label}: inactive city lookup`);
  }
  const branches = await call('GET', '/branches', { token: callerToken });
  assert.equal(branches.status, 200);
  assert.ok(branches.json.some((b) => b.id === 'branch-riyadh'), `${label}: seeded branch listed`);
  assert.ok(branches.json.every((b) => b.active === true), `${label}: only active branches`);
  for (const id of hiddenBranchIds) {
    assert.ok(!branches.json.some((b) => b.id === id), `${label}: hidden branch absent from the list`);
    const one = await call('GET', `/branches/${id}`, { token: callerToken });
    assert.deepEqual([one.status, one.json], [404, { error: { code: 'BRANCH_NOT_FOUND' } }], `${label}: hidden branch lookup`);
  }
  const byCity = await call('GET', `/branches?cityId=${cityOff.id}`, { token: callerToken });
  assert.deepEqual(byCity.json, [], `${label}: ?cityId of an inactive city`);
  // Public counts only count what visitors can see.
  for (const c of cities.json) {
    assert.equal(c.branchesCount, branches.json.filter((b) => b.cityId === c.id).length, `${label}: branchesCount of ${c.id}`);
  }
}

await check('cities/branches visibility: anonymous, CLIENT and STAFF see active cities and active branches of active cities only (lists + 404 lookups)', async () => {
  await assertVisitorView(undefined, 'anonymous');
  await assertVisitorView(clientToken, 'CLIENT');
  await assertVisitorView(staffTokenVis, 'STAFF');
});

await check('cities/branches visibility: ADMIN sees every city and branch (inactive city, active branch in an inactive city, inactive branch)', async () => {
  const cities = (await call('GET', '/cities', { token })).json;
  for (const id of hiddenCityIds) {
    assert.ok(cities.some((c) => c.id === id && c.active === false), 'inactive city listed for admin');
    assert.equal((await call('GET', `/cities/${id}`, { token })).status, 200);
  }
  const branches = (await call('GET', '/branches', { token })).json;
  for (const id of hiddenBranchIds) {
    assert.ok(branches.some((b) => b.id === id), 'hidden branch listed for admin');
    assert.equal((await call('GET', `/branches/${id}`, { token })).status, 200);
  }
  assert.deepEqual((await call('GET', `/branches?cityId=${cityOff.id}`, { token })).json.map((b) => b.id), [branchInOff.id]);
  assert.equal(cities.find((c) => c.id === cityOff.id).branchesCount, 1, 'admin count includes the branch of an inactive city');
});

await check('active city with no active branch: listed publicly with branchesCount 0 (admin 1), no public branch for it; restored inactive', async () => {
  try {
    assert.equal((await call('PATCH', `/cities/${cityEmpty.id}`, { token, body: { active: true } })).status, 200);
    const pub = (await call('GET', '/cities')).json.find((c) => c.id === cityEmpty.id);
    assert.ok(pub, 'active city is public');
    assert.equal(pub.branchesCount, 0, 'public count ignores the inactive branch');
    assert.equal((await call('GET', '/cities', { token })).json.find((c) => c.id === cityEmpty.id).branchesCount, 1, 'admin count');
    assert.equal((await call('GET', `/cities/${cityEmpty.id}`)).json.branchesCount, 0, 'public single lookup count');
    assert.deepEqual((await call('GET', `/branches?cityId=${cityEmpty.id}`)).json, [], 'no public branch for that city');
    assert.equal((await call('GET', `/branches/${branchOff.id}`)).status, 404, 'inactive branch of an active city is hidden');
  } finally {
    const r = await call('PATCH', `/cities/${cityEmpty.id}`, { token, body: { active: false } });
    assert.equal(r.json?.active, false, 'fixture city restored to inactive');
  }
});

/** HS256 JWT signed with the API secret, to exercise role checks without a STAFF account. */
function signTestJwt(payload) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ ...payload, iat: now, exp: now + 300 })}`;
  const sig = createHmac('sha256', process.env.JWT_SECRET).update(unsigned).digest('base64url');
  return `${unsigned}.${sig}`;
}

await check('STAFF token on admin route -> 403 FORBIDDEN', async () => {
  const staffToken = signTestJwt({ sub: 'smoke-staff', role: 'STAFF' });
  const { status, json } = await call('PATCH', '/branches/branch-riyadh', { token: staffToken, body: { active: true } });
  assert.equal(status, 403);
  assert.deepEqual(json, { error: { code: 'FORBIDDEN' } });
});

await check('tampered token -> 401 UNAUTHENTICATED', async () => {
  const { status, json } = await call('GET', '/auth/me', { token: `${token.slice(0, -4)}AAAA` });
  assert.equal(status, 401);
  assert.deepEqual(json, { error: { code: 'UNAUTHENTICATED' } });
});

await check('6th login attempt within a minute (same IP + email) -> 429 RATE_LIMITED', async () => {
  const email = `ratelimit-${Date.now()}@relax.sa`;
  const statuses = [];
  for (let i = 0; i < 6; i += 1) {
    const { status, json } = await call('POST', '/auth/login', { body: { email, password: 'x' } });
    statuses.push(status);
    if (i === 5) assert.equal(json.error.code, 'RATE_LIMITED');
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
});

console.log(`\n${results.length} checks passed`);

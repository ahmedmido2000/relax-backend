/**
 * P2 mail providers with a mocked fetch: request shape, rendering, failure handling, configuration fallback and log
 * hygiene. Never calls the real Resend API, never sends email, no database, no file writes.
 *   npx tsx scripts/mail-provider.test.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import { AuditService } from '../src/audit/audit.service.js';
import { CustomerAuthService } from '../src/auth/customer-auth.service.js';
import { createMailProvider } from '../src/mail/mail.module.js';
import { UnconfiguredMailProvider, type AccountEmail } from '../src/mail/mail.provider.js';
import { isValidMailFrom, normalizeLinkBaseUrl, RESEND_API_URL, ResendMailProvider } from '../src/mail/resend.provider.js';
import { FakePrisma } from './support/fake-prisma.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

const API_KEY = 're_test_SECRET_key_123';
const FROM = "Let's Relax <no-reply@mail.example.test>";
const TOKEN = 'AbC_-123xyzAbC_-123xyzAbC_-123xyzAbC_-12345';
const message = (over: Partial<AccountEmail> = {}): AccountEmail => ({
  kind: 'EMAIL_VERIFICATION', to: 'sara@example.com', recipientName: 'سارة <b>', token: TOKEN, expiresAt: new Date(), ...over,
});

interface Call { url: string; init: RequestInit }
function mockFetch(result: { ok: boolean; status: number } | Error) {
  const calls: Call[] = [];
  const impl = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (result instanceof Error) throw result;
    return result;
  };
  return { calls, impl };
}
const cfg = (values: Record<string, string | undefined>) => ({ get: <T>(k: string) => values[k] as T | undefined });

/** Captures every Nest Logger line written while fn runs. */
async function captureLogs(fn: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const methods = ['log', 'warn', 'error', 'debug', 'verbose'] as const;
  const original = methods.map((m) => Logger.prototype[m]);
  methods.forEach((m) => { Logger.prototype[m] = function (msg: unknown) { lines.push(String(msg)); }; });
  try { await fn().catch(() => undefined); } finally { methods.forEach((m, i) => { Logger.prototype[m] = original[i]!; }); }
  return lines;
}
const leaks = (s: string) => [API_KEY, TOKEN, 'sara@example.com', 'سارة'].filter((v) => s.includes(v));

// ───────────── Resend provider ─────────────

await check('send: POSTs to the Resend API with bearer key, JSON body, from/to/subject and a timeout signal', async () => {
  const f = mockFetch({ ok: true, status: 200 });
  await new ResendMailProvider({ apiKey: API_KEY, from: FROM }, f.impl).send(message());
  assert.equal(f.calls.length, 1);
  const { url, init } = f.calls[0]!;
  assert.equal(url, RESEND_API_URL);
  assert.equal(init.method, 'POST');
  const headers = init.headers as Record<string, string>;
  assert.equal(headers.Authorization, `Bearer ${API_KEY}`);
  assert.equal(headers['Content-Type'], 'application/json');
  assert.ok(init.signal instanceof AbortSignal);
  const body = JSON.parse(String(init.body)) as { from: string; to: string[]; subject: string; html: string; text: string };
  assert.equal(body.from, FROM);
  assert.deepEqual(body.to, ['sara@example.com']);
  assert.match(body.subject, /تأكيد بريدك الإلكتروني/);
  assert.ok(body.html.includes('dir="rtl"'));
});

await check('render: link with URI-encoded token when MAIL_LINK_BASE_URL is set; code only otherwise; name is HTML-escaped', () => {
  const withLink = new ResendMailProvider({ apiKey: API_KEY, from: FROM, linkBaseUrl: 'https://relax.example.test/' }, mockFetch({ ok: true, status: 200 }).impl);
  const v = withLink.render(message());
  assert.ok(v.html.includes(`https://relax.example.test/verify-email?token=${TOKEN}`));
  assert.ok(v.text.includes(`https://relax.example.test/verify-email?token=${TOKEN}`));
  assert.ok(v.html.includes('سارة &lt;b&gt;') && !v.html.includes('<b>'), 'customer name cannot inject HTML');
  const r = withLink.render(message({ kind: 'PASSWORD_RESET' }));
  assert.match(r.subject, /إعادة تعيين كلمة المرور/);
  assert.ok(r.html.includes('/reset-password?token='));
  const codeOnly = new ResendMailProvider({ apiKey: API_KEY, from: FROM }, mockFetch({ ok: true, status: 200 }).impl).render(message());
  assert.ok(codeOnly.html.includes(TOKEN) && !codeOnly.html.includes('href='));
});

await check('notification: logo and button from our own site only, code shown, text escaped, no name leaves a plain greeting', async () => {
  const f = mockFetch({ ok: true, status: 200 });
  const p = new ResendMailProvider({ apiKey: API_KEY, from: FROM, linkBaseUrl: 'https://relax.example.test' }, f.impl);
  await p.sendNotification({ kind: 'X', to: 'a@example.com', recipientName: '', subject: 's', code: '1234', lines: ['<i>hi</i>', 'قيّم: https://relax.example.test/client/bookings?review=1', 'see https://evil.example/x', 'https://relax.example.test.evil.example/x'] });
  const { html, text } = JSON.parse(String(f.calls[0]!.init.body)) as { html: string; text: string };
  assert.ok(html.includes('https://relax.example.test/images/logo-full.png'));
  assert.deepEqual([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]), ['https://relax.example.test/client/bookings?review=1']);
  assert.ok(html.includes('>1234</p>') && html.includes('&lt;i&gt;') && !html.includes('<i>'));
  assert.ok(html.includes('>مرحباً،<'));
  assert.ok(text.includes('1234') && text.includes('review=1'));
});

await check('failures: HTTP error and network error reject with a message free of key, token, address and name', async () => {
  for (const result of [{ ok: false, status: 422 }, { ok: false, status: 500 }, new Error(`boom ${API_KEY}`)]) {
    const provider = new ResendMailProvider({ apiKey: API_KEY, from: FROM }, mockFetch(result).impl);
    await assert.rejects(provider.send(message()), (e: Error) => {
      assert.deepEqual(leaks(e.message), [], e.message);
      return true;
    });
  }
});

await check('provider logs nothing at all (success or failure)', async () => {
  const ok = await captureLogs(() => new ResendMailProvider({ apiKey: API_KEY, from: FROM }, mockFetch({ ok: true, status: 200 }).impl).send(message()));
  const bad = await captureLogs(() => new ResendMailProvider({ apiKey: API_KEY, from: FROM }, mockFetch({ ok: false, status: 500 }).impl).send(message()));
  assert.deepEqual([...ok, ...bad], []);
});

await check('constructor refuses a missing key or an invalid MAIL_FROM (no invented sender)', () => {
  assert.throws(() => new ResendMailProvider({ apiKey: '', from: FROM }));
  assert.throws(() => new ResendMailProvider({ apiKey: API_KEY, from: '' }));
  assert.throws(() => new ResendMailProvider({ apiKey: API_KEY, from: 'not an address' }));
  assert.equal(isValidMailFrom('no-reply@mail.example.test'), true);
  assert.equal(isValidMailFrom(FROM), true);
  assert.equal(isValidMailFrom('a@b'), false);
  assert.equal(normalizeLinkBaseUrl('http://relax.example.test'), null, 'https only');
  assert.equal(normalizeLinkBaseUrl('https://relax.example.test/?x=1'), null);
  assert.equal(normalizeLinkBaseUrl('https://relax.example.test/shop/'), 'https://relax.example.test/shop');
});

// ───────────── Configuration ─────────────

await check('factory: resend with key + MAIL_FROM -> Resend; unset / unknown / incomplete -> unconfigured (API still boots)', async () => {
  const f = mockFetch({ ok: true, status: 200 });
  const resend = createMailProvider(cfg({ MAIL_PROVIDER: 'Resend', RESEND_API_KEY: API_KEY, MAIL_FROM: FROM }), f.impl);
  assert.ok(resend instanceof ResendMailProvider);
  assert.equal(resend.configured, true);
  await resend.send(message());
  assert.equal(f.calls.length, 1, 'the factory passes the injected fetch through');
  for (const values of [
    {},
    { MAIL_PROVIDER: 'smtp', RESEND_API_KEY: API_KEY, MAIL_FROM: FROM },
    { MAIL_PROVIDER: 'resend', MAIL_FROM: FROM },
    { MAIL_PROVIDER: 'resend', RESEND_API_KEY: API_KEY },
    { MAIL_PROVIDER: 'resend', RESEND_API_KEY: API_KEY, MAIL_FROM: 'bad sender' },
  ]) {
    const p = createMailProvider(cfg(values));
    assert.ok(p instanceof UnconfiguredMailProvider, JSON.stringify(Object.keys(values)));
    assert.equal(p.configured, false);
  }
});

await check('factory logs name the missing setting but never its value', async () => {
  const lines = await captureLogs(async () => createMailProvider(cfg({ MAIL_PROVIDER: 'resend', RESEND_API_KEY: API_KEY, MAIL_FROM: 'bad sender' })));
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes('MAIL_FROM'));
  assert.ok(!lines[0]!.includes(API_KEY) && !lines[0]!.includes('bad sender'));
});

// ───────────── Integration with customer auth (in-memory database) ─────────────

class P2Fake extends FakePrisma {
  authToken: FakePrisma['user'];
  constructor() {
    super();
    this.tables.authToken = [];
    this.authToken = (this as unknown as { model: (t: string, p: string) => FakePrisma['user'] }).model('authToken', 'tok');
  }
}

await check('customer auth with Resend: registration sends one request carrying the token; delivery failure is swallowed safely', async () => {
  const ok = mockFetch({ ok: true, status: 200 });
  const db = new P2Fake();
  const provider = new ResendMailProvider({ apiKey: API_KEY, from: FROM, linkBaseUrl: 'https://relax.example.test' }, ok.impl);
  await new CustomerAuthService(db as never, new AuditService(db as never), provider).register('سارة', 'sara@example.com', 'Customer-Pass-2026');
  assert.equal(ok.calls.length, 1);
  const sentBody = String(ok.calls[0]!.init.body);
  const token = /token=([A-Za-z0-9_-]{43})/.exec(sentBody)?.[1];
  assert.ok(token, 'the emailed link carries the raw token');
  assert.equal(db.tables.authToken!.length, 1);
  assert.ok(!JSON.stringify(db.tables).includes(token!), 'only the hash is stored');

  const failing = mockFetch({ ok: false, status: 503 });
  const db2 = new P2Fake();
  const service = new CustomerAuthService(db2 as never, new AuditService(db2 as never), new ResendMailProvider({ apiKey: API_KEY, from: FROM }, failing.impl));
  const lines = await captureLogs(() => service.register('سارة', 'sara@example.com', 'Customer-Pass-2026'));
  assert.equal(db2.tables.user!.length, 1, 'registration still succeeds; the customer can request a resend');
  assert.equal(failing.calls.length, 1);
  assert.equal(lines.length, 1);
  assert.deepEqual(leaks(lines.join('\n')), [], 'failure log has no key, token, address or name');
});

await check('render: English customers get an English LTR email with /en links', async () => {
  const p = new ResendMailProvider({ apiKey: API_KEY, from: FROM, linkBaseUrl: 'https://relax.example.test' }, mockFetch({ ok: true, status: 200 }).impl);
  const v = p.render(message({ locale: 'en', recipientName: 'Sara' }));
  assert.match(v.subject, /^Confirm your email/);
  assert.ok(v.html.startsWith('<div dir="ltr" lang="en">'));
  assert.ok(v.html.includes('https://relax.example.test/en/verify-email?token='));
  assert.ok(v.text.startsWith('Hello Sara,'));
  const ar = p.render(message());
  assert.ok(ar.html.startsWith('<div dir="rtl" lang="ar">'), 'Arabic stays the default');
  const f = mockFetch({ ok: true, status: 200 });
  await new ResendMailProvider({ apiKey: API_KEY, from: FROM }, f.impl).sendNotification({ kind: 'BOOKING_CONFIRMED', to: 'a@b.test', recipientName: 'Sara', subject: 's', lines: ['x'], locale: 'en' });
  const body = JSON.parse(String(f.calls[0]!.init.body)) as { html: string; text: string };
  assert.ok(body.html.startsWith('<div dir="ltr" lang="en">') && body.html.includes('>Hello Sara,</p>'));
});

console.log(`\n${passed} checks passed`);

/**
 * Development-only mail outbox: selection and refusal by environment, localhost-only retrieval, token rules unchanged
 * (single use, expiry), and no token in ordinary API responses or logs. No database (FakePrisma), no network, no files.
 *   npx tsx scripts/dev-outbox.test.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuditService } from '../src/audit/audit.service.js';
import { IS_PUBLIC_KEY } from '../src/auth/auth.decorators.js';
import { CustomerAuthController } from '../src/auth/customer-auth.controller.js';
import { CustomerAuthService, TOKEN_COOLDOWN_MS } from '../src/auth/customer-auth.service.js';
import { EmailOnlyDto, RegisterCustomerDto } from '../src/auth/dto/customer-auth.dto.js';
import { DevOutboxController, devOutboxAllowed } from '../src/mail/dev-outbox.controller.js';
import { DEV_OUTBOX_CAPACITY, DevOutboxMailProvider } from '../src/mail/dev-outbox.provider.js';
import { createMailProvider } from '../src/mail/mail.module.js';
import { UnconfiguredMailProvider } from '../src/mail/mail.provider.js';
import { ResendMailProvider } from '../src/mail/resend.provider.js';
import { FakePrisma } from './support/fake-prisma.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
async function rejects(p: Promise<unknown> | (() => unknown), code: string, status?: number): Promise<void> {
  const run = typeof p === 'function' ? Promise.resolve().then(p) : p;
  await assert.rejects(run, (e: { getResponse?: () => { error?: { code?: string } }; getStatus?: () => number }) => {
    assert.equal(e.getResponse?.().error?.code, code);
    if (status !== undefined) assert.equal(e.getStatus?.(), status);
    return true;
  });
}
const cfg = (values: Record<string, string | undefined>) => ({ get: <T>(k: string) => values[k] as T | undefined });
/** Captures every Nest Logger line while fn runs. */
async function captureLogs(fn: () => Promise<unknown> | unknown): Promise<string[]> {
  const lines: string[] = [];
  const methods = ['log', 'warn', 'error', 'debug', 'verbose'] as const;
  const original = methods.map((m) => Logger.prototype[m]);
  methods.forEach((m) => { Logger.prototype[m] = function (msg: unknown) { lines.push(String(msg)); }; });
  try { await fn(); } finally { methods.forEach((m, i) => { Logger.prototype[m] = original[i]!; }); }
  return lines;
}

class P2Fake extends FakePrisma {
  authToken: FakePrisma['user'];
  constructor() {
    super();
    this.tables.authToken = [];
    this.authToken = (this as unknown as { model: (t: string, p: string) => FakePrisma['user'] }).model('authToken', 'tok');
  }
}
const PASSWORD = 'Customer-Pass-2026';
const EMAIL = 'e2e.customer@example.test';
function world(nodeEnv = 'development') {
  const db = new P2Fake();
  const outbox = createMailProvider(cfg({ MAIL_PROVIDER: 'dev-outbox', NODE_ENV: nodeEnv })) as DevOutboxMailProvider;
  const customers = new CustomerAuthService(db as never, new AuditService(db as never), outbox);
  const api = new CustomerAuthController(customers);
  const devRoute = new DevOutboxController(outbox, cfg({ NODE_ENV: nodeEnv }) as never);
  const req = (remoteAddress: string) => ({ socket: { remoteAddress } }) as never;
  return { db, outbox, customers, api, devRoute, req };
}
const register = (w: ReturnType<typeof world>) =>
  w.api.register(Object.assign(new RegisterCustomerDto(), { name: 'E2E', email: EMAIL, password: PASSWORD }));

// ───────────── Selection and environment guard ─────────────

await check('development + MAIL_PROVIDER=dev-outbox selects the outbox (and says so without secrets)', async () => {
  let provider: unknown;
  const lines = await captureLogs(() => { provider = createMailProvider(cfg({ MAIL_PROVIDER: 'dev-outbox', NODE_ENV: 'development' })); });
  assert.ok(provider instanceof DevOutboxMailProvider);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /development only/);
});

await check('outside development the outbox configuration is rejected at boot (production, staging, test, unset, Development)', () => {
  for (const env of ['production', 'staging', 'test', undefined, '', 'Development', ' development']) {
    assert.throws(() => createMailProvider(cfg({ MAIL_PROVIDER: 'dev-outbox', NODE_ENV: env })), /only allowed when NODE_ENV=development/, String(env));
  }
});

await check('other providers are unchanged: unset -> unconfigured, resend -> Resend, unknown -> unconfigured', async () => {
  await captureLogs(() => {
    assert.ok(createMailProvider(cfg({ NODE_ENV: 'development' })) instanceof UnconfiguredMailProvider);
    assert.ok(createMailProvider(cfg({ MAIL_PROVIDER: 'resend', RESEND_API_KEY: 'k', MAIL_FROM: 'no-reply@mail.example.test', NODE_ENV: 'development' })) instanceof ResendMailProvider);
    assert.ok(createMailProvider(cfg({ MAIL_PROVIDER: 'dev-outbox-x', NODE_ENV: 'development' })) instanceof UnconfiguredMailProvider);
  });
});

// ───────────── Capture and local retrieval ─────────────

await check('outbox captures the verification email; localhost retrieval returns the newest token for that address', async () => {
  const w = world();
  assert.deepEqual(await register(w), { accepted: true });
  const m = w.devRoute.latest(w.req('127.0.0.1'), EMAIL.toUpperCase(), 'EMAIL_VERIFICATION');
  assert.equal(m.kind, 'EMAIL_VERIFICATION');
  assert.equal(m.to, EMAIL);
  assert.match(m.token, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(Date.parse(m.expiresAt) > Date.now());
  assert.equal(w.devRoute.latest(w.req('::1'), EMAIL).token, m.token, 'IPv6 loopback works too');
  await rejects(() => w.devRoute.latest(w.req('127.0.0.1'), 'nobody@example.test'), 'NOT_FOUND', 404);
  await rejects(() => w.devRoute.latest(w.req('127.0.0.1'), EMAIL, 'PASSWORD_RESET'), 'NOT_FOUND', 404);
});

await check('retrieval answers 404 unless outbox + development + loopback peer', async () => {
  const w = world();
  await register(w);
  for (const ip of ['10.0.0.5', '192.168.1.20', '::ffff:10.0.0.5', '', undefined]) {
    await rejects(() => w.devRoute.latest(w.req(ip as string), EMAIL), 'NOT_FOUND', 404);
  }
  const prodRoute = new DevOutboxController(w.outbox, cfg({ NODE_ENV: 'production' }) as never);
  await rejects(() => prodRoute.latest(w.req('127.0.0.1'), EMAIL), 'NOT_FOUND', 404);
  const unconfigured = new DevOutboxController(new UnconfiguredMailProvider(), cfg({ NODE_ENV: 'development' }) as never);
  await rejects(() => unconfigured.latest(w.req('127.0.0.1'), EMAIL), 'NOT_FOUND', 404);
  assert.equal(devOutboxAllowed(w.outbox, 'development', '127.0.0.1'), true);
  assert.equal(devOutboxAllowed(w.outbox, 'test', '127.0.0.1'), false);
});

await check('outbox keeps at most the configured number of messages', async () => {
  const outbox = new DevOutboxMailProvider();
  await captureLogs(async () => {
    for (let i = 0; i < DEV_OUTBOX_CAPACITY + 7; i++) {
      await outbox.send({ kind: 'PASSWORD_RESET', to: `u${i}@example.test`, recipientName: 'x', token: `t${i}`, expiresAt: new Date() });
    }
  });
  assert.equal(outbox.size, DEV_OUTBOX_CAPACITY);
  assert.equal(outbox.latest('u0@example.test'), null, 'oldest dropped');
});

// ───────────── Token rules unchanged ─────────────

await check('verification token from the outbox is single-use: verifies once, reuse -> 400 AUTH_TOKEN_INVALID', async () => {
  const w = world();
  await register(w);
  const { token } = w.devRoute.latest(w.req('127.0.0.1'), EMAIL, 'EMAIL_VERIFICATION');
  assert.deepEqual(await w.api.verifyEmail({ token }), { verified: true });
  assert.ok(w.db.tables.user!.find((u) => u.email === EMAIL)!.emailVerifiedAt instanceof Date);
  await rejects(w.api.verifyEmail({ token }), 'AUTH_TOKEN_INVALID', 400);
});

await check('expired token is still rejected; resend issues a new token (old one void), cooldown unchanged', async () => {
  const w = world();
  await register(w);
  const first = w.devRoute.latest(w.req('127.0.0.1'), EMAIL).token;
  await w.api.resendVerification(Object.assign(new EmailOnlyDto(), { email: EMAIL }));
  assert.equal(w.devRoute.latest(w.req('127.0.0.1'), EMAIL).token, first, 'inside the cooldown: no new email');
  w.db.tables.authToken!.forEach((t) => { t.createdAt = new Date(t.createdAt.getTime() - TOKEN_COOLDOWN_MS - 1); });
  await w.api.resendVerification(Object.assign(new EmailOnlyDto(), { email: EMAIL }));
  const second = w.devRoute.latest(w.req('127.0.0.1'), EMAIL).token;
  assert.notEqual(second, first);
  await rejects(w.api.verifyEmail({ token: first }), 'AUTH_TOKEN_INVALID', 400);
  w.db.tables.authToken!.forEach((t) => { t.expiresAt = new Date(Date.now() - 1000); });
  await rejects(w.api.verifyEmail({ token: second }), 'AUTH_TOKEN_INVALID', 400);
  assert.equal(w.db.tables.user!.find((u) => u.email === EMAIL)!.emailVerifiedAt ?? null, null);
  assert.ok(!JSON.stringify(w.db.tables).includes(second), 'only the token hash is stored');
});

// ───────────── No exposure ─────────────

await check('no token in ordinary API responses, audit rows or logs (logs carry only the email kind)', async () => {
  const w = world();
  let responses: unknown[] = [];
  const lines = await captureLogs(async () => {
    responses = [
      await register(w),
      await w.api.resendVerification(Object.assign(new EmailOnlyDto(), { email: EMAIL })),
      await w.api.requestPasswordReset(Object.assign(new EmailOnlyDto(), { email: EMAIL })),
    ];
  });
  // Only the resend answer adds its (constant) wait; no answer carries a token.
  assert.deepEqual(responses, [{ accepted: true }, { accepted: true, retryAfterSeconds: 60 }, { accepted: true }]);
  const verification = w.devRoute.latest(w.req('127.0.0.1'), EMAIL, 'EMAIL_VERIFICATION').token;
  assert.ok(lines.length >= 1);
  for (const l of lines) {
    assert.ok(!l.includes(verification) && !l.includes(EMAIL) && !l.includes('http'), l);
  }
  assert.ok(!JSON.stringify(w.db.tables.auditLog).includes(verification));
});

await check('route is public only so that it can answer 404 itself; it exposes a single GET and is hidden from Swagger', () => {
  const r = new Reflector();
  assert.equal(r.get(IS_PUBLIC_KEY, DevOutboxController), true);
  const handlers = Object.getOwnPropertyNames(DevOutboxController.prototype).filter((n) => n !== 'constructor');
  assert.deepEqual(handlers, ['latest']);
  assert.equal(Reflect.getMetadata('method', DevOutboxController.prototype.latest), 0, 'GET');
  assert.equal(Reflect.getMetadata('swagger/apiExcludeController', DevOutboxController)?.[0], true);
});

console.log(`\n${passed} checks passed`);

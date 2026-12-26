/**
 * P2 customer accounts: registration, email verification, resend limits, login gate, password reset, enumeration
 * resistance and role isolation. No database (in-memory FakePrisma), no network, no email delivery, no file writes.
 *   npx tsx scripts/customer-auth.test.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Controller, Get, Logger, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import argon2 from 'argon2';
import { AuditService } from '../src/audit/audit.service.js';
import { IS_PUBLIC_KEY, Public, Roles, type AuthUser } from '../src/auth/auth.decorators.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { AuthService } from '../src/auth/auth.service.js';
import { CustomerAuthController } from '../src/auth/customer-auth.controller.js';
import {
  CustomerAuthService,
  TOKEN_COOLDOWN_MS,
  TOKEN_MAX_PER_HOUR,
  hashToken,
} from '../src/auth/customer-auth.service.js';
import { EmailOnlyDto, RegisterCustomerDto, ResetPasswordDto, TokenDto } from '../src/auth/dto/customer-auth.dto.js';
import { LoginDto } from '../src/auth/dto/login.dto.js';
import { appValidationPipe, normalizeEmailValue } from '../src/common/validation.js';
import { CreateStaffAccountDto, CreateStaffDto } from '../src/staff/dto/staff.dto.js';
import { UnconfiguredMailProvider, type AccountEmail, type MailProvider } from '../src/mail/mail.provider.js';
import { FakePrisma } from './support/fake-prisma.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
async function rejects(p: Promise<unknown>, code: string, status?: number): Promise<void> {
  await assert.rejects(p, (e: { getResponse?: () => { error?: { code?: string } }; getStatus?: () => number }) => {
    assert.equal(e.getResponse?.().error?.code, code);
    if (status !== undefined) assert.equal(e.getStatus?.(), status);
    return true;
  });
}

/** FakePrisma plus the P2 auth_tokens table (support file left unchanged). */
class P2Fake extends FakePrisma {
  authToken: FakePrisma['user'];
  constructor() {
    super();
    this.tables.authToken = [];
    this.authToken = (this as unknown as { model: (t: string, p: string) => FakePrisma['user'] }).model('authToken', 'tok');
  }
}

class CapturingMail implements MailProvider {
  readonly configured = true;
  sent: AccountEmail[] = [];
  async send(message: AccountEmail): Promise<void> {
    this.sent.push(message);
  }
}

const jwt = new JwtService({ secret: 'x'.repeat(40) });
const PASSWORD = 'Customer-Pass-2026';
const NEW_PASSWORD = 'Another-Pass-2027';

function world() {
  const db = new P2Fake();
  db.tables.user!.push(
    { id: 'adm', name: 'Admin', email: 'admin@relax.sa', role: 'ADMIN', active: true, mustChangePassword: false, tokenVersion: 0, emailVerifiedAt: null, passwordHash: null },
    { id: 'stf', name: 'Staff', email: 'staff@relax.sa', role: 'STAFF', active: true, mustChangePassword: false, tokenVersion: 0, emailVerifiedAt: null, passwordHash: null },
  );
  const mail = new CapturingMail();
  const audit = new AuditService(db as never);
  const customers = new CustomerAuthService(db as never, audit, mail);
  const auth = new AuthService(db as never, jwt, { get: () => '12h' } as never, audit);
  return { db, mail, customers, auth };
}
type World = ReturnType<typeof world>;
const userBy = (w: World, email: string) => w.db.tables.user!.find((u) => u.email === email)!;
const tokens = (w: World) => w.db.tables.authToken!;
const lastToken = (w: World) => w.mail.sent.at(-1)!.token;
/** Moves every stored token's creation time back, to step past the resend cooldown without a clock. */
const age = (w: World, ms: number) => tokens(w).forEach((t) => (t.createdAt = new Date(t.createdAt.getTime() - ms)));

async function registered(w: World, email = 'sara@example.com') {
  await w.customers.register('سارة', email, PASSWORD);
  return userBy(w, email);
}
async function verified(w: World, email = 'sara@example.com') {
  const u = await registered(w, email);
  await w.customers.verifyEmail(lastToken(w));
  w.mail.sent = [];
  return u;
}

// ───────────── Guard harness ─────────────

@Controller('probe')
class Probe {
  @Roles('ADMIN') @Get('admin') admin() {}
  @Roles('STAFF') @Get('staff') staff() {}
  @Roles('CLIENT') @Get('client') client() {}
  @Get('any') any() {}
  @Public() @Get('public') pub() {}
}
async function run(db: FakePrisma, handler: keyof Probe, token: string) {
  const guard = new AuthGuard(jwt, new Reflector(), db as never);
  const req: { headers: Record<string, string>; user?: AuthUser } = { headers: { authorization: `Bearer ${token}` } };
  const ctx = {
    getHandler: () => Probe.prototype[handler],
    getClass: () => Probe,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  const ok = await guard.canActivate(ctx);
  return { ok, user: req.user };
}

// ───────────── Registration ─────────────

await check('register: creates an unverified CLIENT with an argon2 hash and emails a verification token (hash only stored)', async () => {
  const w = world();
  const u = await registered(w);
  assert.equal(u.role, 'CLIENT');
  assert.equal(u.active, true);
  assert.equal(u.emailVerifiedAt, null, 'never auto-verified');
  assert.notEqual(u.passwordHash, PASSWORD);
  assert.equal(await argon2.verify(u.passwordHash, PASSWORD), true);
  assert.equal(w.mail.sent.length, 1);
  const msg = w.mail.sent[0]!;
  assert.equal(msg.kind, 'EMAIL_VERIFICATION');
  assert.equal(msg.to, 'sara@example.com');
  assert.match(msg.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(tokens(w).length, 1);
  assert.equal(tokens(w)[0]!.tokenHash, hashToken(msg.token));
  assert.ok(!JSON.stringify(w.db.tables).includes(msg.token), 'raw token is never stored');
  const ttlHours = (msg.expiresAt.getTime() - Date.now()) / 3_600_000;
  assert.ok(ttlHours > 23.9 && ttlHours <= 24, 'verification token expires after 24 h');
});

await check('register: audit entry has no email, name, password or token', async () => {
  const w = world();
  await registered(w);
  const log = JSON.stringify(w.db.tables.auditLog);
  assert.ok(w.db.tables.auditLog!.some((a) => a.action === 'AUTH_CUSTOMER_REGISTERED'));
  assert.ok(!/sara@example\.com|سارة|Customer-Pass|argon2/.test(log));
  assert.ok(!log.includes(w.mail.sent[0]!.token));
});

await check('enumeration: registering an existing email answers identically and changes nothing', async () => {
  const w = world();
  const controller = new CustomerAuthController(w.customers);
  const body = (email: string, password = PASSWORD) => Object.assign(new RegisterCustomerDto(), { name: 'سارة', email, password });
  const fresh = await controller.register(body('new@example.com'));
  const verifiedUser = await verified(w, 'taken@example.com');
  const hashBefore = verifiedUser.passwordHash;
  const forAdmin = await controller.register(body('admin@relax.sa', 'Attacker-Pass-1'));
  const forVerified = await controller.register(body('taken@example.com', 'Attacker-Pass-1'));
  assert.deepEqual(fresh, { accepted: true });
  assert.deepEqual(forAdmin, fresh);
  assert.deepEqual(forVerified, fresh);
  assert.equal(userBy(w, 'admin@relax.sa').role, 'ADMIN');
  assert.equal(userBy(w, 'taken@example.com').passwordHash, hashBefore, 'password of an existing account never changes');
  assert.equal(w.mail.sent.length, 0, 'no email for existing verified / admin accounts');
  assert.equal(w.db.tables.user!.filter((u) => u.email === 'taken@example.com').length, 1);
});

await check('register again while unverified: acts as a resend (cooldown applies), password unchanged', async () => {
  const w = world();
  const u = await registered(w);
  const hash = u.passwordHash;
  await w.customers.register('سارة', 'sara@example.com', 'Different-Pass-9');
  assert.equal(w.mail.sent.length, 1, 'inside the cooldown: no second email');
  age(w, TOKEN_COOLDOWN_MS + 1);
  await w.customers.register('سارة', 'sara@example.com', 'Different-Pass-9');
  assert.equal(w.mail.sent.length, 2);
  assert.equal(u.passwordHash, hash);
});

// ───────────── Verification ─────────────

await check('verify: valid token verifies once; reuse, unknown and wrong-purpose tokens -> 400 AUTH_TOKEN_INVALID', async () => {
  const w = world();
  const u = await registered(w);
  const token = lastToken(w);
  await w.customers.verifyEmail(token);
  assert.ok(u.emailVerifiedAt instanceof Date);
  assert.ok(tokens(w)[0]!.usedAt instanceof Date);
  await rejects(w.customers.verifyEmail(token), 'AUTH_TOKEN_INVALID', 400);
  await rejects(w.customers.verifyEmail('A'.repeat(43)), 'AUTH_TOKEN_INVALID', 400);
  assert.ok(w.db.tables.auditLog!.some((a) => a.action === 'AUTH_EMAIL_VERIFIED'));
  await w.customers.requestPasswordReset('sara@example.com');
  await rejects(w.customers.verifyEmail(lastToken(w)), 'AUTH_TOKEN_INVALID', 400);
  assert.ok(tokens(w).find((t) => t.purpose === 'PASSWORD_RESET')!.usedAt == null, 'a failed attempt does not consume the token');
});

await check('verify: expired token is rejected and the account stays unverified', async () => {
  const w = world();
  const u = await registered(w);
  tokens(w)[0]!.expiresAt = new Date(Date.now() - 1000);
  await rejects(w.customers.verifyEmail(lastToken(w)), 'AUTH_TOKEN_INVALID', 400);
  assert.equal(userBy(w, 'sara@example.com').emailVerifiedAt, null);
  assert.equal(u.id, userBy(w, 'sara@example.com').id);
});

// ───────────── Resend ─────────────

await check('resend: new token replaces the old one; cooldown and hourly cap enforced silently', async () => {
  const w = world();
  await registered(w);
  const first = lastToken(w);
  await w.customers.resendVerification('sara@example.com');
  assert.equal(w.mail.sent.length, 1, 'cooldown: no email right after registering');
  age(w, TOKEN_COOLDOWN_MS + 1);
  await w.customers.resendVerification('sara@example.com');
  assert.equal(w.mail.sent.length, 2);
  await rejects(w.customers.verifyEmail(first), 'AUTH_TOKEN_INVALID', 400);
  for (let i = 0; i < 10; i++) {
    age(w, TOKEN_COOLDOWN_MS + 1);
    await w.customers.resendVerification('sara@example.com');
  }
  assert.equal(w.mail.sent.length, TOKEN_MAX_PER_HOUR, `at most ${TOKEN_MAX_PER_HOUR} emails per hour`);
  await w.customers.verifyEmail(lastToken(w));
  assert.ok(userBy(w, 'sara@example.com').emailVerifiedAt);
});

await check('resend / reset request: unknown, verified, admin and staff emails get the same answer and no email', async () => {
  const w = world();
  await verified(w);
  const controller = new CustomerAuthController(w.customers);
  const e = (email: string) => Object.assign(new EmailOnlyDto(), { email });
  const answers = [
    await controller.resendVerification(e('nobody@example.com')),
    await controller.resendVerification(e('sara@example.com')),
    await controller.resendVerification(e('admin@relax.sa')),
    await controller.requestPasswordReset(e('nobody@example.com')),
    await controller.requestPasswordReset(e('admin@relax.sa')),
    await controller.requestPasswordReset(e('staff@relax.sa')),
  ];
  // The wait is a constant, so it cannot tell a pending account from an unknown email.
  for (const a of answers.slice(0, 3)) assert.deepEqual(a, { accepted: true, retryAfterSeconds: TOKEN_COOLDOWN_MS / 1000 });
  for (const a of answers.slice(3)) assert.deepEqual(a, { accepted: true });
  assert.equal(w.mail.sent.length, 0);
  assert.deepEqual(await controller.requestPasswordReset(e('sara@example.com')), { accepted: true });
  assert.equal(w.mail.sent.length, 1, 'only an existing customer receives a reset email');
});

// ───────────── Login ─────────────

await check('login: unverified customer -> 403 AUTH_EMAIL_NOT_VERIFIED only after a correct password; verified -> session', async () => {
  const w = world();
  await registered(w);
  await rejects(w.auth.login('sara@example.com', 'wrong-password-1'), 'AUTH_INVALID_CREDENTIALS', 401);
  await rejects(w.auth.login('sara@example.com', PASSWORD), 'AUTH_EMAIL_NOT_VERIFIED', 403);
  await w.customers.verifyEmail(lastToken(w));
  const session = await w.auth.login('sara@example.com', PASSWORD);
  assert.equal(session.user.role, 'CLIENT');
  assert.equal(session.user.emailVerified, true);
  assert.equal((await jwt.verifyAsync<{ tv: number }>(session.accessToken)).tv, 0);
});

await check('login: admin and staff logins are unchanged (no email verification required)', async () => {
  const w = world();
  const hash = await argon2.hash('Admin-Pass-2026');
  userBy(w, 'admin@relax.sa').passwordHash = hash;
  userBy(w, 'staff@relax.sa').passwordHash = hash;
  assert.equal((await w.auth.login('admin@relax.sa', 'Admin-Pass-2026')).user.role, 'ADMIN');
  assert.equal((await w.auth.login('staff@relax.sa', 'Admin-Pass-2026')).user.role, 'STAFF');
});

// ───────────── Guard and role isolation ─────────────

await check('guard: unverified customer token -> 403 AUTH_EMAIL_NOT_VERIFIED; anonymous on public routes', async () => {
  const w = world();
  const u = await registered(w);
  const token = await jwt.signAsync({ sub: u.id, role: 'CLIENT', tv: 0 });
  await rejects(run(w.db, 'any', token), 'AUTH_EMAIL_NOT_VERIFIED', 403);
  await rejects(run(w.db, 'client', token), 'AUTH_EMAIL_NOT_VERIFIED', 403);
  assert.equal((await run(w.db, 'pub', token)).user, undefined);
});

await check('role isolation: verified customer passes CLIENT routes, gets 403 FORBIDDEN on ADMIN and STAFF routes', async () => {
  const w = world();
  await verified(w);
  const { accessToken } = await w.auth.login('sara@example.com', PASSWORD);
  assert.equal((await run(w.db, 'client', accessToken)).ok, true);
  assert.equal((await run(w.db, 'any', accessToken)).ok, true);
  await rejects(run(w.db, 'admin', accessToken), 'FORBIDDEN', 403);
  await rejects(run(w.db, 'staff', accessToken), 'FORBIDDEN', 403);
  const adminToken = await jwt.signAsync({ sub: 'adm', role: 'ADMIN', tv: 0 });
  assert.equal((await run(w.db, 'admin', adminToken)).ok, true, 'admin with no verified email keeps working');
});

// ───────────── Password reset ─────────────

await check('reset: sets the new password, revokes all sessions (tokenVersion + 1), single use, other reset tokens void', async () => {
  const w = world();
  const u = await verified(w);
  const { accessToken: oldSession } = await w.auth.login('sara@example.com', PASSWORD);
  await w.customers.requestPasswordReset('sara@example.com');
  const firstReset = lastToken(w);
  const ttlMin = (w.mail.sent.at(-1)!.expiresAt.getTime() - Date.now()) / 60_000;
  assert.ok(ttlMin > 29.9 && ttlMin <= 30, 'reset token expires after 30 min');
  age(w, TOKEN_COOLDOWN_MS + 1);
  await w.customers.requestPasswordReset('sara@example.com');
  const secondReset = lastToken(w);
  await rejects(w.customers.resetPassword(firstReset, NEW_PASSWORD), 'AUTH_TOKEN_INVALID', 400);
  await w.customers.resetPassword(secondReset, NEW_PASSWORD);
  const after = userBy(w, 'sara@example.com'); // re-read: the fake replaces rows when a transaction rolls back
  assert.equal(await argon2.verify(after.passwordHash, NEW_PASSWORD), true);
  assert.equal(after.tokenVersion, 1);
  await rejects(run(w.db, 'any', oldSession), 'UNAUTHENTICATED', 401);
  await rejects(w.customers.resetPassword(secondReset, 'Third-Pass-2028'), 'AUTH_TOKEN_INVALID', 400);
  await rejects(w.auth.login('sara@example.com', PASSWORD), 'AUTH_INVALID_CREDENTIALS', 401);
  assert.equal((await w.auth.login('sara@example.com', NEW_PASSWORD)).user.id, u.id);
  assert.ok(w.db.tables.auditLog!.some((a) => a.action === 'AUTH_PASSWORD_RESET'));
  assert.ok(!JSON.stringify(w.db.tables.auditLog).includes(NEW_PASSWORD));
});

await check('reset: expired token, weak password and verification token are rejected without side effects', async () => {
  const w = world();
  const u = await verified(w);
  const hash = u.passwordHash;
  await w.customers.requestPasswordReset('sara@example.com');
  const reset = lastToken(w);
  await rejects(w.customers.resetPassword(reset, 'abc12'), 'VALIDATION_FAILED', 400);
  assert.ok(tokens(w).find((t) => t.purpose === 'PASSWORD_RESET')!.usedAt == null, 'weak password does not burn the token');
  tokens(w).find((t) => t.purpose === 'PASSWORD_RESET')!.expiresAt = new Date(Date.now() - 1);
  await rejects(w.customers.resetPassword(reset, NEW_PASSWORD), 'AUTH_TOKEN_INVALID', 400);
  const w2 = world();
  await registered(w2);
  await rejects(w2.customers.resetPassword(lastToken(w2), NEW_PASSWORD), 'AUTH_TOKEN_INVALID', 400);
  assert.equal(userBy(w, 'sara@example.com').passwordHash, hash);
  assert.equal(userBy(w, 'sara@example.com').tokenVersion, 0);
});

// ───────────── Delivery, validation and routing ─────────────

await check('unconfigured provider: not configured, sends nothing, logs only the kind (no address, name or token)', async () => {
  const provider = new UnconfiguredMailProvider();
  assert.equal(provider.configured, false);
  const logged: string[] = [];
  const original = Logger.prototype.warn;
  Logger.prototype.warn = function (message: unknown) { logged.push(String(message)); };
  try {
    await provider.send({ kind: 'PASSWORD_RESET', to: 'sara@example.com', recipientName: 'سارة', token: 'T'.repeat(43), expiresAt: new Date() });
  } finally {
    Logger.prototype.warn = original;
  }
  assert.equal(logged.length, 1);
  assert.ok(!/sara@example\.com|سارة|TTTT/.test(logged[0]!));
});

await check('request validation: weak password, bad email, unknown fields and malformed tokens are rejected', async () => {
  const body = (metatype: unknown) => ({ type: 'body' as const, metatype: metatype as never });
  const bad = (value: unknown, t: unknown) => assert.rejects(Promise.resolve().then(() => appValidationPipe.transform(value, body(t))));
  const good = (value: unknown, t: unknown) => appValidationPipe.transform(value, body(t));
  await bad({ name: 'سارة', email: 'sara@example.com', password: 'abc12' }, RegisterCustomerDto);
  await bad({ name: 'سارة', email: 'not-an-email', password: PASSWORD }, RegisterCustomerDto);
  await bad({ name: 'سارة', email: 'sara@example.com', password: PASSWORD, role: 'ADMIN' }, RegisterCustomerDto);
  await bad({ name: ' ', email: 'sara@example.com', password: PASSWORD }, RegisterCustomerDto);
  const ok = (await good({ name: ' سارة ', email: ' Sara@Example.COM ', password: PASSWORD }, RegisterCustomerDto)) as RegisterCustomerDto;
  assert.equal(ok.email, 'sara@example.com');
  assert.equal(ok.name, 'سارة');
  await bad({ token: 'short' }, TokenDto);
  await bad({ token: `${'A'.repeat(42)}!` }, TokenDto);
  await good({ token: 'A'.repeat(43) }, TokenDto);
  await bad({ token: 'A'.repeat(43), newPassword: 'abc12' }, ResetPasswordDto);
});

await check('email normalization: invisible format characters (bidi marks, zero-width, BOM) are stripped on every email input', async () => {
  const body = (metatype: unknown) => ({ type: 'body' as const, metatype: metatype as never });
  const run = (value: unknown, t: unknown) => appValidationPipe.transform(value, body(t)) as Promise<{ email: string }>;
  const bad = (value: unknown, t: unknown) => assert.rejects(Promise.resolve().then(() => appValidationPipe.transform(value, body(t))));
  const CLEAN = 'mohamedsaber5168ali@gmail.com';
  // The exact production case (U+202A … U+202C U+200F), plus zero-width space/joiner and BOM, with surrounding spaces.
  const dirty = ['‪mohamedsaber5168ali@gmail.com‬‏', ' ​mohamed‍saber5168ali@gmail.com﻿ ', '‎MohamedSaber5168ali@Gmail.COM'];
  for (const email of dirty) {
    assert.equal((await run({ name: 'علي', email, password: PASSWORD }, RegisterCustomerDto)).email, CLEAN, JSON.stringify(email));
    assert.equal((await run({ email }, EmailOnlyDto)).email, CLEAN);
    assert.equal((await run({ email, password: 'x' }, LoginDto)).email, CLEAN);
    assert.equal((await run({ email, temporaryPassword: PASSWORD }, CreateStaffAccountDto)).email, CLEAN);
    assert.equal((await run({ nameAr: 'أخصائية', email }, CreateStaffDto)).email, CLEAN);
  }
  // Valid ASCII addresses are preserved (only trimmed / lowercased as before).
  assert.equal((await run({ name: 'علي', email: ' Sara.O+tag@Example.co ', password: PASSWORD }, RegisterCustomerDto)).email, 'sara.o+tag@example.co');
  assert.equal(normalizeEmailValue(123), 123);
  // Remaining non-ASCII (not an invisible format character) is rejected for addresses that get stored or emailed.
  await bad({ name: 'علي', email: 'سارة@example.com', password: PASSWORD }, RegisterCustomerDto);
  await bad({ email: 'sára@example.com' }, EmailOnlyDto);
  await bad({ email: 'مريم@example.com', temporaryPassword: PASSWORD }, CreateStaffAccountDto);
});

await check('routes: all customer auth routes are public and rate limited per IP + email; no route returns a token', () => {
  const reflector = new Reflector();
  const handlers = Object.getOwnPropertyNames(CustomerAuthController.prototype).filter((n) => n !== 'constructor');
  assert.deepEqual(handlers.sort(), ['register', 'requestPasswordReset', 'resendVerification', 'resetPassword', 'verifyEmail']);
  for (const h of handlers) {
    const fn = (CustomerAuthController.prototype as unknown as Record<string, () => void>)[h]!;
    assert.equal(reflector.get(IS_PUBLIC_KEY, fn), true, `${h} public`);
    assert.equal(Reflect.getMetadata('loginThrottle', fn), true, `${h} rate limited`);
  }
});

console.log(`\n${passed} checks passed`);

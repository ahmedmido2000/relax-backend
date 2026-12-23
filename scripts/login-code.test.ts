/**
 * Passwordless customer sign-in (code by phone or email): address rules, one-time 4-digit codes, attempts and expiry,
 * first sign-in creates the customer, dashboard accounts never get a code. In-memory fakes, no database or network.
 *   npx tsx scripts/login-code.test.ts
 */
import assert from 'node:assert/strict';
import { LOGIN_CODE_MAX_ATTEMPTS, LOGIN_CODE_MAX_PER_WINDOW, LoginCodeService, loginTarget } from '../src/auth/login-code.service.js';
import { DevOutboxMailProvider } from '../src/mail/dev-outbox.provider.js';

let passed = 0;
const t = async (name: string, fn: () => unknown) => { await fn(); passed++; console.log(`  ok   ${name}`); };
const code = (e: unknown) => (e as { getResponse?: () => { error?: { code?: string } } }).getResponse?.().error?.code ?? (e as { code?: string }).code;

type Row = Record<string, any>;
function fakePrisma() {
  const users: Row[] = [];
  const codes: Row[] = [];
  let id = 0;
  const match = (r: Row, where: Row) => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('gt' in v) return r[k] > v.gt;
      if ('increment' in v) return true;
    }
    return r[k] === v;
  });
  const db: any = {
    users, codes,
    user: {
      findFirst: async ({ where }: Row) => users.find((u) => match(u, where)) ?? null,
      create: async ({ data }: Row) => { const u = { id: `u${++id}`, tokenVersion: 0, mustChangePassword: false, emailVerifiedAt: null, phoneVerifiedAt: null, email: null, phone: null, ...data }; users.push(u); return u; },
      update: async ({ where, data }: Row) => { const u = users.find((x) => x.id === where.id)!; Object.assign(u, data); return u; },
    },
    loginCode: {
      count: async ({ where }: Row) => codes.filter((c) => match(c, where)).length,
      create: async ({ data }: Row) => { const c = { id: `c${++id}`, attempts: 0, usedAt: null, createdAt: new Date(Date.now() + id), ...data }; codes.push(c); return c; },
      findFirst: async ({ where }: Row) => [...codes].filter((c) => match(c, where)).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null,
      update: async ({ where, data }: Row) => { const c = codes.find((x) => x.id === where.id)!; if (data.attempts?.increment) c.attempts += data.attempts.increment; return c; },
      updateMany: async ({ where, data }: Row) => { const c = codes.find((x) => x.id === where.id && x.usedAt === null); if (!c) return { count: 0 }; Object.assign(c, data); return { count: 1 }; },
    },
  };
  db.$transaction = async (fn: (tx: unknown) => unknown) => fn(db);
  return db;
}

function setup() {
  const prisma = fakePrisma();
  const mail = new DevOutboxMailProvider();
  const config = { getOrThrow: () => 'test-secret-test-secret-test-secret' } as any;
  const auth = { sessionFor: async (u: Row) => ({ accessToken: 'tok', expiresIn: '12h', user: { id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role } }) } as any;
  const audit = { record: async () => undefined } as any;
  const svc = new LoginCodeService(prisma, config, auth, audit, mail);
  const lastCode = (to: string) => mail.latest(to, 'LOGIN_CODE')!.token;
  return { prisma, svc, lastCode };
}

await t('addresses: Saudi mobiles normalize to +9665…, emails lower-case; a mismatch with the channel is refused', () => {
  assert.equal(loginTarget('PHONE', '0551234567'), '+966551234567');
  assert.equal(loginTarget('PHONE', '+966551234567'), '+966551234567');
  assert.equal(loginTarget('EMAIL', ' Noura@Example.TEST '), 'noura@example.test');
  assert.throws(() => loginTarget('PHONE', '12345'));
  assert.throws(() => loginTarget('PHONE', 'a@b.co'));
  assert.throws(() => loginTarget('EMAIL', '0551234567'));
});

const profile = { firstName: 'نورة', lastName: 'العتيبي', email: 'Noura@Example.test', phone: '0551234567' };

await t('sign in without an account: same answer and limits as a real one, nothing sent, no code works; dashboard accounts too', async () => {
  const { prisma, svc, lastCode } = setup();
  assert.equal(await svc.request('PHONE', '0551234567'), null);
  await prisma.user.create({ data: { name: 'Admin', email: 'admin@example.test', role: 'ADMIN', active: true } });
  assert.equal(await svc.request('EMAIL', 'admin@example.test'), null);
  assert.throws(() => lastCode('admin@example.test'));
  assert.throws(() => lastCode('+966551234567'));
  await assert.rejects(svc.verify('PHONE', '0551234567', '1234'), (e) => code(e) === 'AUTH_CODE_INVALID');
  await assert.rejects(svc.verify('EMAIL', 'nobody@example.test', '1234'), (e) => code(e) === 'AUTH_CODE_INVALID');
  for (let i = 1; i < LOGIN_CODE_MAX_PER_WINDOW; i++) await svc.request('PHONE', '0551234567');
  await assert.rejects(svc.request('PHONE', '0551234567'), (e) => code(e) === 'RATE_LIMITED');
});

await t('create account by phone: saves name, email and mobile; the mobile is verified; the code works once', async () => {
  const { prisma, svc, lastCode } = setup();
  await svc.request('PHONE', '0551234567', 'ar', new Date(), profile);
  const c = lastCode('+966551234567');
  assert.match(c, /^\d{4}$/);
  assert.notEqual(prisma.codes[0].codeHash, c, 'only a hash is stored');
  const res = await svc.verify('PHONE', '0551234567', c, 'ar', new Date(), profile);
  assert.equal(res.isNew, true);
  const u = prisma.users[0];
  assert.deepEqual([u.role, u.name, u.email, u.phone], ['CLIENT', 'نورة العتيبي', 'noura@example.test', '+966551234567']);
  assert.ok(u.phoneVerifiedAt);
  assert.equal(u.emailVerifiedAt, null);
  await assert.rejects(svc.verify('PHONE', '0551234567', c), (e) => code(e) === 'AUTH_CODE_INVALID');
});

await t('create account: a taken address is reported only after the code, which is then used up; the code must go to the profile\'s own address', async () => {
  const { prisma, svc, lastCode } = setup();
  await assert.rejects(svc.request('PHONE', '0559999999', 'ar', new Date(), profile), (e) => code(e) === 'VALIDATION_FAILED');
  await prisma.user.create({ data: { name: 'x', email: 'noura@example.test', role: 'CLIENT', active: true } });
  await svc.request('PHONE', '0551234567', 'ar', new Date(), profile);
  const c = lastCode('+966551234567');
  await assert.rejects(svc.verify('PHONE', '0551234567', c, 'ar', new Date(), profile), (e) => code(e) === 'EMAIL_TAKEN');
  await assert.rejects(svc.verify('PHONE', '0551234567', c, 'ar', new Date(), { ...profile, email: 'free@example.test' }), (e) => code(e) === 'AUTH_CODE_INVALID');
  // Her own address already has an account: the code signs her in to it, nothing is created.
  await svc.request('EMAIL', 'noura@example.test', 'ar', new Date(), profile);
  const res = await svc.verify('EMAIL', 'noura@example.test', lastCode('noura@example.test'), 'ar', new Date(), profile);
  assert.equal(res.isNew, false);
  assert.equal(prisma.users.length, 1);
  assert.equal(prisma.users[0].name, 'x');
  await assert.rejects(svc.request('EMAIL', 'noura@example.test', 'ar', new Date(), { ...profile, email: 'other@example.test', phone: '0551234567' }), (e) => code(e) === 'VALIDATION_FAILED');
});

await t('email sign-in of an existing customer signs her in (not new) and marks the email verified', async () => {
  const { prisma, svc, lastCode } = setup();
  await prisma.user.create({ data: { name: 'نورة', email: 'noura@example.test', role: 'CLIENT', active: true } });
  await svc.request('EMAIL', 'Noura@example.test');
  const res = await svc.verify('EMAIL', 'noura@example.test', lastCode('noura@example.test'));
  assert.equal(res.isNew, false);
  assert.equal(prisma.users.length, 1);
  assert.ok(prisma.users[0].emailVerifiedAt);
});

await t(`a wrong code counts an attempt; after ${LOGIN_CODE_MAX_ATTEMPTS} even the right one is refused`, async () => {
  const { svc, lastCode, prisma } = setup();
  await prisma.user.create({ data: { name: 'نورة', phone: '+966551234567', role: 'CLIENT', active: true } });
  await svc.request('PHONE', '0551234567');
  const right = lastCode('+966551234567');
  const wrong = right === '0000' ? '1111' : '0000';
  for (let i = 0; i < LOGIN_CODE_MAX_ATTEMPTS; i++) {
    await assert.rejects(svc.verify('PHONE', '0551234567', wrong), (e) => code(e) === 'AUTH_CODE_INVALID');
  }
  await assert.rejects(svc.verify('PHONE', '0551234567', right), (e) => code(e) === 'AUTH_CODE_INVALID');
});

await t('an expired code is refused; only the newest code counts', async () => {
  const { svc, lastCode, prisma } = setup();
  await prisma.user.create({ data: { name: 'نورة', phone: '+966551234567', role: 'CLIENT', active: true } });
  await svc.request('PHONE', '0551234567');
  const first = lastCode('+966551234567');
  prisma.codes[0].createdAt = new Date(Date.now() - 1000);
  await svc.request('PHONE', '0551234567');
  const second = lastCode('+966551234567');
  if (first !== second) await assert.rejects(svc.verify('PHONE', '0551234567', first), (e) => code(e) === 'AUTH_CODE_INVALID');
  const later = new Date(Date.now() + 6 * 60_000);
  await assert.rejects(svc.verify('PHONE', '0551234567', second, 'ar', later), (e) => code(e) === 'AUTH_CODE_INVALID');
});

await t('too many requests for one address are limited', async () => {
  const { prisma, svc } = setup();
  await prisma.user.create({ data: { name: 'نورة', phone: '+966551234567', role: 'CLIENT', active: true } });
  for (let i = 0; i < LOGIN_CODE_MAX_PER_WINDOW; i++) await svc.request('PHONE', '0551234567');
  await assert.rejects(svc.request('PHONE', '0551234567'), (e) => code(e) === 'RATE_LIMITED');
});

await t('email code greets the customer by name; phone codes go by SMS only when it is configured, and channels() says so', async () => {
  const prisma = fakePrisma();
  const mails: any[] = []; const sms: any[] = []; let smsReady = false;
  const mail = { configured: true, send: async () => undefined, sendNotification: async (m: unknown) => void mails.push(m) } as any;
  const messaging = { isConfigured: () => smsReady, send: async (m: unknown) => { sms.push(m); return 'SENT'; } } as any;
  const svc = new LoginCodeService(prisma, { getOrThrow: () => 'secret' } as any, {} as any, {} as any, mail, messaging);
  await prisma.user.create({ data: { name: 'أحمد', email: 'ahmed@example.test', phone: '+966551234567', role: 'CLIENT', active: true } });
  await svc.request('EMAIL', 'ahmed@example.test');
  assert.equal(mails[0].recipientName, 'أحمد');
  assert.match(mails[0].code, /^\d{4}$/);
  await svc.request('EMAIL', profile.email, 'ar', new Date(), profile);
  assert.equal(mails[1].recipientName, 'نورة');
  assert.deepEqual(svc.channels(), { email: true, phone: false });
  assert.equal(await svc.request('PHONE', '0551234567'), null);
  assert.equal(sms.length, 0);
  smsReady = true;
  assert.deepEqual(svc.channels(), { email: true, phone: true });
  assert.equal(await svc.request('PHONE', '0551234567'), null, 'the code is never returned outside the dev outbox');
  assert.equal(sms[0].to, '+966551234567');
  assert.match(sms[0].text, /\d{4}/);
});

console.log(`\n${passed} passed`);

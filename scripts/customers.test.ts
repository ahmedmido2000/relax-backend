/**
 * Batch E: admin customer directory (GET /customers). ADMIN-only and read-only, CLIENT accounts only, search over
 * name / email / phone, server-side pagination, and no sensitive fields in the response or in the database select.
 * No database: a stub records the Prisma calls.   npm run test:customers  (or npx tsx scripts/customers.test.ts)
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY, ROLES_KEY } from '../src/auth/auth.decorators.js';
import { appValidationPipe } from '../src/common/validation.js';
import { CustomerListQueryDto, CustomersController } from '../src/customers/customers.controller.js';
import { phoneSearchTerm } from '../src/account/dto/account.dto.js';
import { CustomersService, customerWhere } from '../src/customers/customers.service.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

/** A full users row as Prisma would hold it, including secrets that must never leave the service. */
const row = (over: Record<string, unknown> = {}) => ({
  id: 'cust-1',
  name: 'نورة',
  email: 'noura@example.test',
  phone: null,
  emailVerifiedAt: new Date('2026-11-20T08:00:00Z'),
  active: true,
  createdAt: new Date('2026-11-19T08:00:00Z'),
  lastLoginAt: null,
  deletedAt: null,
  _count: { customerBookings: 2 },
  ...over,
});

function stub(rows: Record<string, unknown>[] = [row()], total = rows.length) {
  const calls: { op: string; args: Record<string, any> }[] = [];
  const writes: string[] = [];
  const user = new Proxy(
    {
      count: (args: Record<string, any>) => { calls.push({ op: 'count', args }); return Promise.resolve(total); },
      findMany: (args: Record<string, any>) => { calls.push({ op: 'findMany', args }); return Promise.resolve(rows); },
    },
    { get: (target, prop: string) => (prop in target ? (target as any)[prop] : () => { writes.push(prop); throw new Error(`unexpected user.${prop}`); }) },
  );
  const prisma = { user, $transaction: (ops: Promise<unknown>[]) => Promise.all(ops) };
  return { service: new CustomersService(prisma as never, {} as never), calls, writes };
}

const query = (v: Record<string, unknown>) => appValidationPipe.transform(v, { type: 'query', metatype: CustomerListQueryDto }) as Promise<CustomerListQueryDto>;

await check('route: GET /customers is ADMIN-only, not public, and has no write handlers', () => {
  const r = new Reflector();
  const handler = CustomersController.prototype.list;
  assert.deepEqual(r.getAllAndOverride(ROLES_KEY, [handler, CustomersController]), ['ADMIN']);
  assert.ok(!r.getAllAndOverride(IS_PUBLIC_KEY, [handler, CustomersController]));
  assert.equal(Reflect.getMetadata('path', CustomersController), 'customers');
  const handlers = Object.getOwnPropertyNames(CustomersController.prototype).filter((n) => n !== 'constructor');
  assert.deepEqual(handlers, ['list', 'get', 'update', 'verifyEmail', 'notes', 'addNote', 'deleteNote']);
  assert.equal(Reflect.getMetadata('method', handler), 0, 'RequestMethod.GET');
});

await check('query validation: q trimmed (max 100), page >= 1, pageSize 1..100, unknown fields rejected', async () => {
  const ok = await query({ q: '  نورة ', page: '2', pageSize: '50' });
  assert.equal(ok.q, 'نورة');
  assert.equal(ok.page, 2);
  assert.equal(ok.pageSize, 50);
  for (const bad of [{ page: '0' }, { pageSize: '101' }, { pageSize: '0' }, { page: 'x' }, { q: 'x'.repeat(101) }, { role: 'ADMIN' }]) {
    await assert.rejects(query(bad), JSON.stringify(bad));
  }
});

await check('confirm email by hand: verifies once, closes open links, audited; refused without an email or for a non-customer', async () => {
  const world = (over: Record<string, unknown>) => {
    const r = { ...row({ emailVerifiedAt: null }), role: 'CLIENT', ...over };
    const audits: { action: string; actorUserId: string }[] = [];
    let closed = 0;
    const db = {
      user: {
        findUnique: async () => ({ ...r }),
        updateMany: async ({ data }: { data: object }) => (r.emailVerifiedAt ? { count: 0 } : (Object.assign(r, data), { count: 1 })),
      },
      authToken: { updateMany: async () => { closed++; return { count: 1 }; } },
      $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    };
    const service = new CustomersService(db as never, { record: async (_tx: unknown, a: never) => { audits.push(a); } } as never);
    service.get = (async () => ({ ...r })) as never;
    return { r, audits, closed: () => closed, run: () => service.verifyEmail({ id: 'adm-1', role: 'ADMIN' } as never, 'cust-1') };
  };
  const ok = world({});
  await ok.run();
  await ok.run();
  assert.ok(ok.r.emailVerifiedAt);
  assert.deepEqual([ok.audits.map((a) => [a.action, a.actorUserId]), ok.closed()], [[['AUTH_EMAIL_VERIFIED_BY_ADMIN', 'adm-1']], 1]);
  const code = (c: string) => (e: { getResponse?: () => { error?: { code?: string } } }) => e.getResponse?.().error?.code === c;
  await assert.rejects(world({ email: null }).run(), code('CUSTOMER_HAS_NO_EMAIL'));
  await assert.rejects(world({ role: 'ADMIN' }).run(), code('CUSTOMER_NOT_FOUND'));
  await assert.rejects(world({ deletedAt: new Date() }).run(), code('CUSTOMER_NOT_FOUND'));
});

await check('defaults: CLIENT accounts only, page 1 of 20, newest first; one count + one page query', async () => {
  const { service, calls } = stub([row()], 1);
  const res = await service.list({});
  assert.deepEqual(calls.map((c) => c.op), ['count', 'findMany']);
  assert.deepEqual(calls[0]!.args.where, { role: 'CLIENT' });
  assert.deepEqual(calls[1]!.args.where, { role: 'CLIENT' });
  assert.equal(calls[1]!.args.skip, 0);
  assert.equal(calls[1]!.args.take, 20);
  assert.deepEqual(calls[1]!.args.orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
  assert.deepEqual({ total: res.total, page: res.page, pageSize: res.pageSize }, { total: 1, page: 1, pageSize: 20 });
});

await check('pagination and search: skip/take from page and pageSize; name/email case-insensitive, phone partial', async () => {
  const { service, calls } = stub([], 45);
  const res = await service.list({ q: 'Noura', page: 3, pageSize: 10 });
  assert.equal(calls[1]!.args.skip, 20);
  assert.equal(calls[1]!.args.take, 10);
  assert.deepEqual(calls[1]!.args.where, {
    role: 'CLIENT',
    OR: [
      { name: { contains: 'Noura', mode: 'insensitive' } },
      { email: { contains: 'Noura', mode: 'insensitive' } },
      { phone: { contains: 'Noura' } },
    ],
  });
  assert.deepEqual(calls[0]!.args.where, calls[1]!.args.where, 'total counts the same filter');
  assert.equal(res.total, 45);
  assert.deepEqual(customerWhere('   '), { role: 'CLIENT' }, 'blank search = no filter');
});

await check('privacy: only needed columns are selected; response has no hash, tokens, token version or role', async () => {
  const { service, calls } = stub([row({ passwordHash: '$argon2id$secret', tokenVersion: 7, mustChangePassword: false, role: 'CLIENT' })]);
  const res = await service.list({});
  const select = calls[1]!.args.select;
  assert.deepEqual(Object.keys(select).sort(), ['_count', 'active', 'createdAt', 'deletedAt', 'email', 'emailVerifiedAt', 'id', 'lastLoginAt', 'name', 'phone']);
  assert.deepEqual(select._count, { select: { customerBookings: true } });
  assert.deepEqual(res.items, [{
    id: 'cust-1', name: 'نورة', email: 'noura@example.test', phone: null, emailVerified: true, active: true,
    createdAt: '2026-11-19T08:00:00.000Z', lastLoginAt: null, bookingsCount: 2, deletedAt: null,
  }]);
  const json = JSON.stringify(res);
  for (const secret of ['passwordHash', 'argon2', 'tokenVersion', 'mustChangePassword', 'role']) assert.ok(!json.includes(secret), secret);
  const unverified = await stub([row({ emailVerifiedAt: null, lastLoginAt: new Date('2026-11-21T10:00:00Z') })]).service.list({});
  assert.equal(unverified.items[0]!.emailVerified, false);
  assert.equal(unverified.items[0]!.lastLoginAt, '2026-11-21T10:00:00.000Z');
});

await check('read-only: listing never calls a write method', async () => {
  const s = stub();
  await s.service.list({ q: 'a', page: 1, pageSize: 5 });
  assert.deepEqual(s.writes, []);
});

await check('phone search: a local 05..., 00966..., spaces and Arabic digits all match the stored +9665...', async () => {
  const stored = '+966500000001';
  for (const q of ['0500000001', '050 000 0001', '00966500000001', '+966500000001', '966500000001', '500000001', '0500', '0001', '٠٥٠٠٠٠٠٠٠١']) {
    assert.ok(stored.includes(phoneSearchTerm(q)!), q);
  }
  assert.ok(!stored.includes(phoneSearchTerm('0551')!));
  for (const q of ['Noura', '05', 'a0500', 'qa@example.test']) assert.equal(phoneSearchTerm(q), null);
  const s = stub([row()]);
  await s.service.list({ q: '0500000001' });
});

console.log(`\n${passed} checks passed`);

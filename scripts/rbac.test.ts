/**
 * W2-F4 RBAC on the in-memory FakePrisma: PermissionGuard against the real controller metadata, legacy admins (no role
 * assignment = full access), the 6 seeded roles, multi-role unions, branch scope on bookings and staff, role
 * assignment endpoints (audit, rules, lockout protection, concurrency), and the migration seed matching the catalog.
 *   npx tsx scripts/rbac.test.ts
 *
 * Only real PostgreSQL verifies: the unique keys (incl. the partial index for branch_id NULL), the advisory lock and
 * the seed INSERTs. Here transactions are serialized and duplicates are checked by the service.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Controller, Get, type ExecutionContext } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants.js';
import { Reflector } from '@nestjs/core';
import { AuditService } from '../src/audit/audit.service.js';
import { ROLES_KEY, Roles, type AuthUser } from '../src/auth/auth.decorators.js';
import { BookingsController, MyBookingsController, StaffBookingsController } from '../src/bookings/bookings.controller.js';
import { BookingsService } from '../src/bookings/bookings.service.js';
import { appValidationPipe } from '../src/common/validation.js';
import { CommissionPeriodsService } from '../src/commissions/commission-periods.service.js';
import { scopedStaffWhere } from '../src/commissions/commissions.service.js';
import { CommissionsController, MyCommissionsController } from '../src/commissions/commissions.controller.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';
import { MyPaymentsController, PaymentsController } from '../src/payments/payments.controller.js';
import { branchScope, hasPermission, scopedBranchFilter } from '../src/rbac/access.js';
import { AssignRoleDto } from '../src/rbac/dto/rbac.dto.js';
import { PermissionGuard } from '../src/rbac/permission.guard.js';
import { PERMISSIONS_KEY } from '../src/rbac/permissions.decorator.js';
import { ALL_PERMISSION_KEYS, PERMISSIONS, ROLES, permissionSeedId, roleSeedId, type PermissionKey } from '../src/rbac/permissions.js';
import { AdminUsersController, MyPermissionsController, RbacCatalogController, UserRolesController } from '../src/rbac/roles.controller.js';
import { AdminUsersQueryDto } from '../src/rbac/dto/rbac.dto.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { JwtService } from '@nestjs/jwt';
import { RolesService } from '../src/rbac/roles.service.js';
import { ReviewsController } from '../src/reviews/reviews.controller.js';
import { StaffScheduleService } from '../src/staff/staff-schedule.service.js';
import { StaffController } from '../src/staff/staff.controller.js';
import { StaffService } from '../src/staff/staff.service.js';
import { FakePrisma } from './support/fake-prisma.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

type Model = FakePrisma['user'];
/** FakePrisma + RBAC tables seeded like the migration, bookings with add-ons; serialized transactions. */
class RbacFake extends FakePrisma {
  override booking: Model;
  bookingAddon: Model;
  payment: Model;
  role: Model;
  permission: Model;
  rolePermission: Model;
  roleAssignment: Model;
  queries = 0;
  private queue: Promise<unknown> = Promise.resolve();
  constructor() {
    super();
    const model = (t: string, p: string) => (this as unknown as { model: (t: string, p: string) => Model }).model(t, p);
    Object.assign(this.tables, { booking: [], bookingAddon: [], payment: [], role: [], permission: [], rolePermission: [], roleAssignment: [] });
    this.booking = model('booking', 'bk');
    this.bookingAddon = model('bookingAddon', 'ba');
    this.payment = model('payment', 'pay');
    this.role = model('role', 'role');
    this.permission = model('permission', 'perm');
    this.rolePermission = model('rolePermission', 'rp');
    this.roleAssignment = model('roleAssignment', 'ra');
    // Seed exactly like the f4_rbac migration.
    for (const r of ROLES) this.tables.role!.push({ id: roleSeedId(r.key), key: r.key, nameAr: r.nameAr, system: true, createdAt: new Date(), updatedAt: new Date() });
    for (const p of PERMISSIONS) this.tables.permission!.push({ id: permissionSeedId(p.key), key: p.key, descriptionAr: p.descriptionAr, createdAt: new Date() });
    for (const r of ROLES) for (const k of r.permissions) this.tables.rolePermission!.push({ roleId: roleSeedId(r.key), permissionId: permissionSeedId(k) });
    const counted = this.roleAssignment;
    this.roleAssignment = new Proxy(counted, { get: (t, prop) => { this.queries++; return (t as Record<string | symbol, unknown>)[prop]; } });
  }
  override async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
    if (/FROM bookings WHERE id = \? FOR UPDATE/.test(strings.join('?'))) {
      return this.tables.booking!.some((b) => b.id === values[0]) ? [{ id: values[0] }] : [];
    }
    return super.$queryRaw(strings, ...values);
  }
  override async $transaction<T>(fn: (tx: FakePrisma) => Promise<T>): Promise<T> {
    const run = async () => {
      const snapshot = Object.fromEntries(Object.entries(this.tables).map(([k, rows]) => [k, rows.map((r) => ({ ...r }))]));
      try {
        return await fn(this);
      } catch (e) {
        this.tables = snapshot;
        throw e;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

const D = (n: number) => new Prisma.Decimal(n);
const PAST = new Date(Date.now() - 2 * 60 * 60 * 1000);

function world() {
  const db = new RbacFake();
  db.tables.branch!.push({ id: 'br-a', nameAr: 'فرع الشمال', active: true, cityId: 'c1' }, { id: 'br-b', nameAr: 'فرع الجنوب', active: true, cityId: 'c1' });
  db.tables.user!.push(
    { id: 'adm-root', name: 'مديرة النظام', role: 'ADMIN', active: true },
    { id: 'adm-2', name: 'مديرة ثانية', role: 'ADMIN', active: true },
    { id: 'adm-acc', name: 'محاسبة', role: 'ADMIN', active: true },
    { id: 'adm-cs', name: 'خدمة العملاء', role: 'ADMIN', active: true },
    { id: 'adm-bm', name: 'مديرة فرع', role: 'ADMIN', active: true },
    { id: 'adm-multi', name: 'متعددة', role: 'ADMIN', active: true },
    { id: 'usr-staff', name: 'أخصائية', role: 'STAFF', active: true },
    { id: 'cust-1', name: 'نورة', role: 'CLIENT', active: true },
  );
  for (const u of db.tables.user!) u.createdAt ??= new Date('2026-11-20T08:00:00Z');
  db.tables.staff!.push(
    { id: 'st-a', userId: 'usr-staff', nameAr: 'مريم', branchId: 'br-a', active: true, commissionRate: D(30), createdAt: new Date(), updatedAt: new Date() },
    { id: 'st-b', userId: null, nameAr: 'هند', branchId: 'br-b', active: true, commissionRate: D(25), createdAt: new Date(), updatedAt: new Date() },
    { id: 'st-none', userId: null, nameAr: 'بدون فرع', branchId: null, active: true, commissionRate: D(20), createdAt: new Date(), updatedAt: new Date() },
  );
  const booking = (id: string, branchId: string, staffId: string) => ({
    id, customerId: 'cust-1', branchId, serviceId: 'srv', staffId, date: new Date('2026-11-25T00:00:00Z'), startTime: '10:00', endTime: '11:00',
    startsAt: PAST, endsAt: PAST, durationMinutes: 60, status: 'CONFIRMED', serviceNameAr: 'مساج', servicePrice: D(100), discountableAmount: D(100),
    discountAmount: D(0), discountSource: null, discountReference: null, deliveryFee: D(0), vatRate: D(0.15), vatAmount: D(13.04), totalPayable: D(100),
    pricingBreakdown: {}, customerNotes: null, cancelledAt: null, cancelledByUserId: null, cancellationReason: null, cancellationFeePercent: null,
    paidAmount: D(0), paymentStatus: 'UNPAID', createdAt: new Date(), updatedAt: new Date(),
  });
  db.tables.booking!.push(booking('bk-a', 'br-a', 'st-a'), booking('bk-b', 'br-b', 'st-b'));
  const assign = (userId: string, roleKey: string, branchId: string | null = null) =>
    db.tables.roleAssignment!.push({ id: `ra-${userId}-${roleKey}-${branchId ?? 'all'}`, userId, roleId: roleSeedId(roleKey), branchId, assignedByUserId: 'adm-root', createdAt: new Date() });
  assign('adm-acc', 'ACCOUNTANT');
  assign('adm-cs', 'CUSTOMER_SERVICE');
  assign('adm-bm', 'BRANCH_MANAGER', 'br-a');
  assign('adm-multi', 'ACCOUNTANT');
  assign('adm-multi', 'CUSTOMER_SERVICE');
  const audit = new AuditService(db as never);
  const guard = new PermissionGuard(new Reflector(), db as never);
  const bookingsSvc = new BookingsService(db as never, {} as never, audit);
  const notifications = new NotificationsService(db as never);
  const staffSvc = new StaffService(db as never, audit, notifications);
  const staffCtl = new StaffController(staffSvc, new StaffScheduleService(db as never, audit, notifications, staffSvc));
  const roles = new RolesService(db as never, audit);
  return { db, audit, guard, bookings: new BookingsController(bookingsSvc), staffCtl, roles, assign };
}

const ctx = (cls: { prototype: object }, method: string, user?: AuthUser): ExecutionContext => {
  const handler = (cls.prototype as Record<string, () => unknown>)[method];
  if (!handler) throw new Error(`${(cls as unknown as { name: string }).name}.${method} missing`);
  const req = { user };
  return { getHandler: () => handler, getClass: () => cls, switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
};
/** Runs the guard like Nest does; returns the request user (with `access`) when allowed. */
async function enter(w: ReturnType<typeof world>, cls: { prototype: object }, method: string, user: AuthUser): Promise<AuthUser> {
  const u = { ...user };
  await w.guard.canActivate(ctx(cls, method, u));
  return u;
}
const admin = (id: string): AuthUser => ({ id, role: 'ADMIN' });
const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort();

/** Every exported controller class of src (by @Controller metadata). */
async function allControllers(): Promise<{ name: string; cls: { prototype: object } }[]> {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = path.join(dir, f);
      if (statSync(p).isDirectory()) { if (f !== 'generated') walk(p); } else if (f.endsWith('.controller.ts')) files.push(p);
    }
  };
  walk(path.join(root, 'src'));
  const out: { name: string; cls: { prototype: object } }[] = [];
  for (const f of files) {
    const mod = (await import(pathToFileURL(f).href)) as Record<string, unknown>;
    for (const [name, v] of Object.entries(mod)) {
      if (typeof v === 'function' && Reflect.getMetadata(PATH_METADATA, v) !== undefined) out.push({ name, cls: v as { prototype: object } });
    }
  }
  return out;
}
const routeMethods = (cls: { prototype: object }) =>
  Object.getOwnPropertyNames(cls.prototype).filter((m) => m !== 'constructor' && Reflect.getMetadata(PATH_METADATA, (cls.prototype as Record<string, unknown>)[m] as object) !== undefined);

// ───────────── Catalog and seed ─────────────

await check('catalog: 6 system roles, 64 permissions (clients:update added 2026-12-17), 116 role links; SYSTEM_ADMIN has all; matrix as approved', () => {
  assert.equal(ROLES.length, 6);
  assert.equal(PERMISSIONS.length, 64);
  assert.equal(new Set(ALL_PERMISSION_KEYS).size, 64, 'unique keys');
  assert.equal(ROLES.reduce((n, r) => n + r.permissions.length, 0), 116);
  const perms = (k: string) => new Set(ROLES.find((r) => r.key === k)!.permissions);
  assert.equal(perms('SYSTEM_ADMIN').size, 64);
  const mgmt = perms('MANAGEMENT');
  assert.ok(!mgmt.has('roles:assign') && !mgmt.has('settings:read') && !mgmt.has('settings:update') && mgmt.has('roles:read'));
  assert.ok(['bookings:create', 'bookings:update', 'bookings:cancel', 'staff:create', 'staff:update', 'staff:deactivate', 'staff:accounts', 'clients:read', 'reports:read'].every((k) => mgmt.has(k as never)));
  assert.ok(!mgmt.has('payments:confirm') && !mgmt.has('commissions:pay'));
  assert.deepEqual([...perms('CUSTOMER_SERVICE')].sort(), ['bookings:read', 'bookings:update', 'clients:read', 'clients:update', 'reviews:moderate', 'reviews:read']);
  assert.deepEqual([...perms('ACCOUNTANT')].sort(), ['bookings:read', 'commissions:pay', 'commissions:read', 'payments:confirm', 'payments:read', 'payments:reject', 'reports:read']);
  assert.deepEqual([...perms('SUPERVISOR')].sort(), ['bookings:read', 'bookings:update', 'reports:read', 'staff:read', 'staff:update']);
  assert.deepEqual([...perms('BRANCH_MANAGER')].sort(), [...perms('SUPERVISOR')].sort());
  for (const r of ROLES) for (const k of r.permissions) assert.ok(ALL_PERMISSION_KEYS.includes(k), `${r.key}: ${k}`);
});

await check('migration seed matches the catalog exactly (roles, permissions, links) and never touches users', () => {
  const dir = path.join(root, 'prisma/migrations');
  const name = readdirSync(dir).find((d) => d.endsWith('_f4_rbac'))!;
  assert.ok(name > '20261125180000_f3_commissions', 'sorts after f3_commissions');
  const base = readFileSync(path.join(dir, name, 'migration.sql'), 'utf8');
  // Later RBAC migrations (…_rbac_*) add permissions and links to the same seed.
  const sql = [base, ...readdirSync(dir).filter((d) => /_rbac_/.test(d)).sort().map((d) => readFileSync(path.join(dir, d, 'migration.sql'), 'utf8'))].join('\n');
  for (const r of ROLES) assert.ok(sql.includes(`('${roleSeedId(r.key)}', '${r.key}', '${r.nameAr}', true,`), r.key);
  for (const p of PERMISSIONS) assert.ok(sql.includes(`('${permissionSeedId(p.key)}', '${p.key}', '${p.descriptionAr}',`), p.key);
  const links = [...new Set([...sql.matchAll(/^ {2}\('([A-Z_]+)', '([a-z-]+:[a-z]+)'\)/gm)].map((m) => `${m[1]} ${m[2]}`))];
  assert.deepEqual(links.sort(), ROLES.flatMap((r) => r.permissions.map((k) => `${r.key} ${k}`)).sort());
  assert.equal((base.match(/ON CONFLICT[^;]*DO NOTHING;/g) ?? []).length, 3, 'idempotent inserts');
  assert.ok(!/INSERT INTO "users"|UPDATE "users"|INSERT INTO "user_roles"/.test(sql), 'no user rows or assignments seeded');
  assert.ok(sql.includes('WHERE "branch_id" IS NULL'), 'partial unique index for global assignments');
});

// ───────────── Guard (a, b, c, f, i, j) ─────────────

await check('a/j. every ADMIN route has @Permissions, and a legacy admin (no assignment) passes all of them', async () => {
  const w = world();
  const controllers = await allControllers();
  let adminRoutes = 0;
  for (const { name, cls } of controllers) {
    for (const m of routeMethods(cls)) {
      const handler = (cls.prototype as Record<string, object>)[m]!;
      const roles = Reflect.getMetadata(ROLES_KEY, handler) ?? Reflect.getMetadata(ROLES_KEY, cls);
      if (!(Array.isArray(roles) && roles.length === 1 && roles[0] === 'ADMIN')) continue;
      adminRoutes++;
      const perms = Reflect.getMetadata(PERMISSIONS_KEY, handler) as PermissionKey[] | undefined;
      assert.ok(perms?.length, `${name}.${m} has no @Permissions`);
      for (const p of perms) assert.ok(ALL_PERMISSION_KEYS.includes(p), `${name}.${m}: unknown ${p}`);
      assert.equal(await w.guard.canActivate(ctx(cls, m, admin('adm-root'))), true, `${name}.${m}`);
    }
  }
  assert.equal(adminRoutes, 185, '1 confirm-customer-email route + 1 staff-availability route + 2 gateway-refund routes (retry, wallet) + 1 staff-names route + 1 gift-card summary route + 2 mail routes (status, test) + 14 order routes + 1 setup-status route + 5 delivery-zone routes + 5 campaign routes + 11 routes for session packs, abandoned carts, refunds report and services CSV + 6 work-schedule routes + 1 staff-alerts route + 6 commission-period routes + 6 customer-insight routes (overview, settings, duplicates, merge, export, import) + 4 payment-link routes (list, counts, create, cancel) + 7 order-stage routes (list, create, reorder, update, delete, booking stage, stage history) + 1 record-payment route + 4 WhatsApp routes + 1 booking-settings route + 1 service branch-price route + 2 notification-template routes + 3 team-member routes (create, activate, reset password) + 70 annotated F1–F7/W2 routes + 6 role routes + GET /users + 3 blocked-period routes + 8 site routes (contact reply added) + 11 dashboard routes (bookings 2, customers 5, reviews 1, content 1, reports 2)');
});

await check('b. ACCOUNTANT: payments confirm/reject and commission payouts allowed; staff:update, roles and reviews denied', async () => {
  const w = world();
  for (const m of ['list', 'get', 'confirm', 'reject']) await enter(w, PaymentsController, m, admin('adm-acc'));
  await enter(w, CommissionsController, 'pay', admin('adm-acc'));
  await enter(w, BookingsController, 'list', admin('adm-acc'));
  for (const [cls, m] of [[StaffController, 'update'], [StaffController, 'create'], [UserRolesController, 'assign'], [ReviewsController, 'moderate']] as const) {
    await rejects(enter(w, cls, m, admin('adm-acc')), 'FORBIDDEN', 403);
  }
});

await check('c. CUSTOMER_SERVICE: reads and updates bookings, moderates reviews; cannot confirm payments or touch commissions', async () => {
  const w = world();
  await enter(w, BookingsController, 'list', admin('adm-cs'));
  await enter(w, BookingsController, 'updateStatus', admin('adm-cs'));
  await enter(w, ReviewsController, 'moderate', admin('adm-cs'));
  for (const [cls, m] of [[PaymentsController, 'confirm'], [PaymentsController, 'list'], [CommissionsController, 'list'], [StaffController, 'list']] as const) {
    await rejects(enter(w, cls, m, admin('adm-cs')), 'FORBIDDEN', 403);
  }
});

await check('f. multi-role (ACCOUNTANT + CUSTOMER_SERVICE): union of both permission sets, nothing more', async () => {
  const w = world();
  await enter(w, PaymentsController, 'confirm', admin('adm-multi'));
  await enter(w, ReviewsController, 'moderate', admin('adm-multi'));
  await enter(w, CommissionsController, 'pay', admin('adm-multi'));
  const u = await enter(w, BookingsController, 'list', admin('adm-multi'));
  assert.ok(hasPermission(u.access, 'clients:read') && hasPermission(u.access, 'payments:reject'));
  await rejects(enter(w, StaffController, 'update', admin('adm-multi')), 'FORBIDDEN', 403);
  await rejects(enter(w, UserRolesController, 'assign', admin('adm-multi')), 'FORBIDDEN', 403);
});

await check('i. STAFF and CLIENT routes are untouched (no role lookup, no access attached); non-admins on admin routes left to @Roles', async () => {
  const w = world();
  w.db.queries = 0;
  const staff: AuthUser = { id: 'usr-staff', role: 'STAFF' };
  const client: AuthUser = { id: 'cust-1', role: 'CLIENT' };
  for (const m of ['list', 'get', 'updateStatus']) assert.equal(await w.guard.canActivate(ctx(StaffBookingsController, m, staff)), true);
  assert.equal(await w.guard.canActivate(ctx(MyCommissionsController, 'listMine', staff)), true);
  for (const m of ['list', 'get', 'cancel']) assert.equal(await w.guard.canActivate(ctx(MyBookingsController, m, client)), true);
  for (const m of ['submit', 'list']) assert.equal(await w.guard.canActivate(ctx(MyPaymentsController, m, client)), true);
  assert.equal(w.db.queries, 0, 'no role lookup for STAFF / CLIENT');
  // On an ADMIN route the AuthGuard already refuses other roles (403); the PermissionGuard does not decide for them.
  assert.equal(await w.guard.canActivate(ctx(PaymentsController, 'confirm', client)), true);
  await rejects(w.guard.canActivate(ctx(PaymentsController, 'confirm', undefined)), 'UNAUTHENTICATED', 401);
});

await check('staff names: CUSTOMER_SERVICE and ACCOUNTANT get names only (no phone, email or commission rate), limited to their branches', async () => {
  const w = world();
  for (const id of ['adm-cs', 'adm-acc']) {
    const u = await enter(w, StaffController, 'names', admin(id));
    const rows = await w.staffCtl.names(u);
    assert.deepEqual(ids(rows), ['st-a', 'st-b', 'st-none'], id);
    assert.deepEqual(Object.keys(rows[0]!).sort(), ['active', 'branchId', 'id', 'nameAr', 'serviceIds']);
  }
  assert.deepEqual(ids(await w.staffCtl.names(await enter(w, StaffController, 'names', admin('adm-bm')))), ['st-a'], 'branch manager: her branch only');
});

await check('commissions: an accountant of one branch sees, sums and pays her branch only; closing a period needs all branches', async () => {
  const w = world();
  w.db.tables.user!.push({ id: 'adm-acc-a', name: 'محاسبة فرع', role: 'ADMIN', active: true, createdAt: new Date() });
  w.assign('adm-acc-a', 'ACCOUNTANT', 'br-a');
  const scoped = scopedStaffWhere(branchScope((await enter(w, CommissionsController, 'list', admin('adm-acc-a'))).access, 'commissions:read'));
  assert.deepEqual(scoped, { staff: { branchId: { in: ['br-a'] } } });
  assert.deepEqual(scopedStaffWhere(branchScope((await enter(w, CommissionsController, 'list', admin('adm-acc'))).access, 'commissions:read')), {}, 'no branch = no filter');
  const actor = await enter(w, CommissionsController, 'pay', admin('adm-acc-a'));
  await rejects(new CommissionPeriodsService(w.db as never, w.audit).close(actor, '2026-10-01', '2026-10-31'), 'BRANCH_SCOPE_FORBIDDEN', 403);
});

await check('deny by default: an ADMIN-only route without @Permissions is for full administrators only', async () => {
  @Roles('ADMIN')
  @Controller('unannotated')
  class UnannotatedController {
    @Get()
    list() { return []; }
  }
  const w = world();
  assert.equal(await w.guard.canActivate(ctx(UnannotatedController, 'list', admin('adm-root'))), true, 'legacy');
  w.assign('adm-2', 'SYSTEM_ADMIN');
  assert.equal(await w.guard.canActivate(ctx(UnannotatedController, 'list', admin('adm-2'))), true, 'global SYSTEM_ADMIN');
  await rejects(w.guard.canActivate(ctx(UnannotatedController, 'list', admin('adm-acc'))), 'FORBIDDEN', 403);
});

// ───────────── Branch scope (d, e) ─────────────

/** Stand-in for the Express response (list routes set the X-Total-Count header). */
const noRes = { setHeader: () => undefined } as unknown as import('express').Response;

await check('d. BRANCH_MANAGER sees only its branch: bookings list/get and staff list (staff without a branch hidden)', async () => {
  const w = world();
  const bm = await enter(w, BookingsController, 'list', admin('adm-bm'));
  assert.deepEqual(branchScope(bm.access, 'bookings:read'), ['br-a']);
  assert.deepEqual(ids(await w.bookings.list(bm, {}, noRes)), ['bk-a']);
  assert.deepEqual(ids(await w.bookings.list(bm, { branchId: 'br-b' }, noRes)), [], 'asking for another branch returns nothing');
  assert.equal((await w.bookings.get(bm, 'bk-a')).id, 'bk-a');
  await rejects(w.bookings.get(bm, 'bk-b'), 'BRANCH_SCOPE_FORBIDDEN', 403);
  const root = await enter(w, BookingsController, 'list', admin('adm-root'));
  assert.deepEqual(ids(await w.bookings.list(root, {}, noRes)), ['bk-a', 'bk-b'], 'legacy admin: all branches');
  const cs = await enter(w, BookingsController, 'list', admin('adm-cs'));
  assert.deepEqual(ids(await w.bookings.list(cs, {}, noRes)), ['bk-a', 'bk-b'], 'role without a branch: all branches');
  const bmStaff = await enter(w, StaffController, 'list', admin('adm-bm'));
  assert.deepEqual(ids(await w.staffCtl.list(bmStaff, {})), ['st-a']);
  assert.deepEqual(ids(await w.staffCtl.list(root, {})), ['st-a', 'st-b', 'st-none']);
  assert.deepEqual(scopedBranchFilter(['br-a'], 'br-a'), 'br-a');
  assert.deepEqual(scopedBranchFilter('ALL', 'br-b'), 'br-b');
});

await check('e. BRANCH_MANAGER cannot change another branch\'s booking or staff (403); own branch works; cancelling needs bookings:cancel', async () => {
  const w = world();
  const bm = await enter(w, BookingsController, 'updateStatus', admin('adm-bm'));
  await rejects(w.bookings.updateStatus(bm, 'bk-b', { status: 'COMPLETED' } as never), 'BRANCH_SCOPE_FORBIDDEN', 403);
  assert.equal(w.db.tables.booking!.find((b) => b.id === 'bk-b')!.status, 'CONFIRMED', 'unchanged');
  assert.equal((await w.bookings.updateStatus(bm, 'bk-a', { status: 'COMPLETED' } as never)).status, 'COMPLETED');
  await rejects(w.bookings.updateStatus(bm, 'bk-a', { status: 'CANCELLED', reason: 'x' } as never), 'FORBIDDEN', 403);
  const staffU = await enter(w, StaffController, 'update', admin('adm-bm'));
  await rejects(w.staffCtl.update(staffU, 'st-b', { specialtyAr: 'x' } as never), 'BRANCH_SCOPE_FORBIDDEN', 403);
  await rejects(w.staffCtl.update(staffU, 'st-a', { branchId: 'br-b' } as never), 'BRANCH_SCOPE_FORBIDDEN', 403);
  await rejects(w.staffCtl.get(await enter(w, StaffController, 'get', admin('adm-bm')), 'st-b'), 'BRANCH_SCOPE_FORBIDDEN', 403);
  // deactivate needs staff:deactivate, which BRANCH_MANAGER lacks: the guard refuses before the controller runs.
  await rejects(enter(w, StaffController, 'deactivate', admin('adm-bm')), 'FORBIDDEN', 403);
  // MANAGEMENT limited to br-a cannot create staff in br-b.
  w.assign('adm-2', 'MANAGEMENT', 'br-a');
  const mg = await enter(w, StaffController, 'create', admin('adm-2'));
  await rejects(w.staffCtl.create(mg, { nameAr: 'جديدة', branchId: 'br-b', serviceIds: [] } as never), 'BRANCH_SCOPE_FORBIDDEN', 403);
});

// ───────────── Role assignments (g, h, k) ─────────────

await check('g. assigning a role audits ROLE_ASSIGNED; list shows it; rules: admin only, BRANCH_MANAGER needs a branch, SYSTEM_ADMIN none', async () => {
  const w = world();
  const root = admin('adm-root');
  const a = await w.roles.assign(root, 'adm-2', Object.assign(new AssignRoleDto(), { roleId: roleSeedId('SUPERVISOR'), branchId: 'br-b' }));
  assert.deepEqual([a.roleKey, a.roleNameAr, a.branchId, a.branchNameAr, a.assignedByUserId], ['SUPERVISOR', 'المشرف', 'br-b', 'فرع الجنوب', 'adm-root']);
  const audit = w.db.tables.auditLog!.filter((x) => x.action === 'ROLE_ASSIGNED');
  assert.deepEqual(audit.map((x) => [x.entityType, x.entityId, x.actorUserId, x.after]), [['ROLE_ASSIGNMENT', a.id, 'adm-root', { userId: 'adm-2', roleKey: 'SUPERVISOR', branchId: 'br-b' }]]);
  const listed = await w.roles.listUserRoles('adm-2');
  assert.deepEqual([listed.legacyFullAccess, listed.assignments.map((x) => x.id)], [false, [a.id]]);
  assert.equal((await w.roles.listUserRoles('adm-root')).legacyFullAccess, true);
  await rejects(w.roles.assign(root, 'usr-staff', { roleId: roleSeedId('SUPERVISOR') }), 'USER_NOT_ADMIN', 409);
  await rejects(w.roles.assign(root, 'nobody', { roleId: roleSeedId('SUPERVISOR') }), 'USER_NOT_FOUND', 404);
  await rejects(w.roles.assign(root, 'adm-2', { roleId: 'role_nope' }), 'ROLE_NOT_FOUND', 404);
  await rejects(w.roles.assign(root, 'adm-2', { roleId: roleSeedId('BRANCH_MANAGER') }), 'ROLE_BRANCH_REQUIRED', 400);
  await rejects(w.roles.assign(root, 'adm-2', { roleId: roleSeedId('SYSTEM_ADMIN'), branchId: 'br-a' }), 'ROLE_BRANCH_NOT_ALLOWED', 400);
  await rejects(w.roles.assign(root, 'adm-2', { roleId: roleSeedId('SUPERVISOR'), branchId: 'br-zz' }), 'BRANCH_NOT_FOUND', 400);
  await rejects(w.roles.assign(root, 'adm-2', { roleId: roleSeedId('SUPERVISOR'), branchId: 'br-b' }), 'ROLE_ALREADY_ASSIGNED', 409);
  const u = await w.roles.updateBranch(root, 'adm-2', a.id, { branchId: 'br-a' });
  assert.equal(u.branchId, 'br-a');
  assert.deepEqual(w.db.tables.auditLog!.filter((x) => x.action === 'ROLE_UPDATED').map((x) => [x.before, x.after]),
    [[{ branchId: 'br-b' }, { userId: 'adm-2', roleKey: 'SUPERVISOR', branchId: 'br-a' }]]);
  assert.equal(w.db.tables.user!.length, 8, 'no user created or changed');
});

await check('h. removing a role audits ROLE_REMOVED; the last assignment cannot be removed (it would grant full access)', async () => {
  const w = world();
  const root = admin('adm-root');
  const multi = await w.roles.listUserRoles('adm-multi');
  const cs = multi.assignments.find((x) => x.roleKey === 'CUSTOMER_SERVICE')!;
  const after = await w.roles.remove(root, 'adm-multi', cs.id);
  assert.deepEqual(after.assignments.map((x) => x.roleKey), ['ACCOUNTANT']);
  assert.deepEqual(w.db.tables.auditLog!.filter((x) => x.action === 'ROLE_REMOVED').map((x) => x.before), [{ userId: 'adm-multi', roleKey: 'CUSTOMER_SERVICE', branchId: null }]);
  await rejects(w.roles.remove(root, 'adm-multi', after.assignments[0]!.id), 'ROLE_LAST_ASSIGNMENT', 409);
  await rejects(w.roles.remove(root, 'adm-acc', cs.id), 'ROLE_ASSIGNMENT_NOT_FOUND', 404);
  // The removed role's permissions are gone on the next request (the guard reads assignments live).
  await rejects(enter(w, ReviewsController, 'moderate', admin('adm-multi')), 'FORBIDDEN', 403);
});

await check('lockout protection: the last active full administrator cannot be limited or lose SYSTEM_ADMIN', async () => {
  const w = world();
  const root = admin('adm-root');
  // adm-root and adm-2 are legacy full admins. Limiting adm-2 is fine (adm-root remains).
  await w.roles.assign(root, 'adm-2', { roleId: roleSeedId('ACCOUNTANT') });
  // Limiting adm-root now would leave no full administrator.
  await rejects(w.roles.assign(root, 'adm-root', { roleId: roleSeedId('ACCOUNTANT') }), 'ROLE_LAST_SYSTEM_ADMIN', 409);
  // Giving adm-root an explicit SYSTEM_ADMIN keeps full access.
  const sys = await w.roles.assign(root, 'adm-root', { roleId: roleSeedId('SYSTEM_ADMIN') });
  const acc = await w.roles.assign(root, 'adm-root', { roleId: roleSeedId('ACCOUNTANT') });
  await rejects(w.roles.remove(root, 'adm-root', sys.id), 'ROLE_LAST_SYSTEM_ADMIN', 409);
  assert.ok(acc.id);
  // Once another full administrator exists, the SYSTEM_ADMIN assignment can go.
  w.db.tables.user!.push({ id: 'adm-new', name: 'جديدة', role: 'ADMIN', active: true });
  await w.roles.remove(root, 'adm-root', sys.id);
  assert.deepEqual((await w.roles.listUserRoles('adm-root')).assignments.map((x) => x.roleKey), ['ACCOUNTANT']);
});

await check('k. two admins assign the same role at once: exactly one assignment, the other gets ROLE_ALREADY_ASSIGNED', async () => {
  const w = world();
  const dto = { roleId: roleSeedId('SUPERVISOR'), branchId: null };
  const both = await Promise.allSettled([w.roles.assign(admin('adm-root'), 'adm-2', dto), w.roles.assign(admin('adm-root'), 'adm-2', { ...dto })]);
  assert.equal(both.filter((s) => s.status === 'fulfilled').length, 1);
  const failed = both.find((s) => s.status === 'rejected') as PromiseRejectedResult;
  assert.equal((failed.reason as { getResponse: () => { error: { code: string } } }).getResponse().error.code, 'ROLE_ALREADY_ASSIGNED');
  assert.equal(w.db.tables.roleAssignment!.filter((r) => r.userId === 'adm-2').length, 1);
  assert.equal(w.db.tables.auditLog!.filter((x) => x.action === 'ROLE_ASSIGNED').length, 1);
});

await check('catalog endpoints: roles with permission keys (seed order), permissions grouped by resource', async () => {
  const w = world();
  const roles = await w.roles.listRoles();
  assert.deepEqual(roles.map((r) => r.key), ROLES.map((r) => r.key));
  assert.equal(roles[0]!.permissions.length, 64);
  assert.ok(roles.every((r) => r.system));
  const groups = await w.roles.listPermissions();
  assert.equal(groups.reduce((n, g) => n + g.permissions.length, 0), 64);
  assert.deepEqual(groups.find((g) => g.resource === 'payments')!.permissions.map((p) => p.key), ['payments:read', 'payments:confirm', 'payments:reject']);
  assert.equal(groups.find((g) => g.resource === 'bookings')!.permissions[0]!.descriptionAr, 'عرض الحجوزات');
});

await check('routes and validation: catalog needs roles:read, writes need roles:assign; body validated', async () => {
  const r = new Reflector();
  const meta = (cls: { prototype: object }, h: string, key: string) =>
    r.getAllAndOverride(key, [(cls.prototype as unknown as Record<string, () => void>)[h]!, cls as never]);
  for (const h of ['listRoles', 'listPermissions']) assert.deepEqual(meta(RbacCatalogController, h, PERMISSIONS_KEY), ['roles:read']);
  assert.deepEqual(meta(UserRolesController, 'list', PERMISSIONS_KEY), ['roles:read']);
  for (const h of ['assign', 'update', 'remove']) assert.deepEqual(meta(UserRolesController, h, PERMISSIONS_KEY), ['roles:assign']);
  for (const cls of [RbacCatalogController, UserRolesController]) assert.deepEqual(Reflect.getMetadata(ROLES_KEY, cls), ['ADMIN']);
  const run = (v: unknown) => Promise.resolve().then(() => appValidationPipe.transform(v, { type: 'body', metatype: AssignRoleDto as never }));
  for (const bad of [{}, { roleId: '' }, { roleId: 'r', branchId: 5 }, { roleId: 'r', userId: 'x' }]) await assert.rejects(run(bad), JSON.stringify(bad));
  await run({ roleId: 'r' });
  await run({ roleId: 'r', branchId: null });
});

// ───────────── Admin accounts and own permissions ─────────────

await check('a. GET /users?role=ADMIN: ADMIN accounts only, no secrets, sorted by name, paginated (default 50, max 200)', async () => {
  const w = world();
  w.db.tables.user!.find((u) => u.id === 'adm-root')!.passwordHash = 'argon2-hash';
  w.db.tables.user!.find((u) => u.id === 'adm-root')!.email = 'root@relax.test';
  const all = await w.roles.listAdmins({});
  assert.deepEqual(all.map((u) => u.id).sort(), ['adm-2', 'adm-acc', 'adm-bm', 'adm-cs', 'adm-multi', 'adm-root']);
  assert.ok(all.every((u) => u.role === 'ADMIN'));
  assert.deepEqual(Object.keys(all[0]!).sort(), ['active', 'createdAt', 'email', 'id', 'lastLoginAt', 'mustChangePassword', 'name', 'role']);
  assert.ok(!JSON.stringify(all).includes('argon2-hash') && !JSON.stringify(all).includes('tokenVersion'), 'no secrets');
  const names = all.map((u) => u.name);
  assert.deepEqual(names, [...names].sort(), 'sorted by name');
  const p1 = await w.roles.listAdmins({ limit: 4, page: 1 });
  const p2 = await w.roles.listAdmins({ limit: 4, page: 2 });
  assert.deepEqual([p1.length, p2.length], [4, 2]);
  assert.deepEqual([...p1, ...p2].map((u) => u.id), all.map((u) => u.id));
  const run = (v: unknown) => Promise.resolve().then(() => appValidationPipe.transform(v, { type: 'query', metatype: AdminUsersQueryDto as never }));
  for (const bad of [{ role: 'STAFF' }, { role: 'CLIENT' }, { limit: '201' }, { page: '0' }, { q: 'x'.repeat(101) }, { other: '1' }]) {
    await assert.rejects(run(bad), JSON.stringify(bad).slice(0, 40));
  }
  const ok = (await run({ role: 'ADMIN', limit: '200', page: '2', q: ' نورة ' })) as AdminUsersQueryDto;
  assert.deepEqual([ok.limit, ok.page, ok.q], [200, 2, 'نورة']);
});

await check('b. search by name or email (case-insensitive); customers never listed', async () => {
  const w = world();
  w.db.tables.user!.find((u) => u.id === 'adm-acc')!.email = 'Finance@Relax.test';
  assert.deepEqual((await w.roles.listAdmins({ q: 'محاسبة' })).map((u) => u.id), ['adm-acc']);
  assert.deepEqual((await w.roles.listAdmins({ q: 'finance@relax' })).map((u) => u.id), ['adm-acc']);
  assert.deepEqual((await w.roles.listAdmins({ q: 'مديرة' })).map((u) => u.id).sort(), ['adm-2', 'adm-bm', 'adm-root']);
  assert.deepEqual(await w.roles.listAdmins({ q: 'نورة' }), []);
});

await check('c/d. /users: STAFF and CLIENT refused by @Roles (403); ADMIN without roles:read refused by the PermissionGuard (403)', async () => {
  const w = world();
  for (const u of w.db.tables.user!) Object.assign(u, { mustChangePassword: false, tokenVersion: 0 });
  const jwt = new JwtService({ secret: 'x'.repeat(40) });
  const auth = new AuthGuard(jwt, new Reflector(), w.db as never);
  const call = async (sub: string, role: string) => {
    const token = await jwt.signAsync({ sub, role });
    const req = { headers: { authorization: 'Bearer ' + token } } as { headers: Record<string, string>; user?: AuthUser };
    const c = { getHandler: () => AdminUsersController.prototype.list, getClass: () => AdminUsersController, switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
    await auth.canActivate(c);
    await w.guard.canActivate(c);
    return req.user;
  };
  await rejects(call('usr-staff', 'STAFF'), 'FORBIDDEN', 403);
  await rejects(call('cust-1', 'CLIENT'), 'FORBIDDEN', 403);
  for (const id of ['adm-acc', 'adm-cs', 'adm-bm']) await rejects(call(id, 'ADMIN'), 'FORBIDDEN', 403);
  assert.equal((await call('adm-root', 'ADMIN'))?.id, 'adm-root', 'legacy admin');
  w.assign('adm-2', 'MANAGEMENT');
  assert.equal((await call('adm-2', 'ADMIN'))?.id, 'adm-2', 'MANAGEMENT has roles:read');
  assert.deepEqual(Reflect.getMetadata(PERMISSIONS_KEY, AdminUsersController.prototype.list), ['roles:read']);
});

await check('e. /me/permissions: ADMIN without assignment -> roles ["SYSTEM_ADMIN"], permissions ["*"]', async () => {
  const w = world();
  assert.deepEqual(await w.roles.myPermissions(admin('adm-root')), { userId: 'adm-root', role: 'ADMIN', roles: ['SYSTEM_ADMIN'], permissions: ['*'] });
});

await check('f/g. /me/permissions: ACCOUNTANT -> its 7 permissions; multi-role -> union; branch-limited role included', async () => {
  const w = world();
  const acc = await w.roles.myPermissions(admin('adm-acc'));
  assert.deepEqual([acc.roles, acc.permissions], [['ACCOUNTANT'], ['bookings:read', 'commissions:pay', 'commissions:read', 'payments:confirm', 'payments:read', 'payments:reject', 'reports:read']]);
  const multi = await w.roles.myPermissions(admin('adm-multi'));
  assert.deepEqual(multi.roles, ['ACCOUNTANT', 'CUSTOMER_SERVICE']);
  const union = [...new Set([...ROLES.find((r) => r.key === 'ACCOUNTANT')!.permissions, ...ROLES.find((r) => r.key === 'CUSTOMER_SERVICE')!.permissions])].sort();
  assert.deepEqual(multi.permissions, union);
  const bm = await w.roles.myPermissions(admin('adm-bm'));
  assert.deepEqual(bm.roles, ['BRANCH_MANAGER']);
  assert.ok(!bm.permissions.includes('*') && bm.permissions.includes('staff:update'));
});

await check('h/i. /me/permissions as STAFF or CLIENT: empty (no 403); the route needs no role and no roles:read', async () => {
  const w = world();
  w.db.queries = 0;
  assert.deepEqual(await w.roles.myPermissions({ id: 'usr-staff', role: 'STAFF' }), { userId: 'usr-staff', role: 'STAFF', roles: [], permissions: [] });
  assert.deepEqual(await w.roles.myPermissions({ id: 'cust-1', role: 'CLIENT' }), { userId: 'cust-1', role: 'CLIENT', roles: [], permissions: [] });
  assert.equal(w.db.queries, 0, 'no role lookup for non-admins');
  assert.equal(Reflect.getMetadata(ROLES_KEY, MyPermissionsController), undefined, 'any signed-in account');
  assert.equal(Reflect.getMetadata(PERMISSIONS_KEY, MyPermissionsController.prototype.get), undefined, 'no permission needed');
  for (const u of [{ id: 'usr-staff', role: 'STAFF' }, { id: 'cust-1', role: 'CLIENT' }, admin('adm-cs')] as AuthUser[]) {
    assert.equal(await w.guard.canActivate(ctx(MyPermissionsController, 'get', u)), true, u.id);
  }
});

await check('team members: create with one role and a temporary password; no self change; the last full administrator stays active', async () => {
  const w = world();
  const root = admin('adm-root');
  const created = await w.roles.createAdmin(root, {
    name: 'محاسبة جديدة', email: 'new.acc@relax.test', roleId: roleSeedId('ACCOUNTANT'), branchId: null, temporaryPassword: 'Temp-Pass-2026',
  });
  assert.equal(created.mustChangePassword, true);
  const row = w.db.tables.user!.find((u) => u.id === created.id)!;
  assert.equal(row.role, 'ADMIN');
  assert.ok(typeof row.passwordHash === 'string' && !String(row.passwordHash).includes('Temp-Pass-2026'), 'only a hash is stored');
  assert.equal((await w.roles.listUserRoles(created.id)).legacyFullAccess, false, 'a new member is never a full administrator by accident');
  assert.ok(w.db.tables.auditLog!.some((a) => a.action === 'ADMIN_ACCOUNT_CREATED' && a.entityId === created.id));
  await rejects(w.roles.createAdmin(root, { name: 'x y', email: 'new.acc@relax.test', roleId: roleSeedId('ACCOUNTANT'), branchId: null, temporaryPassword: 'Temp-Pass-2026' }), 'EMAIL_TAKEN', 409);
  await rejects(w.roles.createAdmin(root, { name: 'x y', email: 'bm@relax.test', roleId: roleSeedId('BRANCH_MANAGER'), branchId: null, temporaryPassword: 'Temp-Pass-2026' }), 'ROLE_BRANCH_REQUIRED', 400);

  await rejects(w.roles.setAdminActive(root, 'adm-root', false), 'ADMIN_SELF_CHANGE', 409);
  await rejects(w.roles.resetAdminPassword(root, 'adm-root', 'Temp-Pass-2026'), 'ADMIN_SELF_CHANGE', 409);
  await rejects(w.roles.setAdminActive(root, 'usr-staff', false), 'USER_NOT_ADMIN', 409);

  const tv = Number(w.db.tables.user!.find((u) => u.id === 'adm-2')!.tokenVersion ?? 0);
  assert.equal((await w.roles.setAdminActive(root, 'adm-2', false)).active, false);
  assert.equal(Number(w.db.tables.user!.find((u) => u.id === 'adm-2')!.tokenVersion), tv + 1, 'sessions revoked');
  // adm-root is now the only active full administrator: another admin cannot switch it off.
  await rejects(w.roles.setAdminActive(admin('adm-acc'), 'adm-root', false), 'ROLE_LAST_SYSTEM_ADMIN', 409);
  assert.equal((await w.roles.setAdminActive(root, 'adm-2', true)).active, true);

  const reset = await w.roles.resetAdminPassword(root, 'adm-acc', 'Other-Pass-2026');
  assert.equal(reset.mustChangePassword, true);
});

console.log(`\n${passed} checks passed`);

/**
 * W2 staff system checks without a database: route authorization metadata, the auth guard (live account check,
 * session version, forced password change), account lifecycle, self-service isolation, schedules, time off, holidays, notifications
 * and audit. Services run for real against an in-memory Prisma stand-in (scripts/support/fake-prisma.ts).
 *   npm run test:staff
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Controller, Get, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import argon2 from 'argon2';
import { AuditController } from '../src/audit/audit.controller.js';
import { AuditService } from '../src/audit/audit.service.js';
import { AuthController } from '../src/auth/auth.controller.js';
import {
  ALLOW_PENDING_PASSWORD_KEY,
  AllowPendingPasswordChange,
  IS_PUBLIC_KEY,
  Public,
  ROLES_KEY,
  Roles,
  type AuthUser,
} from '../src/auth/auth.decorators.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { AuthService } from '../src/auth/auth.service.js';
import { BranchesController } from '../src/branches/branches.controller.js';
import { CitiesController } from '../src/cities/cities.controller.js';
import { HolidaysController } from '../src/holidays/holidays.controller.js';
import { HolidaysService } from '../src/holidays/holidays.service.js';
import { NotificationsController } from '../src/notifications/notifications.controller.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';
import { PackagesController } from '../src/packages/packages.controller.js';
import { ServicesController } from '../src/services/services.controller.js';
import { MeStaffController } from '../src/staff/me-staff.controller.js';
import { StaffScheduleService } from '../src/staff/staff-schedule.service.js';
import { StaffController } from '../src/staff/staff.controller.js';
import { StaffService } from '../src/staff/staff.service.js';
import { FakePrisma } from './support/fake-prisma.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
/** Asserts an AppException with this code (and status). */
async function rejects(p: Promise<unknown>, code: string, status?: number) {
  await assert.rejects(p, (e: { getResponse?: () => { error?: { code?: string } }; getStatus?: () => number }) => {
    assert.equal(e.getResponse?.().error?.code, code);
    if (status !== undefined) assert.equal(e.getStatus?.(), status);
    return true;
  });
}

const reflector = new Reflector();
const handlersOf = (cls: any) =>
  Object.getOwnPropertyNames(cls.prototype).filter((n) => n !== 'constructor' && typeof cls.prototype[n] === 'function');
const meta = (key: string, cls: any, h: string) => reflector.getAllAndOverride(key, [cls.prototype[h], cls]);

// ───────────── Route authorization metadata ─────────────

await check('staff, holidays and audit routes are ADMIN-only; none is public (no public staff directory)', () => {
  for (const cls of [StaffController, HolidaysController, AuditController]) {
    for (const h of handlersOf(cls)) {
      assert.deepEqual(meta(ROLES_KEY, cls, h), ['ADMIN'], `${cls.name}.${h}`);
      assert.ok(!meta(IS_PUBLIC_KEY, cls, h), `${cls.name}.${h} must not be public`);
    }
  }
});
await check('self-service routes are STAFF-only, read-only (GET) for profile/schedule, never public', () => {
  // /me/notifications is also open to ADMIN (each user's own alerts, e.g. new bookings); never to CLIENT or anonymous.
  for (const [cls, roles] of [[MeStaffController, ['STAFF']], [NotificationsController, ['STAFF', 'ADMIN']]] as const) {
    for (const h of handlersOf(cls)) {
      assert.deepEqual(meta(ROLES_KEY, cls, h), roles, `${cls.name}.${h}`);
      assert.ok(!meta(IS_PUBLIC_KEY, cls, h));
    }
  }
  const methods = handlersOf(MeStaffController).map((h) => Reflect.getMetadata('method', (MeStaffController.prototype as any)[h]));
  assert.ok(methods.every((m) => m === 0), 'MeStaffController exposes GET routes only (RequestMethod.GET = 0)');
});
await check('only /auth/me and /auth/change-password are open while a temporary password is pending', () => {
  const allowed: string[] = [];
  for (const cls of [AuthController, StaffController, MeStaffController, NotificationsController, HolidaysController, AuditController,
    BranchesController, CitiesController, ServicesController, PackagesController]) {
    for (const h of handlersOf(cls)) if (meta(ALLOW_PENDING_PASSWORD_KEY, cls, h)) allowed.push(`${cls.name}.${h}`);
  }
  assert.deepEqual(allowed.sort(), ['AuthController.changePassword', 'AuthController.me']);
});

// ───────────── Guard ─────────────

@Controller('t')
class GuardProbe {
  @Roles('ADMIN') @Get('admin') admin() {}
  @Roles('STAFF') @Get('staff') staff() {}
  @AllowPendingPasswordChange() @Get('me') me() {}
  @Public() @Get('public') pub() {}
}

const jwt = new JwtService({ secret: 'x'.repeat(40) });
function makeGuard(db: FakePrisma) {
  let reads = 0;
  const counting = { user: { findUnique: (a: any) => (reads++, db.user.findUnique(a)) } };
  return { guard: new AuthGuard(jwt, reflector, counting as never), reads: () => reads };
}
async function run(guard: AuthGuard, handler: keyof GuardProbe, token?: string) {
  const req: any = { headers: token ? { authorization: `Bearer ${token}` } : {} };
  const ctx = {
    getHandler: () => GuardProbe.prototype[handler],
    getClass: () => GuardProbe,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  const ok = await guard.canActivate(ctx);
  return { ok, user: req.user as AuthUser | undefined };
}

await check('guard: no token -> 401; live active admin -> allowed', async () => {
  const db = new FakePrisma();
  db.tables.user!.push({ id: 'adm', role: 'ADMIN', active: true, mustChangePassword: false, tokenVersion: 0 });
  const { guard } = makeGuard(db);
  await rejects(run(guard, 'admin'), 'UNAUTHENTICATED', 401);
  const token = await jwt.signAsync({ sub: 'adm', role: 'ADMIN' });
  assert.deepEqual((await run(guard, 'admin', token)).user, { id: 'adm', role: 'ADMIN' });
});
await check('guard: deactivated, deleted or role-changed account loses access immediately (old token -> 401)', async () => {
  const db = new FakePrisma();
  db.tables.user!.push({ id: 'st1', role: 'STAFF', active: true, mustChangePassword: false, tokenVersion: 0 });
  const { guard } = makeGuard(db);
  const token = await jwt.signAsync({ sub: 'st1', role: 'STAFF' });
  assert.equal((await run(guard, 'staff', token)).ok, true);
  db.tables.user![0]!.active = false;
  await rejects(run(guard, 'staff', token), 'UNAUTHENTICATED', 401);
  db.tables.user![0]!.active = true;
  db.tables.user![0]!.role = 'CLIENT';
  await rejects(run(guard, 'me', token), 'UNAUTHENTICATED', 401);
  db.tables.user = [];
  await rejects(run(guard, 'me', token), 'UNAUTHENTICATED', 401);
});
await check('guard: role not allowed on the route -> 403 before any account read', async () => {
  const db = new FakePrisma();
  const { guard, reads } = makeGuard(db);
  const token = await jwt.signAsync({ sub: 'ghost', role: 'STAFF' });
  await rejects(run(guard, 'admin', token), 'FORBIDDEN', 403);
  assert.equal(reads(), 0);
});
await check('guard: temporary password -> 403 PASSWORD_CHANGE_REQUIRED except on allowed routes', async () => {
  const db = new FakePrisma();
  db.tables.user!.push({ id: 'st2', role: 'STAFF', active: true, mustChangePassword: true, tokenVersion: 0 });
  const { guard } = makeGuard(db);
  const token = await jwt.signAsync({ sub: 'st2', role: 'STAFF' });
  await rejects(run(guard, 'staff', token), 'PASSWORD_CHANGE_REQUIRED', 403);
  assert.equal((await run(guard, 'me', token)).ok, true);
});
await check('guard: public routes ignore tokens of disabled accounts (anonymous), enrich for live ones', async () => {
  const db = new FakePrisma();
  db.tables.user!.push({ id: 'adm', role: 'ADMIN', active: false, mustChangePassword: false, tokenVersion: 0 });
  const { guard } = makeGuard(db);
  const token = await jwt.signAsync({ sub: 'adm', role: 'ADMIN' });
  assert.equal((await run(guard, 'pub', token)).user, undefined);
  db.tables.user![0]!.active = true;
  assert.deepEqual((await run(guard, 'pub', token)).user, { id: 'adm', role: 'ADMIN' });
  assert.equal((await run(guard, 'pub', 'garbage')).user, undefined);
});

// ───────────── Services on the in-memory database ─────────────

function world() {
  const db = new FakePrisma();
  db.tables.branch!.push({ id: 'branch-riyadh', nameAr: 'الرياض', active: true }, { id: 'branch-jeddah', nameAr: 'جدة', active: true },
    { id: 'branch-closed', nameAr: 'مغلق', active: false });
  db.tables.service!.push({ id: 'srv-1', nameAr: 'خدمة 1', active: true }, { id: 'srv-2', nameAr: 'خدمة 2', active: true },
    { id: 'srv-3', nameAr: 'خدمة 3', active: true });
  db.tables.user!.push({ id: 'adm', name: 'Admin', email: 'admin@x', role: 'ADMIN', active: true, mustChangePassword: false, tokenVersion: 0 });
  const audit = new AuditService(db as never);
  const notifications = new NotificationsService(db as never);
  const staff = new StaffService(db as never, audit, notifications);
  const schedules = new StaffScheduleService(db as never, audit, notifications, staff);
  const holidays = new HolidaysService(db as never, audit, notifications);
  const auth = new AuthService(db as never, jwt, { get: () => '12h' } as never, audit);
  return { db, audit, notifications, staff, schedules, holidays, auth };
}
const admin: AuthUser = { id: 'adm', role: 'ADMIN' };
const TEMP = 'Temp-Pass-2026';
const noSecrets = (db: FakePrisma) => {
  const all = JSON.stringify([db.tables.auditLog, db.tables.notification]);
  assert.ok(!all.includes(TEMP) && !/argon2|passwordHash|temporaryPassword/.test(all), 'no passwords/hashes in audit or notifications');
};

await check('account: created with a hashed temporary password, mustChangePassword, linked; audited without secrets', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم', branchId: 'branch-riyadh', serviceIds: ['srv-1'] });
  assert.equal(s.commissionRate, 30, 'default commission 30');
  const out = await w.staff.createAccount(admin, s.id, { email: 'mariam@relax.sa', temporaryPassword: TEMP });
  const user = w.db.tables.user!.find((u) => u.id === out.account!.userId)!;
  assert.equal(user.role, 'STAFF');
  assert.equal(user.mustChangePassword, true);
  assert.notEqual(user.passwordHash, TEMP);
  assert.equal(await argon2.verify(user.passwordHash, TEMP), true);
  assert.ok(!JSON.stringify(out).includes('passwordHash'), 'API response has no hash');
  assert.ok(w.db.tables.auditLog!.some((a) => a.action === 'STAFF_ACCOUNT_CREATED'));
  assert.ok(w.db.tables.notification!.some((n) => n.userId === user.id && n.type === 'STAFF_ACCOUNT_CREATED'));
  noSecrets(w.db);
  await rejects(w.staff.createAccount(admin, s.id, { email: 'other@relax.sa', temporaryPassword: TEMP }), 'STAFF_ACCOUNT_ALREADY_LINKED', 409);
  const s2 = await w.staff.create(admin, { nameAr: 'سارة' });
  await rejects(w.staff.createAccount(admin, s2.id, { email: 'mariam@relax.sa', temporaryPassword: TEMP }), 'EMAIL_TAKEN', 409);
  assert.equal(w.db.tables.user!.filter((u) => u.email === 'mariam@relax.sa').length, 1, 'failed attempt rolled back');
});

await check('first login: password change required, verified, not reused; clears the flag; audited without secrets', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم' });
  const { account } = await w.staff.createAccount(admin, s.id, { email: 'm@relax.sa', temporaryPassword: TEMP });
  const uid = account!.userId;
  await rejects(w.auth.changePassword(uid, 'wrong-pass-1', 'New-Pass-2027'), 'AUTH_CURRENT_PASSWORD_INVALID', 400);
  await rejects(w.auth.changePassword(uid, TEMP, TEMP), 'AUTH_PASSWORD_REUSED', 400);
  await rejects(w.auth.changePassword(uid, TEMP, 'tooshort'), 'VALIDATION_FAILED', 400);
  const me = (await w.auth.changePassword(uid, TEMP, 'New-Pass-2027')).user;
  assert.equal(me.mustChangePassword, false);
  const user = w.db.tables.user!.find((u) => u.id === uid)!;
  assert.equal(await argon2.verify(user.passwordHash, 'New-Pass-2027'), true);
  assert.ok(w.db.tables.auditLog!.some((a) => a.action === 'AUTH_PASSWORD_CHANGED'));
  noSecrets(w.db);
  await w.staff.resetPassword(admin, s.id, { temporaryPassword: 'Reset-Pass-99' });
  assert.equal(user.mustChangePassword, true, 'admin reset requires a new change');
});

await check('deactivate disables the linked account; reactivate restores it; profile kept (no hard delete)', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم' });
  const { account } = await w.staff.createAccount(admin, s.id, { email: 'm@relax.sa', temporaryPassword: TEMP });
  const user = () => w.db.tables.user!.find((u) => u.id === account!.userId)!;
  const off = await w.staff.deactivate(admin, s.id);
  assert.equal(off.active, false);
  assert.ok(off.deactivatedAt);
  assert.equal(user().active, false, 'guard now rejects the old token (401)');
  assert.equal(w.db.tables.staff!.length, 1);
  const on = await w.staff.reactivate(admin, s.id);
  assert.equal(on.active, true);
  assert.equal(user().active, true);
  assert.deepEqual(w.db.tables.auditLog!.map((a) => a.action).slice(-2), ['STAFF_DEACTIVATED', 'STAFF_REACTIVATED']);
  await rejects(w.staff.createAccount(admin, (await w.staff.deactivate(admin, s.id)).id, { email: 'x@relax.sa', temporaryPassword: TEMP }), 'STAFF_INACTIVE', 409);
});

await check('unlink disables the account (kept, not deleted); link requires an unlinked STAFF account', async () => {
  const w = world();
  const a = await w.staff.create(admin, { nameAr: 'أ' });
  const b = await w.staff.create(admin, { nameAr: 'ب' });
  const { account } = await w.staff.createAccount(admin, a.id, { email: 'a@relax.sa', temporaryPassword: TEMP });
  const uid = account!.userId;
  await rejects(w.staff.linkAccount(admin, b.id, { userId: uid }), 'USER_ALREADY_LINKED', 409);
  const unlinked = await w.staff.unlinkAccount(admin, a.id);
  assert.equal(unlinked.account, null);
  assert.equal(w.db.tables.user!.find((u) => u.id === uid)!.active, false);
  await rejects(w.staff.unlinkAccount(admin, a.id), 'STAFF_ACCOUNT_NOT_LINKED', 409);
  const linked = await w.staff.linkAccount(admin, b.id, { userId: uid });
  assert.equal(linked.account!.userId, uid);
  assert.equal(w.db.tables.user!.find((u) => u.id === uid)!.active, true, 'follows the active profile');
  await rejects(w.staff.linkAccount(admin, a.id, { userId: 'adm' }), 'USER_NOT_STAFF_ROLE', 409);
  await rejects(w.staff.linkAccount(admin, a.id, { userId: 'nobody' }), 'USER_NOT_FOUND', 404);
});

await check('profile/branch/commission updates: validated, audited (changed fields only), staff notified', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم', branchId: 'branch-riyadh' });
  const { account } = await w.staff.createAccount(admin, s.id, { email: 'm@relax.sa', temporaryPassword: TEMP });
  await rejects(w.staff.update(admin, s.id, { branchId: 'branch-closed' }), 'BRANCH_INACTIVE', 400);
  await rejects(w.staff.update(admin, s.id, { branchId: 'nope' }), 'BRANCH_NOT_FOUND', 400);
  await rejects(w.staff.update(admin, s.id, { serviceIds: ['srv-1'] }), 'VALIDATION_FAILED', 400);
  const moved = await w.staff.update(admin, s.id, { branchId: 'branch-jeddah', commissionRate: 27.5 });
  assert.equal(moved.branchId, 'branch-jeddah');
  assert.equal(moved.commissionRate, 27.5);
  const entry = w.db.tables.auditLog!.find((x) => x.action === 'STAFF_UPDATED')!;
  assert.deepEqual(entry.before, { branchId: 'branch-riyadh', commissionRate: 30 });
  assert.deepEqual(entry.after, { branchId: 'branch-jeddah', commissionRate: 27.5 });
  const types = w.db.tables.notification!.filter((n) => n.userId === account!.userId).map((n) => n.type);
  assert.ok(types.includes('STAFF_BRANCH_CHANGED') && types.includes('STAFF_COMMISSION_CHANGED'));
  await w.staff.update(admin, s.id, { branchId: null });
  assert.equal(w.db.tables.staff![0]!.branchId, null, 'null unassigns the branch');
});

await check('services: full replacement keeps unchanged links, audits added/removed, unknown ids rejected', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم', serviceIds: ['srv-1', 'srv-2'] });
  const keptAt = w.db.tables.staffService!.find((x) => x.serviceId === 'srv-1')!.assignedAt;
  const out = await w.staff.setServices(admin, s.id, { serviceIds: ['srv-1', 'srv-3'] });
  assert.deepEqual(out.serviceIds.sort(), ['srv-1', 'srv-3']);
  assert.equal(w.db.tables.staffService!.find((x) => x.serviceId === 'srv-1')!.assignedAt, keptAt);
  assert.deepEqual(w.db.tables.auditLog!.at(-1)!.after, { serviceIds: ['srv-1', 'srv-3'], added: ['srv-3'], removed: ['srv-2'] });
  await rejects(w.staff.setServices(admin, s.id, { serviceIds: ['srv-404'] }), 'SERVICE_NOT_FOUND', 400);
  await rejects(w.staff.setServices(admin, 'ghost', { serviceIds: [] }), 'STAFF_NOT_FOUND', 404);
});

await check('self-service: only the caller’s own active profile; no account internals; commission read-only', async () => {
  const w = world();
  const a = await w.staff.create(admin, { nameAr: 'أ', phone: '+966500000001', commissionRate: 25 });
  const b = await w.staff.create(admin, { nameAr: 'ب', phone: '+966500000002' });
  const ua = (await w.staff.createAccount(admin, a.id, { email: 'a@relax.sa', temporaryPassword: TEMP })).account!.userId;
  await w.staff.createAccount(admin, b.id, { email: 'b@relax.sa', temporaryPassword: TEMP });
  const own = await w.staff.getOwn(ua);
  assert.equal(own.id, a.id);
  assert.equal(own.commissionRate, 25);
  assert.equal(own.phone, '+966500000001');
  assert.ok(!('account' in own) && !JSON.stringify(own).includes('+966500000002'), 'no other staff data, no account internals');
  await w.staff.deactivate(admin, a.id);
  await rejects(w.staff.getOwn(ua), 'STAFF_PROFILE_NOT_FOUND', 403);
  await rejects(w.staff.getOwn('adm'), 'STAFF_PROFILE_NOT_FOUND', 403);
});

await check('weekly schedule: several shifts per weekday, overlaps/invalid ranges rejected, replace + audit + notify', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم' });
  const uid = (await w.staff.createAccount(admin, s.id, { email: 'm@relax.sa', temporaryPassword: TEMP })).account!.userId;
  const shifts = [
    { weekday: 0, startTime: '10:00', endTime: '14:00' },
    { weekday: 0, startTime: '16:00', endTime: '22:00' },
    { weekday: 6, startTime: '12:00', endTime: '24:00' },
  ];
  const out = await w.schedules.setWeekly(admin, s.id, { shifts });
  assert.equal(out.length, 3);
  await rejects(w.schedules.setWeekly(admin, s.id, { shifts: [...shifts, { weekday: 0, startTime: '13:00', endTime: '15:00' }] }), 'SCHEDULE_SHIFT_OVERLAP', 400);
  await rejects(w.schedules.setWeekly(admin, s.id, { shifts: [{ weekday: 1, startTime: '18:00', endTime: '09:00' }] }), 'SCHEDULE_INVALID_TIME_RANGE', 400);
  assert.equal(w.db.tables.staffWeeklyShift!.length, 3, 'rejected updates change nothing');
  await w.schedules.setWeekly(admin, s.id, { shifts: [{ weekday: 2, startTime: '09:00', endTime: '17:00' }] });
  assert.equal(w.db.tables.staffWeeklyShift!.length, 1, 'replaced');
  assert.ok(w.db.tables.auditLog!.some((a) => a.action === 'STAFF_WEEKLY_SCHEDULE_SET'));
  assert.ok(w.db.tables.notification!.some((n) => n.userId === uid && n.type === 'STAFF_SCHEDULE_CHANGED'));
});

await check('date exceptions: one active per date; day off has no hours; cancel (not delete), then the date is free again', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم' });
  const e = await w.schedules.createException(admin, s.id, { date: '2026-12-05', dayOff: true });
  assert.equal(e.dayOff, true);
  await rejects(w.schedules.createException(admin, s.id, { date: '2026-12-05', dayOff: false, startTime: '10:00', endTime: '12:00' }), 'SCHEDULE_EXCEPTION_DATE_TAKEN', 409);
  await rejects(w.schedules.createException(admin, s.id, { date: '2026-12-06', dayOff: true, startTime: '10:00', endTime: '12:00' }), 'SCHEDULE_INVALID_TIME_RANGE', 400);
  await rejects(w.schedules.createException(admin, s.id, { date: '2026-12-06', dayOff: false }), 'SCHEDULE_INVALID_TIME_RANGE', 400);
  await rejects(w.schedules.createException(admin, s.id, { date: '2026-02-30', dayOff: true }), 'INVALID_DATE_RANGE', 400);
  const cancelled = await w.schedules.cancelException(admin, s.id, e.id);
  assert.equal(cancelled.cancelled, true);
  await rejects(w.schedules.cancelException(admin, s.id, e.id), 'ALREADY_CANCELLED', 409);
  assert.equal(w.db.tables.staffScheduleException!.length, 1, 'kept');
  await w.schedules.createException(admin, s.id, { date: '2026-12-05', dayOff: false, startTime: '12:00', endTime: '16:00' });
});

await check('leave / blocked time: validated, overlapping active records rejected, touching ok, cancel frees the range', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم' });
  const leave = await w.schedules.createTimeOff(admin, s.id, { kind: 'LEAVE', startDate: '2026-12-10', endDate: '2026-12-12' });
  await rejects(w.schedules.createTimeOff(admin, s.id, { kind: 'LEAVE', startDate: '2026-12-01', endDate: '2026-12-01', startTime: '10:00', endTime: '12:00' }), 'SCHEDULE_INVALID_TIME_RANGE', 400);
  await rejects(w.schedules.createTimeOff(admin, s.id, { kind: 'BLOCKED', startDate: '2026-12-12', endDate: '2026-12-12', startTime: '10:00', endTime: '11:00' }), 'TIME_OFF_OVERLAP', 409);
  await rejects(w.schedules.createTimeOff(admin, s.id, { kind: 'LEAVE', startDate: '2026-12-09', endDate: '2026-12-08' }), 'INVALID_DATE_RANGE', 400);
  await w.schedules.createTimeOff(admin, s.id, { kind: 'BLOCKED', startDate: '2026-12-13', endDate: '2026-12-13', startTime: '09:00', endTime: '12:00' });
  await w.schedules.createTimeOff(admin, s.id, { kind: 'BLOCKED', startDate: '2026-12-13', endDate: '2026-12-13', startTime: '12:00', endTime: '14:00' });
  await rejects(w.schedules.createTimeOff(admin, s.id, { kind: 'BLOCKED', startDate: '2026-12-13', endDate: '2026-12-13', startTime: '11:00', endTime: '13:00' }), 'TIME_OFF_OVERLAP');
  await w.schedules.cancelTimeOff(admin, s.id, leave.id);
  await rejects(w.schedules.cancelTimeOff(admin, s.id, leave.id), 'ALREADY_CANCELLED', 409);
  await w.schedules.createTimeOff(admin, s.id, { kind: 'BLOCKED', startDate: '2026-12-11', endDate: '2026-12-11' });
  const other = await w.staff.create(admin, { nameAr: 'ب' });
  await w.schedules.createTimeOff(admin, other.id, { kind: 'LEAVE', startDate: '2026-12-10', endDate: '2026-12-12' });
  await rejects(w.schedules.cancelTimeOff(admin, other.id, leave.id), 'TIME_OFF_NOT_FOUND', 404);
});

await check('own schedule: own shifts, upcoming exceptions/time off, and only global + own-branch active holidays', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم', branchId: 'branch-riyadh' });
  const uid = (await w.staff.createAccount(admin, s.id, { email: 'm@relax.sa', temporaryPassword: TEMP })).account!.userId;
  await w.schedules.setWeekly(admin, s.id, { shifts: [{ weekday: 1, startTime: '10:00', endTime: '18:00' }] });
  await w.schedules.createTimeOff(admin, s.id, { kind: 'LEAVE', startDate: '2026-11-01', endDate: '2026-11-02' }); // past
  await w.schedules.createTimeOff(admin, s.id, { kind: 'LEAVE', startDate: '2026-12-20', endDate: '2026-12-21' });
  await w.holidays.create(admin, { nameAr: 'عام', startDate: '2026-12-02', endDate: '2026-12-03' });
  await w.holidays.create(admin, { nameAr: 'الرياض', startDate: '2026-12-05', endDate: '2026-12-05', branchId: 'branch-riyadh' });
  await w.holidays.create(admin, { nameAr: 'جدة', startDate: '2026-12-05', endDate: '2026-12-05', branchId: 'branch-jeddah' });
  const sched = await w.schedules.getOwnSchedule(uid, '2026-11-25');
  assert.equal(sched.timezone, 'Asia/Riyadh');
  assert.equal(sched.weeklyShifts.length, 1);
  assert.deepEqual(sched.timeOff.map((t) => t.startDate), ['2026-12-20']);
  assert.deepEqual(sched.holidays.map((h) => h.nameAr).sort(), ['الرياض', 'عام']);
  await rejects(w.schedules.getOwnSchedule('adm'), 'STAFF_PROFILE_NOT_FOUND', 403);
});

await check('holidays: one-off full closures; overlaps in the same scope rejected; deactivate (no delete); affected staff notified', async () => {
  const w = world();
  const r = await w.staff.create(admin, { nameAr: 'رياض', branchId: 'branch-riyadh' });
  const j = await w.staff.create(admin, { nameAr: 'جدة', branchId: 'branch-jeddah' });
  const ur = (await w.staff.createAccount(admin, r.id, { email: 'r@relax.sa', temporaryPassword: TEMP })).account!.userId;
  const uj = (await w.staff.createAccount(admin, j.id, { email: 'j@relax.sa', temporaryPassword: TEMP })).account!.userId;
  const h = await w.holidays.create(admin, { nameAr: 'إغلاق الرياض', startDate: '2026-12-01', endDate: '2026-12-03', branchId: 'branch-riyadh' });
  const notified = (uid: string) => w.db.tables.notification!.some((n) => n.userId === uid && n.type === 'HOLIDAY_ADDED');
  assert.equal(notified(ur), true);
  assert.equal(notified(uj), false, 'other branch not notified');
  await rejects(w.holidays.create(admin, { nameAr: 'تداخل', startDate: '2026-12-03', endDate: '2026-12-04', branchId: 'branch-riyadh' }), 'HOLIDAY_OVERLAP', 409);
  await w.holidays.create(admin, { nameAr: 'جدة', startDate: '2026-12-03', endDate: '2026-12-04', branchId: 'branch-jeddah' });
  await w.holidays.create(admin, { nameAr: 'عام', startDate: '2026-12-03', endDate: '2026-12-03' });
  await rejects(w.holidays.create(admin, { nameAr: 'مقلوب', startDate: '2026-12-09', endDate: '2026-12-08' }), 'INVALID_DATE_RANGE', 400);
  const off = await w.holidays.update(admin, h.id, { active: false });
  assert.equal(off.active, false);
  assert.ok(w.db.tables.notification!.some((n) => n.userId === ur && n.type === 'HOLIDAY_CANCELLED'));
  await w.holidays.create(admin, { nameAr: 'بعد الإلغاء', startDate: '2026-12-02', endDate: '2026-12-02', branchId: 'branch-riyadh' });
  assert.equal(w.db.tables.holiday!.length, 4, 'nothing deleted');
  assert.ok(w.db.tables.auditLog!.filter((a) => a.entityType === 'HOLIDAY').length >= 4);
});

// ───────────── Session version (tokenVersion) ─────────────

/** Guard against the world's database: resolves for a live session, rejects with the guard's error otherwise. */
const guardOf = (w: ReturnType<typeof world>) => makeGuard(w.db).guard;
const tvOf = async (token: string) => (await jwt.verifyAsync<{ tv?: number }>(token)).tv;

await check('token version: login issues a token carrying the current version, and the guard accepts it', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم' });
  const uid = (await w.staff.createAccount(admin, s.id, { email: 'm@relax.sa', temporaryPassword: TEMP })).account!.userId;
  w.db.tables.user!.find((u) => u.id === uid)!.tokenVersion = 4;
  const session = await w.auth.login('m@relax.sa', TEMP);
  assert.equal(await tvOf(session.accessToken), 4);
  assert.equal((await run(guardOf(w), 'me', session.accessToken)).ok, true);
});

await check('token version: a token from before the user’s own password change is rejected (401); the returned one works', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم' });
  const uid = (await w.staff.createAccount(admin, s.id, { email: 'm@relax.sa', temporaryPassword: TEMP })).account!.userId;
  const before = (await w.auth.login('m@relax.sa', TEMP)).accessToken;
  const changed = await w.auth.changePassword(uid, TEMP, 'New-Pass-2027');
  assert.equal(w.db.tables.user!.find((u) => u.id === uid)!.tokenVersion, 1, 'incremented in the same update');
  await rejects(run(guardOf(w), 'me', before), 'UNAUTHENTICATED', 401);
  assert.equal(await tvOf(changed.accessToken), 1);
  assert.equal(changed.user.mustChangePassword, false);
  assert.equal((await run(guardOf(w), 'staff', changed.accessToken)).ok, true, 'fresh token, temporary password cleared');
  const audit = w.db.tables.auditLog!.find((a) => a.action === 'AUTH_PASSWORD_CHANGED')!;
  assert.deepEqual(audit.after, { mustChangePassword: false }, 'mustChangePassword stays visible in the audit log');
});

await check('token version: a token from before an admin password reset is rejected (401)', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم' });
  const uid = (await w.staff.createAccount(admin, s.id, { email: 'm@relax.sa', temporaryPassword: TEMP })).account!.userId;
  const old = (await w.auth.changePassword(uid, TEMP, 'New-Pass-2027')).accessToken;
  assert.equal((await run(guardOf(w), 'staff', old)).ok, true);
  await w.staff.resetPassword(admin, s.id, { temporaryPassword: 'Reset-Pass-99' });
  await rejects(run(guardOf(w), 'me', old), 'UNAUTHENTICATED', 401);
  const fresh = (await w.auth.login('m@relax.sa', 'Reset-Pass-99')).accessToken;
  assert.equal((await run(guardOf(w), 'me', fresh)).ok, true);
  await rejects(run(guardOf(w), 'staff', fresh), 'PASSWORD_CHANGE_REQUIRED', 403);
  const audit = w.db.tables.auditLog!.find((a) => a.action === 'STAFF_PASSWORD_RESET')!;
  assert.equal((audit.after as { mustChangePassword?: boolean }).mustChangePassword, true, 'mustChangePassword kept in audit');
  noSecrets(w.db);
});

await check('token version: a legacy token without the claim works at version 0 and is rejected after any increment', async () => {
  const w = world();
  const legacy = await jwt.signAsync({ sub: 'adm', role: 'ADMIN' });
  assert.equal(await tvOf(legacy), undefined);
  assert.equal((await run(guardOf(w), 'admin', legacy)).ok, true);
  assert.deepEqual((await run(guardOf(w), 'pub', legacy)).user, { id: 'adm', role: 'ADMIN' });
  w.db.tables.user!.find((u) => u.id === 'adm')!.tokenVersion = 1;
  await rejects(run(guardOf(w), 'admin', legacy), 'UNAUTHENTICATED', 401);
  assert.equal((await run(guardOf(w), 'pub', legacy)).user, undefined, 'stale token is anonymous on public routes');
  const forged = await jwt.signAsync({ sub: 'adm', role: 'ADMIN', tv: 0 });
  await rejects(run(guardOf(w), 'admin', forged), 'UNAUTHENTICATED', 401);
});

await check('token version: deactivate -> reactivate does not revive a token issued before the deactivation', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم' });
  const uid = (await w.staff.createAccount(admin, s.id, { email: 'm@relax.sa', temporaryPassword: TEMP })).account!.userId;
  const token = (await w.auth.changePassword(uid, TEMP, 'New-Pass-2027')).accessToken;
  assert.equal((await run(guardOf(w), 'staff', token)).ok, true);
  await w.staff.deactivate(admin, s.id);
  await rejects(run(guardOf(w), 'staff', token), 'UNAUTHENTICATED', 401);
  await w.staff.reactivate(admin, s.id);
  assert.equal(w.db.tables.user!.find((u) => u.id === uid)!.active, true);
  await rejects(run(guardOf(w), 'staff', token), 'UNAUTHENTICATED', 401);
  const fresh = (await w.auth.login('m@relax.sa', 'New-Pass-2027')).accessToken;
  assert.equal((await run(guardOf(w), 'staff', fresh)).ok, true, 'a new login works');
});

await check('token version: unlink -> relink (to the same or another profile) does not revive an old token', async () => {
  const w = world();
  const a = await w.staff.create(admin, { nameAr: 'أ' });
  const b = await w.staff.create(admin, { nameAr: 'ب' });
  const uid = (await w.staff.createAccount(admin, a.id, { email: 'a@relax.sa', temporaryPassword: TEMP })).account!.userId;
  const token = (await w.auth.changePassword(uid, TEMP, 'New-Pass-2027')).accessToken;
  await w.staff.unlinkAccount(admin, a.id);
  await rejects(run(guardOf(w), 'staff', token), 'UNAUTHENTICATED', 401);
  await w.staff.linkAccount(admin, a.id, { userId: uid });
  await rejects(run(guardOf(w), 'staff', token), 'UNAUTHENTICATED', 401);
  const afterRelink = (await w.auth.login('a@relax.sa', 'New-Pass-2027')).accessToken;
  await w.staff.unlinkAccount(admin, a.id);
  await w.staff.linkAccount(admin, b.id, { userId: uid });
  await rejects(run(guardOf(w), 'staff', afterRelink), 'UNAUTHENTICATED', 401);
  const audit = w.db.tables.auditLog!.filter((x) => x.action === 'STAFF_ACCOUNT_LINKED').at(-1)!;
  assert.equal((audit.after as { accountActive?: boolean }).accountActive, true, 'accountActive kept in audit');
});

await check('notifications: own list, unread count, mark one (own only) and all read; history kept', async () => {
  const w = world();
  const a = await w.staff.create(admin, { nameAr: 'أ' });
  const b = await w.staff.create(admin, { nameAr: 'ب' });
  const ua = (await w.staff.createAccount(admin, a.id, { email: 'a@relax.sa', temporaryPassword: TEMP })).account!.userId;
  const ub = (await w.staff.createAccount(admin, b.id, { email: 'b@relax.sa', temporaryPassword: TEMP })).account!.userId;
  await w.staff.setServices(admin, a.id, { serviceIds: ['srv-1'] });
  assert.equal((await w.notifications.unreadCount(ua)).unread, 2);
  const list = await w.notifications.list(ua, {});
  assert.ok(list.every((n) => !JSON.stringify(n).includes(ub)));
  const bNote = (await w.notifications.list(ub, {}))[0]!;
  await rejects(w.notifications.markRead(ua, bNote.id), 'NOTIFICATION_NOT_FOUND', 404);
  assert.equal((await w.notifications.markRead(ua, list[0]!.id)).read, true);
  assert.equal((await w.notifications.unreadCount(ua)).unread, 1);
  assert.equal((await w.notifications.markAllRead(ua)).updated, 1);
  assert.equal((await w.notifications.unreadCount(ua)).unread, 0);
  assert.equal((await w.notifications.unreadCount(ub)).unread, 1, 'other user untouched');
  assert.equal((await w.notifications.list(ua, {})).length, 2, 'history kept');
});

await check('audit log: admin-only route; entries carry actor + before/after; listed newest first', async () => {
  const w = world();
  const s = await w.staff.create(admin, { nameAr: 'مريم' });
  await w.staff.update(admin, s.id, { nameAr: 'مريم صالح' });
  const list = await w.audit.list({ entityType: 'STAFF', entityId: s.id });
  assert.deepEqual(list.map((a) => a.action), ['STAFF_UPDATED', 'STAFF_CREATED']);
  assert.equal(list[0]!.actorUserId, 'adm');
  assert.deepEqual(list[0]!.before, { nameAr: 'مريم' });
});

await check('request validation (app ValidationPipe): bad weekday/time/date, weak password, bad email/commission, unknown fields', async () => {
  const { appValidationPipe } = await import('../src/common/validation.js');
  const dto = await import('../src/staff/dto/staff.dto.js');
  const { ChangePasswordDto } = await import('../src/auth/dto/change-password.dto.js');
  const { CreateHolidayDto } = await import('../src/holidays/dto/holiday.dto.js');
  const body = (metatype: unknown) => ({ type: 'body' as const, metatype: metatype as never });
  const bad = async (value: unknown, metatype: unknown) =>
    assert.rejects(Promise.resolve().then(() => appValidationPipe.transform(value, body(metatype))));
  const good = async (value: unknown, metatype: unknown) => appValidationPipe.transform(value, body(metatype));
  await bad({ shifts: [{ weekday: 7, startTime: '10:00', endTime: '12:00' }] }, dto.SetWeeklyScheduleDto);
  await bad({ shifts: [{ weekday: 1, startTime: '9:00', endTime: '12:00' }] }, dto.SetWeeklyScheduleDto);
  await good({ shifts: [{ weekday: 1, startTime: '09:00', endTime: '24:00' }] }, dto.SetWeeklyScheduleDto);
  await bad({ kind: 'HOLIDAY', startDate: '2026-12-01', endDate: '2026-12-01' }, dto.CreateTimeOffDto);
  await bad({ kind: 'LEAVE', startDate: '01-12-2026', endDate: '2026-12-01' }, dto.CreateTimeOffDto);
  await bad({ email: 'not-an-email', temporaryPassword: 'Temp-Pass-2026' }, dto.CreateStaffAccountDto);
  await bad({ email: 'a@relax.sa', temporaryPassword: 'weakpassword' }, dto.CreateStaffAccountDto);
  await good({ email: ' A@Relax.SA ', temporaryPassword: 'Temp-Pass-2026' }, dto.CreateStaffAccountDto);
  await bad({ nameAr: 'م', commissionRate: 101 }, dto.CreateStaffDto);
  await bad({ nameAr: 'م', commissionRate: 12.345 }, dto.CreateStaffDto);
  await bad({ nameAr: '   ' }, dto.CreateStaffDto);
  await bad({ nameAr: 'م', role: 'ADMIN' }, dto.CreateStaffDto);
  await bad({ currentPassword: 'x', newPassword: 'abc12' }, ChangePasswordDto); // under 6 (customers may use 6+; staff rule is checked in the service)
  await bad({ nameAr: 'عيد', startDate: '2026-12-01', endDate: '2026-12-01', recurringYearly: true }, CreateHolidayDto);
  await good({ nameAr: 'عيد', startDate: '2026-12-01', endDate: '2026-12-02', branchId: null }, CreateHolidayDto);
});

console.log(`\n${passed} checks passed`);

/**
 * F4: admin automatic discounts (GET / POST / PATCH /automatic-discounts). ADMIN-only, no DELETE, validation of
 * name / kind / value / dates / amounts, PATCH merge (null clears), row lock on update, audit on every write.
 * No database: an in-memory stub records the Prisma calls.   npm run test:automatic-discounts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { RequestMethod } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuditService } from '../src/audit/audit.service.js';
import { IS_PUBLIC_KEY, ROLES_KEY, type AuthUser } from '../src/auth/auth.decorators.js';
import { AutomaticDiscountsController } from '../src/automatic-discounts/automatic-discounts.controller.js';
import { AutomaticDiscountsService } from '../src/automatic-discounts/automatic-discounts.service.js';
import {
  AutomaticDiscountListQueryDto,
  CreateAutomaticDiscountDto,
  UpdateAutomaticDiscountDto,
} from '../src/automatic-discounts/dto/automatic-discount.dto.js';
import { OffersController } from '../src/automatic-discounts/offers.controller.js';
import { offerMatchesVisit } from '../src/bookings/booking-coupons.js';
import { appValidationPipe } from '../src/common/validation.js';
import { Prisma } from '../src/generated/prisma/client.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

const admin: AuthUser = { id: 'usr-admin', role: 'ADMIN' };

function world() {
  const rows: Record<string, any>[] = [];
  const audit: Record<string, any>[] = [];
  const locks: unknown[] = [];
  let lastFindMany: any;
  let seq = 0;
  const automaticDiscount = {
    findUnique: async (a: any) => rows.find((r) => r.id === a.where.id) ?? null,
    findMany: async (a: any) => { lastFindMany = a; return rows; },
    create: async (a: any) => {
      const row = { id: `auto-${++seq}`, createdAt: new Date('2026-11-24T08:00:00Z'), updatedAt: new Date('2026-11-24T08:00:00Z'), ...a.data };
      rows.push(row);
      return row;
    },
    update: async (a: any) => Object.assign(rows.find((r) => r.id === a.where.id)!, a.data, { updatedAt: new Date('2026-11-24T09:00:00Z') }),
  };
  const tx = {
    automaticDiscount,
    auditLog: { create: async (a: any) => { audit.push(a.data); } },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      assert.match(strings.join('?'), /SELECT id FROM automatic_discounts WHERE id = \? FOR UPDATE/);
      locks.push(values[0]);
      return [];
    },
  };
  const prisma = {
    ...tx,
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
      const snapshot = rows.map((r) => ({ ...r }));
      try { return await fn(tx); } catch (e) { rows.splice(0, rows.length, ...snapshot); throw e; }
    },
  };
  return { service: new AutomaticDiscountsService(prisma as never, new AuditService(prisma as never)), rows, audit, locks, findManyArgs: () => lastFindMany };
}

const body = <T>(metatype: new () => T, v: Record<string, unknown>) => appValidationPipe.transform(v, { type: 'body', metatype }) as Promise<T>;
const create = (v: Record<string, unknown>) => body(CreateAutomaticDiscountDto, v);
const update = (v: Record<string, unknown>) => body(UpdateAutomaticDiscountDto, v);
async function rejects(p: Promise<unknown>, code: string, status: number, field?: string) {
  try { await p; } catch (e) {
    const err = e as { getStatus(): number; getResponse(): { error: { code: string; details?: { fields?: { field: string }[] } } } };
    assert.equal(err.getResponse().error.code, code);
    assert.equal(err.getStatus(), status);
    if (field) assert.ok(err.getResponse().error.details?.fields?.some((f) => f.field === field), `field ${field}`);
    return;
  }
  assert.fail(`expected ${code}`);
}

await check('routes: GET/POST/PATCH /automatic-discounts, ADMIN-only, not public, no DELETE', () => {
  const r = new Reflector();
  assert.equal(Reflect.getMetadata('path', AutomaticDiscountsController), 'automatic-discounts');
  const handlers = Object.getOwnPropertyNames(AutomaticDiscountsController.prototype).filter((n) => n !== 'constructor');
  assert.deepEqual(handlers.sort(), ['create', 'list', 'update']);
  const methods = handlers.map((h) => Reflect.getMetadata('method', (AutomaticDiscountsController.prototype as any)[h]));
  assert.deepEqual(methods.sort(), [RequestMethod.GET, RequestMethod.POST, RequestMethod.PATCH].sort());
  for (const h of handlers) {
    const fn = (AutomaticDiscountsController.prototype as any)[h];
    assert.deepEqual(r.getAllAndOverride(ROLES_KEY, [fn, AutomaticDiscountsController]), ['ADMIN'], h);
    assert.ok(!r.getAllAndOverride(IS_PUBLIC_KEY, [fn, AutomaticDiscountsController]), h);
  }
});

await check('DTO: name trimmed (1-100), kind, value (2 decimals), dates, minimum, maximum validated; unknown fields refused', async () => {
  const ok = await create({ nameAr: '  عرض الشتاء ', kind: 'FIXED', value: 25.5, startDate: '2026-12-01', endDate: '2026-12-31', minEligibleAmount: 0, maxDiscountAmount: 100 });
  assert.equal(ok.nameAr, 'عرض الشتاء');
  const base = { nameAr: 'عرض', kind: 'PERCENTAGE', value: 10 };
  for (const bad of [
    { ...base, nameAr: '   ' }, { ...base, nameAr: 'x'.repeat(101) }, { ...base, kind: 'BOGO' }, { ...base, value: 0 }, { ...base, value: 1.234 },
    { ...base, value: 100001 }, { ...base, startDate: '2026-1-1' }, { ...base, minEligibleAmount: -1 }, { ...base, maxDiscountAmount: 0 },
    { ...base, code: 'X' }, { ...base, totalUsageLimit: 5 }, { kind: 'FIXED', value: 5 },
  ]) {
    await assert.rejects(create(bad), JSON.stringify(bad));
  }
  const q = (await appValidationPipe.transform({ active: 'true' }, { type: 'query', metatype: AutomaticDiscountListQueryDto })) as AutomaticDiscountListQueryDto;
  assert.equal(q.active, true);
});

await check('create: Decimal money, DATE days, active by default; percent <= 100 and end >= start; audited', async () => {
  const w = world();
  const out = await w.service.create(admin, await create({ nameAr: 'اليوم الوطني', kind: 'PERCENTAGE', value: 15, endDate: '2026-09-24', maxDiscountAmount: 75.5 }));
  assert.deepEqual(out, {
    id: 'auto-1', nameAr: 'اليوم الوطني', nameEn: null, kind: 'PERCENTAGE', value: 15, active: true, startDate: null, endDate: '2026-09-24',
    minEligibleAmount: null, maxDiscountAmount: 75.5, serviceIds: [], weekdays: [], fromTime: null, toTime: null, createdAt: '2026-11-24T08:00:00.000Z', updatedAt: '2026-11-24T08:00:00.000Z',
  });
  assert.ok(w.rows[0]!.value instanceof Prisma.Decimal && w.rows[0]!.maxDiscountAmount instanceof Prisma.Decimal);
  assert.equal(w.rows[0]!.endDate.toISOString(), '2026-09-24T00:00:00.000Z');
  await rejects(w.service.create(admin, await create({ nameAr: 'كبير', kind: 'PERCENTAGE', value: 150 })), 'VALIDATION_FAILED', 400, 'value');
  await rejects(w.service.create(admin, await create({ nameAr: 'تواريخ', kind: 'FIXED', value: 5, startDate: '2026-12-10', endDate: '2026-12-01' })), 'INVALID_DATE_RANGE', 400);
  assert.equal(w.rows.length, 1);
  assert.deepEqual(w.audit.map((a) => [a.action, a.entityType, a.entityId]), [['AUTOMATIC_DISCOUNT_CREATED', 'AUTOMATIC_DISCOUNT', 'auto-1']]);
});

await check('update: lock, merge (null clears), deactivate / reactivate, merged result validated, 404, audited before/after', async () => {
  const w = world();
  const d = await w.service.create(admin, await create({ nameAr: 'عرض', kind: 'FIXED', value: 150, minEligibleAmount: 300 }));
  const changed = await w.service.update(admin, d.id, await update({ nameAr: 'عرض معدّل', minEligibleAmount: null, endDate: '2027-01-31' }));
  assert.deepEqual(w.locks, [d.id]);
  assert.deepEqual([changed.nameAr, changed.minEligibleAmount, changed.endDate, changed.value], ['عرض معدّل', null, '2027-01-31', 150]);
  assert.equal((await w.service.update(admin, d.id, await update({ active: false }))).active, false);
  assert.equal((await w.service.update(admin, d.id, await update({ active: true }))).active, true);
  await rejects(w.service.update(admin, d.id, await update({ kind: 'PERCENTAGE' })), 'VALIDATION_FAILED', 400, 'value');
  await rejects(w.service.update(admin, d.id, await update({ startDate: '2027-02-01' })), 'INVALID_DATE_RANGE', 400);
  await rejects(w.service.update(admin, d.id, await update({ nameAr: null })), 'VALIDATION_FAILED', 400, 'nameAr');
  await rejects(w.service.update(admin, 'missing', await update({ active: false })), 'AUTOMATIC_DISCOUNT_NOT_FOUND', 404);
  assert.equal(w.rows[0]!.kind, 'FIXED', 'unchanged after failures');
  const last = w.audit.at(-1)!;
  assert.deepEqual([last.action, last.before.active, last.after.active], ['AUTOMATIC_DISCOUNT_UPDATED', false, true]);
  assert.equal(w.audit.length, 4);
});

await check('list: newest first, at most 200, optional active filter', async () => {
  const w = world();
  await w.service.list({});
  assert.deepEqual(w.findManyArgs(), { where: {}, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 200 });
  await w.service.list({ active: false });
  assert.deepEqual(w.findManyArgs().where, { active: false });
});

await check('public GET /offers: @Public, no roles, read-only; separate from the ADMIN routes', () => {
  const r = new Reflector();
  assert.equal(Reflect.getMetadata('path', OffersController), 'offers');
  const handlers = Object.getOwnPropertyNames(OffersController.prototype).filter((n) => n !== 'constructor');
  assert.deepEqual(handlers, ['list']);
  const fn = OffersController.prototype.list;
  assert.equal(Reflect.getMetadata('method', fn), RequestMethod.GET);
  assert.equal(r.getAllAndOverride(IS_PUBLIC_KEY, [fn, OffersController]), true);
  assert.equal(r.getAllAndOverride(ROLES_KEY, [fn, OffersController]), undefined);
  assert.equal(r.getAllAndOverride(IS_PUBLIC_KEY, [AutomaticDiscountsController.prototype.list, AutomaticDiscountsController]), undefined, 'admin list stays private');
});

await check('public offers: active and valid today in Riyadh only, oldest first, at most 20, display fields only', async () => {
  const w = world();
  await w.service.create(admin, await create({ nameAr: 'عرض الشتاء', kind: 'PERCENTAGE', value: 10, endDate: '2026-12-31', minEligibleAmount: 200, maxDiscountAmount: 50 }));
  const offers = await w.service.listCurrent(new Date('2026-11-24T22:30:00Z')); // 01:30 on 25 Nov in Riyadh
  const args = w.findManyArgs();
  const today = new Date('2026-11-25T00:00:00Z');
  assert.deepEqual(args.where, {
    active: true,
    AND: [{ OR: [{ startDate: null }, { startDate: { lte: today } }] }, { OR: [{ endDate: null }, { endDate: { gte: today } }] }],
  });
  assert.deepEqual(args.orderBy, [{ createdAt: 'asc' }, { id: 'asc' }]);
  assert.equal(args.take, 20);
  assert.deepEqual(offers, [{ nameAr: 'عرض الشتاء', nameEn: null, kind: 'PERCENTAGE', value: 10, minEligibleAmount: 200, maxDiscountAmount: 50, endDate: '2026-12-31', serviceIds: [], weekdays: [], fromTime: null, toTime: null }]);
  for (const hidden of ['id', 'active', 'startDate', 'createdAt', 'updatedAt']) assert.ok(!(hidden in offers[0]!), hidden);
});

await check('period offer: services (any in the order), weekday (Riyadh date) and start-time window; empty = no limit', () => {
  const visit = { serviceIds: ['srv-a', 'srv-b'], date: '2026-12-20', startTime: '11:00' }; // 2026-12-20 is a Sunday (0)
  assert.equal(offerMatchesVisit({ serviceIds: [], weekdays: [], fromTime: null, toTime: null }, visit), true);
  assert.equal(offerMatchesVisit({ serviceIds: ['srv-b'] }, visit), true);
  assert.equal(offerMatchesVisit({ serviceIds: ['srv-x'] }, visit), false);
  assert.equal(offerMatchesVisit({ weekdays: [0, 1] }, visit), true);
  assert.equal(offerMatchesVisit({ weekdays: [5] }, visit), false);
  assert.equal(offerMatchesVisit({ fromTime: '10:00', toTime: '14:00' }, visit), true);
  assert.equal(offerMatchesVisit({ fromTime: '11:00', toTime: '14:00' }, visit), true, 'start inclusive');
  assert.equal(offerMatchesVisit({ fromTime: '08:00', toTime: '11:00' }, visit), false, 'end exclusive');
});

console.log(`\n${passed} checks passed`);

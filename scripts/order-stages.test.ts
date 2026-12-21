/**
 * Dashboard order stages on the in-memory FakePrisma: create (start stage is unique), new bookings start in the start
 * stage, moving a booking records a history row and never changes its status, reorder needs every stage, and deleting
 * a stage leaves its bookings with no stage.
 *   npx tsx scripts/order-stages.test.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import type { AuthUser } from '../src/auth/auth.decorators.js';
import { AuditService } from '../src/audit/audit.service.js';
import { OrderStagesService } from '../src/order-stages/order-stages.service.js';
import { FakePrisma } from './support/fake-prisma.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
const code = (e: unknown) => (e as { getResponse?: () => { error?: { code?: string } } }).getResponse?.().error?.code;
const admin: AuthUser = { id: 'adm', role: 'ADMIN' };

function world() {
  const db = new FakePrisma();
  db.tables.booking!.push(
    { id: 'b1', branchId: 'br', status: 'CONFIRMED', stageId: null },
    { id: 'b2', branchId: 'br-2', status: 'PENDING', stageId: null },
  );
  return { db, stages: new OrderStagesService(db as never, new AuditService(db as never)) };
}

await check('create: in order; only one start stage', async () => {
  const { stages } = world();
  const a = await stages.create(admin, { nameAr: 'تحت التنفيذ', isStart: true });
  const b = await stages.create(admin, { nameAr: 'بالطريق', color: 'blue', isStart: true });
  const list = await stages.list();
  assert.deepEqual(list.map((s) => [s.nameAr, s.sortOrder, s.isStart]), [['تحت التنفيذ', 0, false], ['بالطريق', 1, true]]);
  assert.equal(a.color, 'gray');
  assert.equal(b.color, 'blue');
});

await check('moving a booking: stage set, history row, status untouched; same stage is a no-op', async () => {
  const { db, stages } = world();
  const s = await stages.create(admin, { nameAr: 'بالطريق' });
  await stages.setBookingStage(admin, 'b1', s.id);
  await stages.setBookingStage(admin, 'b1', s.id);
  const row = db.tables.booking!.find((b) => b.id === 'b1')!;
  assert.equal(row.stageId, s.id);
  assert.equal(row.status, 'CONFIRMED');
  const h = await stages.history('b1');
  assert.equal(h.length, 1);
  assert.equal(h[0]!.toNameAr, 'بالطريق');
  assert.equal(h[0]!.fromNameAr, null);
  assert.equal((await stages.list())[0]!.bookingsCount, 1);
  await stages.setBookingStage(admin, 'b1', null);
  assert.equal(row.stageId, null);
  assert.equal((await stages.history('b1')).length, 2);
});

await check('errors: unknown stage or booking; a branch outside the scope', async () => {
  const { stages } = world();
  const s = await stages.create(admin, { nameAr: 'بالطريق' });
  await assert.rejects(stages.setBookingStage(admin, 'b1', 'nope'), (e) => code(e) === 'ORDER_STAGE_NOT_FOUND');
  await assert.rejects(stages.setBookingStage(admin, 'nope', s.id), (e) => code(e) === 'BOOKING_NOT_FOUND');
  await assert.rejects(stages.setBookingStage(admin, 'b2', s.id, ['br']), (e) => code(e) === 'BRANCH_SCOPE_FORBIDDEN');
});

await check('reorder needs every stage once; delete leaves bookings with no stage', async () => {
  const { db, stages } = world();
  const a = await stages.create(admin, { nameAr: 'أولى' });
  const b = await stages.create(admin, { nameAr: 'ثانية' });
  await assert.rejects(stages.reorder(admin, [b.id]), (e) => code(e) === 'VALIDATION_FAILED');
  const list = await stages.reorder(admin, [b.id, a.id]);
  assert.deepEqual(list.map((s) => s.nameAr), ['ثانية', 'أولى']);
  await stages.setBookingStage(admin, 'b1', a.id);
  await stages.remove(admin, a.id);
  assert.equal(db.tables.booking!.find((x) => x.id === 'b1')!.stageId, null);
  assert.equal((await stages.list()).length, 1);
});

console.log(`${passed} checks passed`);

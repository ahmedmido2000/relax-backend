/** Stage 8: pure order rules (payment split oldest-first, order total). The full flow is checked live against the API. */
import assert from 'node:assert/strict';
import { Prisma } from '../src/generated/prisma/client.js';
import { cleanFileName, decodeUploadName, sniffDocument } from '../src/orders/order-log.service.js';
import { AppException } from '../src/common/app.exception.js';
import { allocateOldestFirst, assertAnyVisitInScope, orderStatusOf, orderTotal, splitPoints, spreadDiscount, visitsInScope } from '../src/orders/orders.service.js';

const D = (v: number | string) => new Prisma.Decimal(v);
const plain = (r: { id: string; amount: Prisma.Decimal }[]) => r.map((x) => [x.id, x.amount.toFixed(2)]);
let passed = 0;
const check = (name: string, fn: () => void) => { fn(); passed++; console.log(`  ok  ${name}`); };

check('branch scope: only visits of the caller\'s branches; an order with none of them is refused', () => {
  const visits = [{ id: 'a', branchId: 'jed' }, { id: 'b', branchId: 'ruh' }];
  assert.deepEqual(visitsInScope(visits, ['jed']).map((v) => v.id), ['a']);
  assert.equal(visitsInScope(visits, 'ALL').length, 2);
  assert.equal(visitsInScope(visits, undefined).length, 2);
  assert.doesNotThrow(() => assertAnyVisitInScope(visits, ['jed']));
  assert.throws(() => assertAnyVisitInScope(visits, ['dmm']), (e) => e instanceof AppException);
  assert.throws(() => assertAnyVisitInScope([], ['jed']), (e) => e instanceof AppException);
});
check('fills the oldest visit first, then the next', () => {
  assert.deepEqual(plain(allocateOldestFirst([{ id: 'a', open: D(100) }, { id: 'b', open: D(250) }], D(180))), [['a', '100.00'], ['b', '80.00']]);
});
check('exact total pays everything, nothing more', () => {
  assert.deepEqual(plain(allocateOldestFirst([{ id: 'a', open: D('99.50') }, { id: 'b', open: D('0.50') }], D(100))), [['a', '99.50'], ['b', '0.50']]);
});
check('a small amount stays on the first visit', () => {
  assert.deepEqual(plain(allocateOldestFirst([{ id: 'a', open: D(100) }, { id: 'b', open: D(100) }], D('0.01'))), [['a', '0.01']]);
});
check('settled visits are skipped', () => {
  assert.deepEqual(plain(allocateOldestFirst([{ id: 'a', open: D(0) }, { id: 'b', open: D(40) }], D(40))), [['b', '40.00']]);
});
check('shares never exceed the amount', () => {
  const r = allocateOldestFirst([{ id: 'a', open: D(30) }, { id: 'b', open: D(30) }, { id: 'c', open: D(30) }], D(70));
  assert.equal(r.reduce((s, x) => s.add(x.amount), D(0)).toFixed(2), '70.00');
});
check('order total leaves out cancelled and no-show visits', () => {
  assert.equal(orderTotal([
    { status: 'CONFIRMED', totalPayable: D(200) }, { status: 'CANCELLED', totalPayable: D(300) },
    { status: 'NO_SHOW', totalPayable: D(50) }, { status: 'COMPLETED', totalPayable: D('99.99') },
  ]).toFixed(2), '299.99');
});
check('discount: proportional to what each visit owes, rest to the last, sums exactly', () => {
  assert.deepEqual(plain(spreadDiscount([{ id: 'a', open: D(249) }, { id: 'b', open: D(249) }, { id: 'c', open: D(249) }], D(100))), [['a', '33.33'], ['b', '33.33'], ['c', '33.34']]);
  assert.deepEqual(plain(spreadDiscount([{ id: 'a', open: D(10) }, { id: 'b', open: D(90) }], D(100))), [['a', '10.00'], ['b', '90.00']]);
});
check('points: whole points oldest visit first, each up to its room', () => {
  assert.deepEqual(splitPoints([{ id: 'a', points: 300 }, { id: 'b', points: 500 }], 600), [{ id: 'a', points: 300 }, { id: 'b', points: 300 }]);
  assert.deepEqual(splitPoints([{ id: 'a', points: 100 }], 250), [{ id: 'a', points: 100 }]);
});
check('documents: type by content, display name cleaned', () => {
  assert.equal(sniffDocument(Buffer.from('%PDF-1.7 x'))?.contentType, 'application/pdf');
  assert.equal(sniffDocument(Buffer.from('<html>')), null);
  assert.equal(cleanFileName('../../etc/إيصال "تحويل".pdf', 'pdf'), 'إيصال تحويل.pdf');
  assert.equal(cleanFileName(undefined, 'png'), 'document.png');
  assert.equal(decodeUploadName(Buffer.from('إيصال.pdf', 'utf8').toString('latin1')), 'إيصال.pdf');
  assert.equal(decodeUploadName('receipt.pdf'), 'receipt.pdf');
});
check('order status from its visits', () => {
  const v = (status: string, total: number, paid: number) => ({ status, totalPayable: D(total), paidAmount: D(paid) });
  assert.equal(orderStatusOf([v('PENDING', 100, 0)]).status, 'UNPAID');
  assert.equal(orderStatusOf([v('PENDING', 0, 0)]).status, 'PAID'); // fully discounted
  assert.equal(orderStatusOf([v('CANCELLED', 0, 0)]).status, 'CANCELLED');
  assert.equal(orderStatusOf([]).status, 'UNPAID');
  assert.equal(orderStatusOf([v('PENDING', 100, 40)]).status, 'PARTIALLY_PAID');
  assert.equal(orderStatusOf([v('CONFIRMED', 100, 100), v('CANCELLED', 50, 0)]).status, 'PAID');
  assert.equal(orderStatusOf([v('CANCELLED', 100, 0), v('NO_SHOW', 50, 0)]).status, 'CANCELLED');
});
console.log(`orders: ${passed} checks passed`);

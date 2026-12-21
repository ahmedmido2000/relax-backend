import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expirablePoints, expiryCutoff } from '../src/loyalty/loyalty.service.js';

type Row = { customerId: string; type: 'EARNED' | 'REDEEMED' | 'EXPIRED'; points: number; createdAt: Date };
function fakeDb(rows: Row[]) {
  return {
    loyaltyTransaction: {
      aggregate: async ({ where }: { where: { customerId: string; type?: string | { in: string[] }; createdAt?: { lt: Date } } }) => {
        const pts = rows.filter((r) => r.customerId === where.customerId
          && (where.type === undefined || (typeof where.type === 'string' ? r.type === where.type : where.type.in.includes(r.type)))
          && (!where.createdAt || r.createdAt < where.createdAt.lt)).reduce((n, r) => n + r.points, 0);
        return { _sum: { points: pts } };
      },
    },
  } as never;
}
const d = (s: string) => new Date(`${s}T12:00:00Z`);

test('expiry takes unused old points only, oldest first', async () => {
  const now = d('2026-12-21');
  const cutoff = expiryCutoff(now, 12);
  assert.equal(cutoff.toISOString().slice(0, 10), '2025-12-21');
  const rows: Row[] = [
    { customerId: 'c', type: 'EARNED', points: 100, createdAt: d('2025-03-01') },
    { customerId: 'c', type: 'EARNED', points: 50, createdAt: d('2026-06-01') },
    { customerId: 'c', type: 'REDEEMED', points: -70, createdAt: d('2026-07-01') },
  ];
  // 100 old points, 70 already spent (from the oldest) -> 30 expire; the 50 recent stay.
  assert.equal(await expirablePoints(fakeDb(rows), 'c', cutoff), 30);
  rows.push({ customerId: 'c', type: 'EXPIRED', points: -30, createdAt: now });
  assert.equal(await expirablePoints(fakeDb(rows), 'c', cutoff), 0, 'second run expires nothing');
  // Spending more than the old points never expires the recent ones.
  const spent: Row[] = [
    { customerId: 'x', type: 'EARNED', points: 40, createdAt: d('2025-01-01') },
    { customerId: 'x', type: 'EARNED', points: 60, createdAt: d('2026-10-01') },
    { customerId: 'x', type: 'REDEEMED', points: -80, createdAt: d('2026-11-01') },
  ];
  assert.equal(await expirablePoints(fakeDb(spent), 'x', cutoff), 0);
});

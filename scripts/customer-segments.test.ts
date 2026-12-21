/**
 * Customer segment rules (pure): order NEVER -> LOST -> AT_RISK -> VIP -> NEW -> ACTIVE, and the VIP threshold.
 *   npx tsx scripts/customer-segments.test.ts
 */
import assert from 'node:assert/strict';
import { DEFAULT_SEGMENT_SETTINGS as S, segmentOf, vipThreshold } from '../src/customers/customer-segments.js';

const NOW = new Date('2037-06-01T00:00:00Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const stats = (visits: number, first: number | null, last: number | null, spent: number) => ({
  completedVisits: visits, firstVisitAt: first === null ? null : daysAgo(first), lastVisitAt: last === null ? null : daysAgo(last), spent,
});
let passed = 0;
const check = (name: string, fn: () => void) => { fn(); passed++; console.log(`  ok  ${name}`); };

check('VIP threshold: top 10% of paying customers, at least one; nobody paid = Infinity', () => {
  assert.equal(vipThreshold([100, 0, 50, 900, 300], 10), 900);
  assert.equal(vipThreshold(Array.from({ length: 20 }, (_, i) => (i + 1) * 10), 10), 190);
  assert.equal(vipThreshold([0, 0], 10), Infinity);
});

check('segments in order', () => {
  const vip = 500;
  assert.equal(segmentOf(stats(0, null, null, 0), S, vip, NOW), 'NEVER');
  assert.equal(segmentOf(stats(0, null, null, 300), S, vip, NOW), 'NEVER', 'paid but never completed a visit');
  assert.equal(segmentOf(stats(3, 400, 200, 900), S, vip, NOW), 'LOST', 'a lost VIP is lost');
  assert.equal(segmentOf(stats(3, 400, 120, 900), S, vip, NOW), 'AT_RISK');
  assert.equal(segmentOf(stats(3, 400, 10, 900), S, vip, NOW), 'VIP');
  assert.equal(segmentOf(stats(1, 10, 10, 200), S, vip, NOW), 'NEW');
  assert.equal(segmentOf(stats(4, 300, 20, 200), S, vip, NOW), 'ACTIVE');
  assert.equal(segmentOf(stats(1, 90, 90, 200), S, vip, NOW), 'ACTIVE', 'exactly 90 days is not yet at risk');
});

console.log(`${passed} checks passed`);

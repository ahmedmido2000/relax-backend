import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanRing, pointInRing } from '../src/delivery-zones/zone-geometry.js';

test('point in polygon and ring cleaning', () => {
  const sq = cleanRing([[46.6, 24.6], [46.8, 24.6], [46.8, 24.8], [46.6, 24.8], [46.6, 24.6]])!;
  assert.equal(sq.length, 4, 'closing point dropped');
  assert.equal(pointInRing(46.7, 24.7, sq), true);
  assert.equal(pointInRing(46.9, 24.7, sq), false);
  assert.equal(cleanRing([[1, 2], [3, 4]]), null, 'too few points');
  assert.equal(cleanRing([[1, 2], [3, 'x'], [5, 6]]), null, 'bad number');
  assert.equal(cleanRing([[200, 2], [3, 4], [5, 6]]), null, 'out of range');
});

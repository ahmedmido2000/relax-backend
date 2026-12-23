import assert from 'node:assert/strict';
import { checkStaffTransition } from '../src/bookings/booking-rules.js';

const start = new Date('2026-12-19T13:30:00Z');
const before = new Date('2026-12-19T13:00:00Z');
const after = new Date('2026-12-19T14:00:00Z');

assert.equal(checkStaffTransition('CONFIRMED', 'COMPLETED', start, before), 'NOT_STARTED_YET');
assert.equal(checkStaffTransition('CONFIRMED', 'NO_SHOW', start, before), 'NOT_STARTED_YET');
assert.equal(checkStaffTransition('CONFIRMED', 'IN_PROGRESS', start, before), null);
assert.equal(checkStaffTransition('IN_PROGRESS', 'COMPLETED', start, before), null, 'a started session can be finished early');
assert.equal(checkStaffTransition('IN_PROGRESS', 'COMPLETED', start, after), null);
assert.equal(checkStaffTransition('IN_PROGRESS', 'NO_SHOW', start, after), 'INVALID_TRANSITION');
assert.equal(checkStaffTransition('COMPLETED', 'IN_PROGRESS', start, after), 'INVALID_TRANSITION');
const minutesBefore = (m: number) => new Date(start.getTime() - m * 60_000);
assert.equal(checkStaffTransition('CONFIRMED', 'ON_THE_WAY', start, minutesBefore(180)), null);
assert.equal(checkStaffTransition('CONFIRMED', 'ON_THE_WAY', start, minutesBefore(181)), 'NOT_STARTED_YET');
assert.equal(checkStaffTransition('CONFIRMED', 'IN_PROGRESS', start, minutesBefore(60)), null);
assert.equal(checkStaffTransition('CONFIRMED', 'IN_PROGRESS', start, minutesBefore(61)), 'NOT_STARTED_YET');
assert.equal(checkStaffTransition('ON_THE_WAY', 'IN_PROGRESS', start, minutesBefore(61)), 'NOT_STARTED_YET');
console.log('staff transitions: 12 checks passed');
import { checkAdminTransition } from '../src/bookings/booking-rules.js';
assert.equal(checkAdminTransition('PENDING', 'CONFIRMED', start, after), 'TIME_PASSED');
assert.equal(checkAdminTransition('PENDING', 'CONFIRMED', start, before), null);
assert.equal(checkAdminTransition('PENDING', 'CANCELLED', start, after), null);
console.log('admin confirm after start: 3 checks passed');

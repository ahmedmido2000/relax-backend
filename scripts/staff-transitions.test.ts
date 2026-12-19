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
console.log('staff transitions: 7 checks passed');

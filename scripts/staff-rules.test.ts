/**
 * Unit checks for the W2 pure staff/schedule rules and audit redaction (no database, no server).
 *   npm run test:staff-rules
 */
import assert from 'node:assert/strict';
import { redactSecrets } from '../src/audit/audit.service.js';
import { isAcceptablePassword } from '../src/auth/password-policy.js';
import {
  checkRange,
  findShiftOverlap,
  fromDbDate,
  isLocalDate,
  isValidCommissionRate,
  isValidShift,
  rangesOverlap,
  riyadhToday,
  toDbDate,
  toMinutes,
  weekdayOf,
} from '../src/staff/staff-rules.js';

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  ok  ${name}`);
}

check('times: HH:mm to minutes; 24:00 only as an end time', () => {
  assert.equal(toMinutes('09:30'), 570);
  assert.equal(isValidShift({ weekday: 0, startTime: '18:00', endTime: '24:00' }), true);
  assert.equal(isValidShift({ weekday: 0, startTime: '24:00', endTime: '24:00' }), false);
  assert.equal(isValidShift({ weekday: 0, startTime: '9:00', endTime: '10:00' }), false, 'two-digit hours');
  assert.equal(isValidShift({ weekday: 0, startTime: '10:00', endTime: '10:00' }), false, 'empty range');
  assert.equal(isValidShift({ weekday: 0, startTime: '22:00', endTime: '02:00' }), true, 'ends after midnight');
  assert.equal(isValidShift({ weekday: 0, startTime: '18:00', endTime: '10:00' }), false, 'swapped times are not a night shift');
  assert.equal(isValidShift({ weekday: 7, startTime: '10:00', endTime: '11:00' }), false, 'weekday 0..6');
  assert.equal(isValidShift({ weekday: -1, startTime: '10:00', endTime: '11:00' }), false);
});

check('weekly shifts: several per weekday allowed; overlaps on the same weekday rejected; touching allowed', () => {
  const ok = [
    { weekday: 1, startTime: '10:00', endTime: '14:00' },
    { weekday: 1, startTime: '14:00', endTime: '18:00' }, // touching
    { weekday: 2, startTime: '10:00', endTime: '18:00' },
    { weekday: 1, startTime: '19:00', endTime: '22:00' },
  ];
  assert.equal(findShiftOverlap(ok), null);
  const bad = [...ok, { weekday: 1, startTime: '13:00', endTime: '15:00' }];
  assert.deepEqual(findShiftOverlap(bad)?.sort(), [0, 4]);
  assert.equal(findShiftOverlap([{ weekday: 3, startTime: '10:00', endTime: '12:00' }, { weekday: 3, startTime: '10:00', endTime: '12:00' }]) !== null, true, 'duplicate');
});

check('dates: real calendar dates only; DB DATE round trip; weekday 0 = Sunday', () => {
  assert.equal(isLocalDate('2026-02-28'), true);
  assert.equal(isLocalDate('2026-02-30'), false);
  assert.equal(isLocalDate('2026-2-3'), false);
  assert.equal(fromDbDate(toDbDate('2026-12-31')), '2026-12-31');
  assert.equal(weekdayOf('2026-01-04'), 0, 'Sunday');
  assert.equal(weekdayOf('2026-01-10'), 6, 'Saturday');
});

check('Asia/Riyadh "today" (UTC+3): late UTC evening is already the next local day', () => {
  assert.equal(riyadhToday(new Date('2026-11-21T20:59:00Z')), '2026-11-21');
  assert.equal(riyadhToday(new Date('2026-11-21T21:00:00Z')), '2026-11-22');
});

check('ranges: end >= start; times only together, on a single day, start < end; whole-day records have no times', () => {
  assert.equal(checkRange({ startDate: '2026-12-01', endDate: '2026-12-03' }, false), null);
  assert.equal(checkRange({ startDate: '2026-12-03', endDate: '2026-12-01' }, false), 'INVALID_DATE_RANGE');
  assert.equal(checkRange({ startDate: '2026-12-01', endDate: '2026-12-01', startTime: '10:00', endTime: '12:00' }, true), null);
  assert.equal(checkRange({ startDate: '2026-12-01', endDate: '2026-12-01', startTime: '10:00', endTime: '12:00' }, false), 'SCHEDULE_INVALID_TIME_RANGE', 'leave has no times');
  assert.equal(checkRange({ startDate: '2026-12-01', endDate: '2026-12-02', startTime: '10:00', endTime: '12:00' }, true), 'SCHEDULE_INVALID_TIME_RANGE', 'single day only');
  assert.equal(checkRange({ startDate: '2026-12-01', endDate: '2026-12-01', startTime: '10:00' }, true), 'SCHEDULE_INVALID_TIME_RANGE', 'both times');
  assert.equal(checkRange({ startDate: '2026-12-01', endDate: '2026-12-01', startTime: '12:00', endTime: '10:00' }, true), 'SCHEDULE_INVALID_TIME_RANGE');
  assert.equal(checkRange({ startDate: '2026-13-01', endDate: '2026-13-02' }, false), 'INVALID_DATE_RANGE');
});

check('overlap: whole days, partial days, touching ranges do not overlap', () => {
  const leave = { startDate: '2026-12-01', endDate: '2026-12-03' };
  assert.equal(rangesOverlap(leave, { startDate: '2026-12-03', endDate: '2026-12-05' }), true);
  assert.equal(rangesOverlap(leave, { startDate: '2026-12-04', endDate: '2026-12-05' }), false, 'next day');
  const morning = { startDate: '2026-12-10', endDate: '2026-12-10', startTime: '09:00', endTime: '12:00' };
  assert.equal(rangesOverlap(morning, { startDate: '2026-12-10', endDate: '2026-12-10', startTime: '12:00', endTime: '14:00' }), false, 'touching');
  assert.equal(rangesOverlap(morning, { startDate: '2026-12-10', endDate: '2026-12-10', startTime: '11:00', endTime: '14:00' }), true);
  assert.equal(rangesOverlap(morning, { startDate: '2026-12-09', endDate: '2026-12-10' }), true, 'whole day contains it');
});

check('commission: 0..100 with at most 2 decimals', () => {
  for (const ok of [0, 30, 27.5, 12.25, 100]) assert.equal(isValidCommissionRate(ok), true, String(ok));
  for (const bad of [-1, 100.01, 12.345, NaN, '30']) assert.equal(isValidCommissionRate(bad), false, String(bad));
});

check('password policy: 10–128 chars with a letter and a digit', () => {
  assert.equal(isAcceptablePassword('Temp-Pass-2026'), true);
  assert.equal(isAcceptablePassword('short1A'), false);
  assert.equal(isAcceptablePassword('onlyletterslong'), false);
  assert.equal(isAcceptablePassword('1234567890123'), false);
});

check('audit redaction removes password/hash/token/secret fields at any depth', () => {
  const out = redactSecrets({ email: 'a@b.c', passwordHash: 'x', nested: { temporaryPassword: 'y', ok: 1, token: 't' }, list: [{ secret: 1, keep: 2 }] });
  assert.deepEqual(out, { email: 'a@b.c', nested: { ok: 1 }, list: [{ keep: 2 }] });
});

check('audit redaction matches exact secret keys case-insensitively (root, nested, arrays, snake/kebab case)', () => {
  const out = redactSecrets({
    password: 'p',
    PASSWORD: 'p',
    password_hash: 'h',
    hash: 'h',
    currentPassword: 'c',
    new_password: 'n',
    'Old-Password': 'o',
    accessToken: 'a',
    refresh_token: 'r',
    Secret: 's',
    clientSecret: 'cs',
    keep: 1,
    nested: { deeper: { temporaryPassword: 't', NewPassword: 'n', idToken: 'i', keep: 2 } },
    list: [{ token: 't', keep: 3 }, [{ passwordHash: 'h', keep: 4 }]],
  });
  assert.deepEqual(out, { keep: 1, nested: { deeper: { keep: 2 } }, list: [{ keep: 3 }, [{ keep: 4 }]] });
});

check('audit redaction keeps business fields that merely contain password/token words', () => {
  const after = {
    mustChangePassword: true,
    must_change_password: false,
    tokenVersion: 3,
    accountActive: true,
    accountDisabled: false,
    commissionRate: 0.3,
    active: false,
    userId: 'u1',
    email: 'a@b.c',
    nested: { mustChangePassword: false, passwordChangedAt: '2026-11-21', hashtag: 'x' },
  };
  assert.deepEqual(redactSecrets(after), after);
});

console.log(`\n${passed} checks passed`);

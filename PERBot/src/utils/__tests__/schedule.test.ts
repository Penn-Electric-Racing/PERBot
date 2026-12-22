import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'secret_test';
const { isPaused, isQuietHoursET } = await import('../schedule.js');

test('isPaused: before the date, ET', () => {
  assert.equal(isPaused(new Date('2027-01-09T17:00:00Z'), '2027-01-10'), true);
  // 04:59 UTC on Jan 10 is still Jan 9 in ET.
  assert.equal(isPaused(new Date('2027-01-10T04:59:00Z'), '2027-01-10'), true);
});

test('isPaused: the date itself and later are not paused', () => {
  assert.equal(isPaused(new Date('2027-01-10T05:00:00Z'), '2027-01-10'), false);
  assert.equal(isPaused(new Date('2027-02-01T17:00:00Z'), '2027-01-10'), false);
});

test('isPaused: empty or invalid means not paused', () => {
  const now = new Date('2026-12-25T17:00:00Z');
  for (const until of ['', 'Jan 10', '2027-13-01', '2027-02-30', '2027-1-10']) assert.equal(isPaused(now, until), false, until);
});

test('isQuietHoursET: 21:00 to 09:00', () => {
  assert.equal(isQuietHoursET(new Date('2026-12-22T20:59:00-05:00')), false);
  assert.equal(isQuietHoursET(new Date('2026-12-22T21:00:00-05:00')), true);
  assert.equal(isQuietHoursET(new Date('2026-12-22T00:30:00-05:00')), true);
  assert.equal(isQuietHoursET(new Date('2026-12-22T08:59:00-05:00')), true);
  assert.equal(isQuietHoursET(new Date('2026-12-22T09:00:00-05:00')), false);
});

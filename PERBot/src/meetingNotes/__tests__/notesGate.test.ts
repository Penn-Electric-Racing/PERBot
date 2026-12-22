import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'secret_test';
const { notesSkipReason } = await import('../notesGate.js');

const open = { manual: false, paused: false };
const at = (iso: string) => new Date(iso);

test('notes gate: any time from 11:00 ET on Wednesday', () => {
  assert.equal(notesSkipReason(at('2026-12-16T11:00:00-05:00'), open), null);
  assert.equal(notesSkipReason(at('2026-12-16T18:00:00-05:00'), open), null);
  assert.ok(notesSkipReason(at('2026-12-16T10:59:00-05:00'), open));
  assert.ok(notesSkipReason(at('2026-12-17T12:00:00-05:00'), open));
});

test('notes gate: a pause stops scheduled runs, not manual ones', () => {
  const wed = at('2026-12-23T12:00:00-05:00');
  assert.match(notesSkipReason(wed, { manual: false, paused: true })!, /paused/);
  assert.equal(notesSkipReason(wed, { manual: true, paused: true }), null);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakeRegistry, logRow, MemoryLog } from './helpers.js';
import { SEED_TYPES } from '../registry.js';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'secret_test';
const { TRACKED_ACTION_RE, trackAction } = await import('../actions.js');
const { fmtHeld, heldReminders, markBundled } = await import('../bundle.js');
const { parseRow, toProperties } = await import('../log.js');
const { buildScorecard, statsFor, typesToMute, weekBefore } = await import('../scorecard.js');
const { digestMessage } = await import('../../opsTasks/digest.js');

const MONDAY = new Date('2027-01-18T09:30:00-05:00');

// --- actions ---------------------------------------------------------------------------

const click = (id?: string) => ({
  channel: { id: 'D1' },
  message: { ts: '1.0', blocks: id ? [{ block_id: 'notify_feedback', elements: [{ value: id }] }] : [] },
});

test('trackAction: only the first action counts', async () => {
  const log = new MemoryLog([logRow({ id: 'a' })]);
  await trackAction(click('a'), 'deal_followed_up', log, MONDAY);
  await trackAction(click('a'), 'deal_stage_lost', log, new Date());
  assert.equal(log.rows[0]!.action, 'deal_followed_up');
  assert.equal(log.rows[0]!.actedAt, MONDAY.toISOString());
});

test('trackAction: finds a row by channel and timestamp, and a missing row is fine', async () => {
  const log = new MemoryLog([logRow({ id: 'a', channel: 'D1', ts: '1.0' })]);
  await trackAction(click(), 'ops_task_done', log);
  assert.equal(log.rows[0]!.action, 'ops_task_done');
  await trackAction({ channel: { id: 'D1' }, message: { ts: '2.0' } }, 'ops_task_done', log);
});

test('trackAction: a click on a shadow copy is not the recipient acting', async () => {
  const log = new MemoryLog([logRow({ id: 'a', intendedRecipient: 'U2' })]);
  await trackAction(click('a'), 'deal_followed_up', log);
  assert.equal(log.rows[0]!.actedAt, null);
});

test('TRACKED_ACTION_RE: decisions only', () => {
  for (const id of ['deal_followed_up', 'deal_loss_3', 'ops_task_push', 'price_swap_use:0', 'arrival_mark']) assert.match(id, TRACKED_ACTION_RE);
  for (const id of ['price_swap_view:0', 'arrival_items', 'notify_not_useful', 'race_open']) assert.doesNotMatch(id, TRACKED_ACTION_RE);
});

// --- log format ------------------------------------------------------------------------

test('log rows survive the trip to Notion properties and back', () => {
  const row = logRow({ id: 'x', key: 'k', sentAt: '2027-01-13T17:00:00.000Z', holdReason: 'Budget', summary: 's', feedback: 'Useful' });
  const props = toProperties(row);
  for (const p of Object.values(props)) for (const t of p.title ?? p.rich_text ?? []) t.plain_text = t.text.content;
  assert.deepEqual(parseRow({ id: 'x', properties: props }), row);
});

// --- Sunday bundle ---------------------------------------------------------------------

test('heldReminders: at most five per person, reminders only, then marked bundled', async () => {
  const held = (i: number, o = {}) => logRow({ id: `h${i}`, outcome: 'Held', summary: `item ${i}`, ...o });
  const log = new MemoryLog([
    ...[1, 2, 3, 4, 5, 6].map((i) => held(i)),
    held(7, { type: 'sponsor.reply' }),
    held(8, { intendedRecipient: 'U3' }),
    held(9, { recipient: 'U2' }),
  ]);
  const map = await heldReminders(log, fakeRegistry());
  assert.deepEqual(map.get('U1')!.map((r) => r.summary), ['item 1', 'item 2', 'item 3', 'item 4', 'item 5']);
  assert.equal(map.get('U2')!.length, 1);
  await markBundled(map.get('U1')!, log);
  assert.deepEqual((await heldReminders(log, fakeRegistry())).get('U1')!.map((r) => r.summary), ['item 6']);
});

test('digestMessage: held reminders alone still make a digest', () => {
  const { text, blocks } = digestMessage([], 'U1', fmtHeld([logRow({ summary: '3 overdue' })]));
  assert.match(text, /^:file_folder: \*Held this week\*/);
  assert.match(text, /• 3 overdue/);
  assert.equal(blocks.length, 1);
});

test('digestMessage: held reminders never push a full digest past 50 blocks', () => {
  const task: any = { url: 'https://n/x', title: 'T', status: 'Not started', due: null, week: null, owners: [], meetingIds: [] };
  const tasks = Array.from({ length: 24 }, (_, i) => ({ ...task, id: `t${i}` }));
  const { blocks } = digestMessage(tasks, 'U1', '*Held this week*');
  assert.equal(blocks.length, 50);
  assert.match(blocks[0].text.text, /Held this week/);
});

// --- scorecard -------------------------------------------------------------------------

test('weekBefore: Monday to Sunday, ET, across the DST change', () => {
  const w = weekBefore(MONDAY);
  assert.deepEqual([w.startIso, w.endIso], ['2027-01-11', '2027-01-17']);
  assert.equal(w.start.toISOString(), '2027-01-11T05:00:00.000Z');
  assert.equal(w.end.toISOString(), '2027-01-18T05:00:00.000Z');
  const dst = weekBefore(new Date('2027-03-15T10:00:00-04:00'));
  assert.deepEqual([dst.start.toISOString(), dst.end.toISOString()], ['2027-03-08T05:00:00.000Z', '2027-03-15T04:00:00.000Z']);
});

const WED = '2027-01-13T15:00:00.000Z';
const SUN = '2027-01-17T15:00:00.000Z';
/** `n` sent messages, `acted` of them acted on an hour later. */
const batch = (n: number, acted: number, sentAt = WED, o = {}) =>
  Array.from({ length: n }, (_, i) => logRow({ sentAt, actedAt: i < acted ? new Date(Date.parse(sentAt) + 3_600_000).toISOString() : null, ...o }));

test('statsFor: acting after 48 hours does not count', () => {
  const late = logRow({ sentAt: WED, actedAt: '2027-01-15T15:00:01.000Z' });
  const s = statsFor([...batch(3, 1), late], MONDAY);
  assert.deepEqual([s.sent, s.acted, s.open], [4, 1, 0]);
});

test('buildScorecard: shares only where there is a button, and nothing for an empty week', () => {
  const week = weekBefore(MONDAY);
  const rows = [
    ...batch(4, 1),
    logRow({ outcome: 'Held', holdReason: 'Budget' }),
    logRow({ type: 'sponsor.weekly_digest', sentAt: WED, feedback: 'Not useful' }),
    logRow({ type: 'maintainer.scorecard', sentAt: WED }),
  ];
  const text = buildScorecard(week, rows, SEED_TYPES, [], MONDAY)!;
  assert.match(text, /Jan 11 to Jan 17/);
  assert.match(text, /\*sponsor\.stale\*: 4 sent, 1 held, 25% acted on/);
  assert.match(text, /\*sponsor\.weekly_digest\*: 1 sent, 1 marked Not useful/);
  assert.doesNotMatch(text, /maintainer\.scorecard/);
  assert.equal(buildScorecard(week, [logRow({ type: 'maintainer.scorecard' })], SEED_TYPES, [], MONDAY), null);
});

test('buildScorecard: useful share for shadow types, apart from recipients\' feedback', () => {
  const copy = (feedback: any) => logRow({ sentAt: WED, intendedRecipient: 'U2', feedback });
  const card = (rows: any[]) => buildScorecard(weekBefore(MONDAY), rows, SEED_TYPES, [], MONDAY)!;
  const text = card([copy('Useful'), copy('Useful'), copy('Not useful'), copy(null)]);
  assert.match(text, /\*sponsor\.stale\*: 0 sent, 4 in shadow \(67% useful, 3 rated\)$/m);
  assert.match(card([copy(null)]), /1 in shadow \(none rated\)/);
});

const weeks = (...rows: any[][]) => [0, 1, 2].map((i) => ({ week: weekBefore(MONDAY, i + 1), rows: rows[i] ?? [] }));
const muted = (w: ReturnType<typeof weeks>, types = SEED_TYPES) => typesToMute(types, w, MONDAY).map((t) => t.key);

test('typesToMute: two weeks running, five sent, under 30%', () => {
  assert.deepEqual(muted(weeks(batch(5, 1), batch(6, 0))), ['sponsor.stale']);
  assert.deepEqual(muted(weeks(batch(5, 1), batch(5, 2))), [], 'one good week');
  assert.deepEqual(muted(weeks(batch(4, 0), batch(5, 0))), [], 'too few sent');
  assert.deepEqual(muted(weeks(batch(10, 3), batch(10, 3))), [], 'exactly 30%');
  assert.deepEqual(muted(weeks(batch(9, 0, WED, { type: 'sponsor.reply' }), batch(9, 0, WED, { type: 'sponsor.reply' }))), [], 'events');
  assert.deepEqual(muted(weeks(batch(9, 0, WED, { type: 'sponsor.weekly_digest' }), batch(9, 0, WED, { type: 'sponsor.weekly_digest' }))), [], 'no acted signal');
});

test('typesToMute: Sunday messages are judged once their 48 hours are up', () => {
  const ops = { type: 'ops.tasks_digest' };
  const yesterday = batch(9, 0, SUN, ops);
  const good = batch(9, 9, '2027-01-10T15:00:00.000Z', ops);
  const bad = batch(9, 0, '2027-01-10T15:00:00.000Z', ops);
  assert.deepEqual(muted(weeks(yesterday, bad, good)), []);
  assert.deepEqual(muted(weeks(yesterday, bad, bad)), ['ops.tasks_digest']);
});

test('typesToMute: setting a type back to Live starts the two weeks over', () => {
  const edited = SEED_TYPES.map((t) => ({ ...t, editedAt: '2027-01-12T15:00:00.000Z' }));
  assert.deepEqual(muted(weeks(batch(5, 0), batch(5, 0)), edited), []);
});

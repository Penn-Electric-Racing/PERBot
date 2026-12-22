import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakeRegistry, fakeSlack, logRow, MemoryLog } from './helpers.js';
import type { MessageType } from '../registry.js';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'secret_test';
const { canSend, FEEDBACK_BLOCK_ID, send, windowStart } = await import('../gate.js');

const NOON = new Date('2027-01-13T12:00:00-05:00'); // a Wednesday
const NIGHT = new Date('2027-01-13T23:00:00-05:00');
const STALE = { type: 'sponsor.stale', subject: 'weekly', recipient: 'U1', text: 'hi', summary: '3 overdue' };
const REPLY = { type: 'sponsor.reply', subject: 'd1', recipient: 'U1', text: 'hi' };

function setup(types: Record<string, Partial<MessageType>> = {}, rows = [] as ReturnType<typeof logRow>[], slack = {}) {
  const log = new MemoryLog(rows);
  const { client, posts } = fakeSlack(slack);
  const deps = { log, registry: fakeRegistry(types), now: NOON, paused: false, dryRun: false, maintainer: 'U_MAINT' };
  return { log, posts, deps, go: (msg: any, over = {}) => send(client, msg, { ...deps, ...over }) };
}
/** A reminder of another type already sent to U1. */
const sentReminder = (sentAt: string, o = {}) => logRow({ type: 'sponsor.weekly_digest', key: 'sponsor.weekly_digest weekly U1 x', sentAt, ...o });
const TWO_REMINDERS = [sentReminder('2027-01-09T15:00:00Z'), sentReminder('2027-01-10T15:00:00Z')];

test('gate: a clean send posts, logs the row and adds Not useful', async () => {
  const t = setup();
  assert.equal((await t.go(STALE)).outcome, 'sent');
  assert.equal(t.posts[0].channel, 'U1');
  assert.equal(t.posts[0].blocks.at(-1).block_id, FEEDBACK_BLOCK_ID);
  assert.equal(t.posts[0].blocks.at(-1).elements[0].value, 'row1');
  const [row] = t.log.rows;
  assert.equal(row!.key, 'sponsor.stale weekly U1 2027-01-13');
  assert.equal(row!.outcome, 'Sent');
  assert.equal(row!.channel, 'D_U1', 'the DM channel a click will report');
  assert.equal(row!.ts, '1.0');
});

test('gate 1, paused: drops reminders, not events, and force ignores it', async () => {
  const t = setup();
  assert.deepEqual(await t.go(STALE, { paused: true }), { outcome: 'dropped', reason: 'Paused' });
  assert.equal(t.posts.length, 0);
  assert.equal(t.log.rows[0]!.holdReason, 'Paused');
  assert.equal((await t.go(REPLY, { paused: true })).outcome, 'sent');
  assert.equal((await t.go({ ...STALE, force: true }, { paused: true })).outcome, 'sent');
});

test('gate 2, muted: drops', async () => {
  const t = setup({ 'sponsor.stale': { status: 'Muted' } });
  assert.deepEqual(await t.go(STALE), { outcome: 'dropped', reason: 'Muted' });
  assert.equal(t.posts.length, 0);
});

test('gate 3, shadow: only the maintainer gets it, with a plain name', async () => {
  const t = setup({ 'sponsor.stale': { status: 'Shadow' } });
  const res = await t.go({ ...STALE, blocks: [{ type: 'divider' }] });
  assert.equal(res.outcome, 'sent');
  assert.equal(res.shadow, true);
  assert.deepEqual(t.posts.map((p) => p.channel), ['U_MAINT']);
  assert.match(t.posts[0].text, /^\*Would send to Priya\*/);
  assert.match(t.posts[0].blocks[0].text.text, /Would send to Priya/);
  assert.equal(t.log.rows[0]!.intendedRecipient, 'U1');
});

test('gate 3, shadow: never reaches the recipient or channel, for any type', async () => {
  const { SEED_TYPES } = await import('../registry.js');
  for (const { key } of SEED_TYPES) {
    const t = setup({ [key]: { status: 'Shadow' } });
    await t.go({ ...STALE, type: key });
    await t.go({ type: key, subject: 'x', channel: 'C1', text: 'hi' });
    assert.deepEqual(t.posts.map((p) => p.channel), ['U_MAINT', 'U_MAINT'], key);
  }
});

test('gate 3, shadow: has both feedback buttons, and fits a full message in 50 blocks', async () => {
  const t = setup({ 'sponsor.stale': { status: 'Shadow' } });
  await t.go({ ...STALE, blocks: Array(50).fill({ type: 'divider' }) });
  assert.equal(t.posts[0].blocks.length, 50);
  assert.deepEqual(t.posts[0].blocks.at(-1).elements.map((e: any) => [e.action_id, e.value]), [['notify_useful', 'row1'], ['notify_not_useful', 'row1']]);
});

test('canSend: a shadowed channel post waits for morning, and needs a maintainer', async () => {
  const { deps } = setup({ 'sponsor.win': { status: 'Shadow' } });
  assert.equal(await canSend('sponsor.win', { ...deps, toChannel: true }), true);
  assert.equal(await canSend('sponsor.win', { ...deps, toChannel: true, now: NIGHT }), false);
  assert.equal(await canSend('sponsor.win', { ...deps, toChannel: true, maintainer: '' }), false);
});

test('gate 3, shadow: never falls back to the recipient when there is no maintainer', async () => {
  const t = setup({ 'sponsor.stale': { status: 'Shadow' } });
  assert.equal((await t.go(STALE, { maintainer: '' })).outcome, 'dropped');
  assert.equal(t.posts.length, 0);
});

test('gate 4, duplicate: same type, subject and recipient inside the cooldown', async () => {
  const t = setup();
  await t.go(REPLY);
  assert.deepEqual(await t.go(REPLY), { outcome: 'dropped', reason: 'Duplicate' });
  assert.equal((await t.go({ ...REPLY, subject: 'd2' })).outcome, 'sent');
  assert.equal((await t.go({ ...REPLY, recipient: 'U2' })).outcome, 'sent');
});

test('gate 4, duplicate: a 24h cooldown is one ET day, so 3pm does not block 9am tomorrow', async () => {
  const t = setup();
  await t.go(REPLY, { now: new Date('2027-01-13T15:00:00-05:00') });
  assert.equal((await t.go(REPLY, { now: new Date('2027-01-14T09:00:00-05:00') })).outcome, 'sent');
});

test('gate 5, quiet hours: holds DMs, not channel posts', async () => {
  const t = setup();
  assert.deepEqual(await t.go(REPLY, { now: NIGHT }), { outcome: 'held', reason: 'Quiet hours' });
  assert.equal(t.posts.length, 0);
  const win = await t.go({ type: 'sponsor.win', subject: 'd1', channel: 'C1', text: 'won' }, { now: NIGHT });
  assert.equal(win.outcome, 'sent');
  assert.equal(t.posts[0].blocks, undefined, 'no feedback button in a channel');
});

test('gate 6, budget: the third reminder in seven days is held with its summary', async () => {
  const t = setup({}, [...TWO_REMINDERS]);
  assert.deepEqual(await t.go(STALE), { outcome: 'held', reason: 'Budget' });
  assert.equal(t.log.rows.at(-1)!.summary, '3 overdue');
  assert.equal((await t.go(REPLY)).outcome, 'sent', 'events are never held by it');
  assert.equal((await t.go({ ...STALE, type: 'ops.tasks_digest' })).outcome, 'sent', 'the Sunday digest is exempt');
});

test('gate 6, budget: ignores events, exempt types, shadow copies and last week', async () => {
  const day = '2027-01-10T15:00:00Z';
  const t = setup({}, [
    sentReminder(day),
    sentReminder(day, { type: 'sponsor.reply' }),
    sentReminder(day, { type: 'ops.tasks_digest' }),
    sentReminder(day, { intendedRecipient: 'U9' }),
    // Last Wednesday at 3pm: under 168 hours ago, but seven dates back.
    sentReminder('2027-01-06T20:00:00Z'),
  ]);
  assert.equal((await t.go(STALE)).outcome, 'sent');
});

test('gate order: the first check that applies decides', async () => {
  // Everything is wrong at once; remove one cause at a time.
  const dup = logRow({ key: 'sponsor.stale weekly U1 2027-01-12', sentAt: '2027-01-12T15:00:00Z' });
  const reason = async (status: MessageType['status'], rows: any[], over: any) => (await setup({ 'sponsor.stale': { status } }, rows).go(STALE, over)).reason;
  const all = [dup, ...TWO_REMINDERS];
  assert.equal(await reason('Muted', all, { paused: true, now: NIGHT }), 'Paused');
  assert.equal(await reason('Muted', all, { now: NIGHT }), 'Muted');
  assert.equal(await reason('Live', all, { now: NIGHT }), 'Duplicate');
  assert.equal(await reason('Live', TWO_REMINDERS, { now: NIGHT }), 'Quiet hours');
  assert.equal(await reason('Live', TWO_REMINDERS, {}), 'Budget');
  assert.equal((await setup({ 'sponsor.stale': { status: 'Shadow' } }, all).go(STALE)).outcome, 'sent', 'shadow comes before duplicate');
});

test('gate: a failed send is logged as Failed and does not block a retry', async () => {
  const t = setup({}, [], { fail: true });
  assert.equal((await t.go(REPLY)).outcome, 'failed');
  assert.equal(t.log.rows[0]!.outcome, 'Failed');
  assert.equal((await t.log.sentByKey('sponsor.reply', new Date(0))).length, 0);
});

test('gate: a broken log does not stop the message', async () => {
  const t = setup();
  const broken: any = { enabled: true };
  for (const m of ['create', 'update', 'sentByKey', 'sentTo']) broken[m] = async () => { throw new Error('notion down'); };
  assert.equal((await t.go(STALE, { log: broken })).outcome, 'sent');
});

test('gate: dry run sends and logs nothing', async () => {
  const t = setup();
  assert.equal((await t.go(STALE, { dryRun: true })).outcome, 'dropped');
  assert.equal(t.posts.length, 0);
  assert.equal(t.log.rows.length, 0);
});

test('canSend: no during quiet hours, a pause or a mute', async () => {
  const { deps } = setup({ 'sponsor.weekly_digest': { status: 'Muted' } });
  assert.equal(await canSend('sponsor.reply', deps), true);
  assert.equal(await canSend('sponsor.reply', { ...deps, now: NIGHT }), false);
  assert.equal(await canSend('sponsor.win', { ...deps, now: NIGHT, toChannel: true }), true);
  assert.equal(await canSend('sponsor.stale', { ...deps, paused: true }), false);
  assert.equal(await canSend('sponsor.stale', { ...deps, paused: true, force: true }), true);
  assert.equal(await canSend('sponsor.weekly_digest', deps), false);
});

test('windowStart: whole ET days from a day up, exact hours below', () => {
  assert.equal(windowStart(24, NOON).toISOString(), '2027-01-13T05:00:00.000Z');
  assert.equal(windowStart(168, NOON).toISOString(), '2027-01-07T05:00:00.000Z');
  assert.equal(windowStart(2, NOON).toISOString(), '2027-01-13T15:00:00.000Z');
});

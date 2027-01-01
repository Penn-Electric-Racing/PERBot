import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'test';
process.env.SLACK_SEARCH_CHANNELS = 'accumulator,packages,drivetrain';
const { recentConversations, windowText } = await import('../catchup.js');
const { sanitizeMentionPlan } = await import('../plan.js');
const { isProgressMessage, LiveReply } = await import('../../utils/liveReply.js');

const page = (id: string, channel: string, first: string, last: string) => ({ id, source: 'slack', path: ['Slack', channel, id], createdTime: `${first}T15:00:00Z`, lastEditedTime: `${last}T15:00:00Z` });

test('a catch-up reads threads active in the window, even if they started earlier', () => {
  const index = { index: { pages: [page('old', '#accumulator', '2026-11-01', '2026-11-02'), page('long', '#accumulator', '2026-12-01', '2026-12-20'), page('new', '#accumulator', '2026-12-22', '2026-12-22'), page('other', '#drivetrain', '2026-12-22', '2026-12-22'), page('box', '#packages', '2026-12-22', '2026-12-22'), { ...page('fun', '#random', '2026-12-22', '2026-12-22'), source: 'social' }] } } as any;
  const ids = (channels: string[]) => recentConversations(index, channels, '2026-12-10', '2026-12-25').map((p) => p.id);
  assert.deepEqual(ids(['accumulator']), ['new', 'long']);
  assert.deepEqual(ids([]), ['new', 'other', 'long'], 'the whole team, without package photos or social channels');
});

test('long threads keep the opening and the newest messages in the window', () => {
  const text = ['A B (2026-12-01): is the box done?', 'second line', 'C D (2026-12-02): not yet', 'A B (2026-12-20): now it is'].join('\n');
  assert.equal(windowText(text, '2026-12-10', '2026-12-25'), 'A B (2026-12-01): is the box done?\nsecond line\n[…]\nA B (2026-12-20): now it is');
  assert.ok(windowText(`${text}\n${'E F (2026-12-21): word\n'.repeat(500)}`, '2026-12-10', '2026-12-25', 1000).length <= 1100);
});

test('catch-up plans get a period and only searchable channels', () => {
  const plan = (raw: object) => sanitizeMentionPlan({ kind: 'catchup', question: 'x', sources: [], searches: [], ...raw }, { mention: { full: 'x', request: 'x' }, inThread: false, today: '2026-12-25' });
  assert.deepEqual([plan({}).since, plan({ channels: ['accumulator', 'secret'] }).channels], ['2026-12-11', ['accumulator']]);
  assert.equal(plan({ since: '2025-01-01' }).since, '2026-10-16', 'clamped, not dropped');
  assert.equal(plan({ since: '2026-12-20' }).since, '2026-12-20');
});

test('catch-up wording is recognized even when the planner misses it', () => {
  const plan = (request: string, raw: object, extra: object = {}) => sanitizeMentionPlan({ kind: 'lookup', question: request, sources: ['slack'], searches: [], ...raw }, { mention: { full: request, request }, inThread: false, today: '2026-12-25', ...extra });
  assert.equal(plan('what did i miss this week', {}).kind, 'catchup');
  assert.equal(plan('catch me up', { kind: 'chat' }).kind, 'catchup');
  assert.deepEqual(plan('catch me up', {}, { channel: 'drivetrain' }).channels, ['drivetrain']);
  assert.equal(plan('catch me up', {}, { channel: 'ele_daq' }).question, 'catch me up', 'not a searchable channel');
  assert.equal(plan('catch me up', {}, { channel: 'drivetrain' }).question, 'Catch me up on drivetrain');
  assert.deepEqual(plan('catch me up on aero', {}, { channel: 'drivetrain' }).channels, []);
  assert.deepEqual(plan('catch me up', {}, { channel: 'random' }).channels, []);
  assert.equal(plan('what happened at workday today', { kind: 'catchup' }).kind, 'lookup');
  assert.equal(plan('catch me up', { kind: 'thread' }, { inThread: true }).kind, 'thread');
});

test('live replies edit one message, in order, and the answer is always last', async () => {
  const log: string[] = [];
  const slow = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const io = { post: async (t: string) => (await slow(15), log.push(`post ${t}`), { ts: '1' }), update: async (_: string, t: string) => (await slow(15), void log.push(`edit ${t}`)) };
  const live = new LiveReply(io, 5);
  live.status('one');
  live.status('two');
  await slow(60);
  live.status('three');
  await live.finish('answer');
  live.status('late');
  await slow(40);
  assert.equal(log[0], 'post :mag: _one_');
  assert.equal(log.at(-1), 'edit answer');
  assert.equal(log.filter((l) => l.startsWith('post')).length, 1);
  assert.ok(isProgressMessage(log[0]!.slice(5)) && !isProgressMessage('answer'));

  const failing: string[] = [];
  const broken = new LiveReply({ post: async (t) => (failing.push(t), { ts: '1' }), update: async () => { throw new Error('gone'); } }, 5);
  broken.status('one');
  await broken.finish('answer');
  assert.equal(failing.at(-1), 'answer', 'posts the answer when the edit fails');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'test';
const { sanitizeMentionPlan, threadContext } = await import('../plan.js');
const { teamToday } = await import('../../utils/dates.js');
const { botTurnAllowed } = await import('../../utils/botLoop.js');

const input = (request: string, inThread = false) => ({ mention: { full: request, request }, inThread });

test('typed filters survive the rewrite', () => {
  const plan = sanitizeMentionPlan(
    { kind: 'lookup', question: 'How is the accumulator cooled?', sources: ['docs'], searches: ['accumulator cooling'], since: null, until: null },
    input('rev:11 how is the accumulator cooled')
  );
  assert.equal(plan.question, 'rev:11 How is the accumulator cooled?');
  assert.deepEqual(plan.searches, ['rev:11 accumulator cooling']);
});

test('bad planner output falls back instead of breaking', () => {
  assert.equal(sanitizeMentionPlan(null, input('have the cells been ordered?')).sources[0], 'purchasing');
  const plan = sanitizeMentionPlan({ kind: 'thread', question: '', sources: ['web'], searches: 'x', since: '2026-12-20', until: '2026-12-01' }, input('what is the PDU?'));
  assert.deepEqual(plan, { kind: 'lookup', question: 'what is the PDU?', sources: ['docs'], searches: [] });
});

test('season-long date windows are dropped, short ones kept', () => {
  const plan = (since: string, until: string | null) =>
    sanitizeMentionPlan({ kind: 'lookup', question: 'q', sources: ['docs'], searches: [], since, until }, { ...input('q'), today: '2026-12-09' });
  assert.equal(plan('2025-06-01', '2026-05-31').since, undefined);
  assert.equal(plan('2025-10-01', null).since, undefined);
  assert.equal(plan('2026-12-01', null).since, '2026-12-01');
});

test('"last meeting" gets a date window even when the planner gives none', () => {
  const since = (q: string) =>
    sanitizeMentionPlan({ kind: 'lookup', question: q, sources: ['docs'], searches: [], since: null, until: null }, { ...input(q), today: '2026-12-09' }).since;
  assert.equal(since('what happened at the last operations meeting'), '2026-11-18');
  assert.equal(since('what did we do last year'), undefined);
  assert.equal(since('what was in the last REV11 mechanical meeting'), undefined);
});

test('thread context keeps the newest messages', () => {
  const messages = Array.from({ length: 50 }, (_, i) => ({ name: 'A', text: `${i} ${'x'.repeat(300)}` }));
  const context = threadContext(messages, 2000);
  assert.ok(context.includes('A: 49 ') && !context.includes('A: 1 '));
});

test('today is the Philadelphia date, not the UTC one', () => {
  assert.equal(teamToday(new Date('2026-12-25T02:00:00Z')), '2026-12-24');
});

test('bot loops stop; the limit is per thread and expires', () => {
  const allowed = Array.from({ length: 8 }, (_, i) => botTurnAllowed('C:1', i * 1000));
  assert.deepEqual(allowed, [true, true, true, true, true, true, false, false]);
  assert.ok(botTurnAllowed('C:2', 8000));
  assert.ok(botTurnAllowed('C:1', 20 * 60_000));
});

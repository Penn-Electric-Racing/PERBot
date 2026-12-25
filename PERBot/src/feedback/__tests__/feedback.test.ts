import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'test';
const { outcomeOf, parseLog } = await import('../log.js');
const { buildReport, REPORT_REQUEST } = await import('../slack.js');
const { casesFromLog } = await import('../eval.js');

const at = new Date().toISOString();
const answer = (id: string, question: string, extra: object = {}) => JSON.stringify({ t: 'answer', id, at, channel: 'C1', ts: '1.1', kind: 'lookup', question, answer: 'It is 5 V [1].', outcome: 'answered', sources: ['u'], model: 'm', seconds: 9, ...extra });
const vote = (id: string, user: string, v: string, extra: object = {}) => JSON.stringify({ t: 'vote', id, at, user, vote: v, ...extra });

test('an answer that opens by admitting it found nothing counts as not found', () => {
  assert.equal(outcomeOf('I couldn’t confirm who runs the trailer. The last one I found was REV11 [2].', 1), 'not found');
  assert.equal(outcomeOf(`The display is 5 inches [1]. ${'It arrived in November. '.repeat(15)} I couldn't find a test result.`, 1), 'partly');
  assert.equal(outcomeOf('The display is 5 inches [1].', 1), 'answered');
  assert.equal(outcomeOf('*General answer:* use a flyback diode.', 0), 'partly');
});

test('votes join their answer, a second click replaces the first, broken lines are skipped', () => {
  const [a] = parseLog([answer('a', 'q1'), vote('a', 'U1', 'up'), vote('a', 'U1', 'down', { reason: 'Wrong' }), vote('a', 'U2', 'up'), '{"t":"ans', vote('zzz', 'U1', 'up')].join('\n'));
  assert.deepEqual(a!.votes.map((v) => [v.user, v.vote]), [['U1', 'down'], ['U2', 'up']]);
});

test('the report lists what failed and why', () => {
  const log = parseLog([answer('a', 'what display'), answer('b', 'who has the trailer', { outcome: 'not found' }), vote('a', 'U1', 'down', { reason: 'Out of date', correct: '7 inch' })].join('\n'));
  const text = buildReport(log, 30, () => 'https://x/y');
  assert.match(text, /2 questions\. Answered 1 \(50%\)/);
  assert.match(text, /Marked not right\*\n• <https:\/\/x\/y\|what display>: _Out of date; should be: 7 inch_/);
  assert.match(text, /Couldn't find an answer\*\n• <[^>]+who has the trailer>/);
  assert.ok(REPORT_REQUEST.test('answer report') && REPORT_REQUEST.test('feedback report last 7 days') && !REPORT_REQUEST.test('report on the answer to the suspension question'));
});

test('corrected and liked answers become test cases', () => {
  const log = parseLog([answer('a', 'q1'), answer('b', 'q2'), answer('c', 'q3'), vote('a', 'U1', 'down', { correct: '7 V' }), vote('b', 'U1', 'up'), vote('c', 'U1', 'down')].join('\n'));
  assert.deepEqual(casesFromLog(log).map((c) => [c.question, c.from]), [['q1', 'corrected'], ['q2', 'liked']]);
});

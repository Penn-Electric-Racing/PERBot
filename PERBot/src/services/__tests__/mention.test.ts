import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'test';
const { clipMiddle, parseMention, taggedUsers } = await import('../mention.js');
const { heuristicIntent } = await import('../llm.js');
const { buildAnswerBlocks } = await import('../slack-format.js');

const BOT = 'U0BOT';

test('the request is what follows the last bot tag', () => {
  const m = parseMention(`<@${BOT}> Yes, I read your source.\n\nTesting docs next:\n\n<@${BOT}|PERBot> how does the PCM talk to the inverter?`, BOT);
  assert.equal(m.request, 'how does the PCM talk to the inverter?');
  assert.ok(m.full.startsWith('Yes, I read your source.'));
});

test('a trailing tag or filler falls back to the whole message', () => {
  assert.equal(parseMention(`how is the PCM wired? <@${BOT}>`, BOT).request, 'how is the PCM wired?');
  assert.match(parseMention(`how is the PCM wired? <@${BOT}> please`, BOT).request, /PCM wired/);
});

test('short plain mentions are left alone, and tagged people keep their names', () => {
  const m = parseMention(`<@${BOT}> have the accumulator cells been ordered?`, BOT);
  assert.equal(m.request, 'have the accumulator cells been ordered?');
  const names = new Map([['U1', 'Sam Lee']]);
  assert.equal(parseMention(`<@${BOT}> who is <@U1>?`, BOT, names).request, 'who is Sam Lee?');
  assert.deepEqual(taggedUsers(`<@${BOT}> ask <@U1|sam> and <@U1>`, BOT), ['U1']);
});

test('mentioning the thread is not asking for a thread summary', () => {
  assert.notEqual(heuristicIntent('I can read the thread through the API. how does the PCM talk to the inverter?', true), 'thread');
  assert.notEqual(heuristicIntent('what happens to the cells above 60C?', true), 'thread');
  assert.notEqual(heuristicIntent('summarize the cooling design', false), 'thread');
  assert.equal(heuristicIntent('summarize this thread', true), 'thread');
  assert.equal(heuristicIntent('can you please summarize this', true), 'thread');
  assert.equal(heuristicIntent('tldr', true), 'thread');
});

test('clipping keeps the end of a long message', () => {
  const clipped = clipMiddle(`${'x'.repeat(9000)} was it ordered?`, 4000);
  assert.ok(clipped.endsWith('was it ordered?'));
  assert.ok(clipped.length < 4010);
});

const result = (source: string, title: string, heading: string | null = null) =>
  ({ page: { source, title, url: 'https://x/y', path: ['Home', title], createdTime: '2026-12-01T00:00:00Z', docDate: null, inferredDocType: 'general' }, chunk: { heading } }) as any;

test('answers list only cited sources, link code to its lines, and stay inside Slack limits', () => {
  const answer = { summary: 'x', cited: [{ n: 2, result: result('code', 'a/PCM.cpp', 'L10-L40') }], closest: [], purchaseLinks: [], model: 'm' };
  const [body, sources, asked] = buildAnswerBlocks(answer, `a \`b\`\n${'c'.repeat(5000)}`);
  assert.equal(body.text.text, 'x');
  assert.match(sources.elements[0].text, /^\[2\].*<https:\/\/x\/y#L10-L40\|a\/PCM\.cpp>/);
  assert.ok(asked.elements[0].text.length < 300 && !asked.elements[0].text.includes('\n'));
  const many = Array.from({ length: 40 }, (_, i) => ({ n: i, result: result('notion', 't'.repeat(300)) }));
  for (const b of buildAnswerBlocks({ ...answer, cited: many })) assert.ok((b.text?.text ?? b.elements[0].text).length <= 3000);
});

test('"motor controller" also searches "inverter", unless an older REV is named', async () => {
  const { expandTerms } = await import('../search.js');
  const terms = (q: string) => expandTerms(q).map((t) => t.term);
  assert.ok(terms('how does the PCM talk to the motor controllers?').includes('inverter'));
  assert.ok(!terms('REV11 motor controller').includes('inverter'));
  assert.ok(!terms('how does the PCM talk to the inverter?').includes('moc'));
});

test('mergeRankings lets extra searches add pages without losing the question\'s own top hit', async () => {
  const { mergeRankings } = await import('../search.js');
  const r = (id: string) => ({ page: { id } }) as any;
  const merged = mergeRankings([r('a'), r('b'), r('c')], [[r('x'), r('b')]]).map((p) => p.page.id);
  assert.ok(merged.includes('x'));
  assert.ok(merged.indexOf('a') < merged.indexOf('x'));
  assert.deepEqual(mergeRankings([r('a')], []).map((p) => p.page.id), ['a']);
});

test('pageDate reads undated meeting titles with the year they were made in', async () => {
  const { pageDate } = await import('../search.js');
  const page = (title: string, createdTime: string, docDate: string | null = null, inferredDocType = 'general') =>
    ({ title, createdTime, docDate, inferredDocType }) as any;
  assert.equal(pageDate(page('12/5 Operations Meeting', '2026-12-04T10:00:00Z')), '2026-12-05');
  assert.equal(pageDate(page('1/3 Operations Meeting', '2026-12-30T10:00:00Z')), '2027-01-03');
  assert.equal(pageDate(page('Operations Meeting', '2026-12-20T10:00:00Z')), '2026-12-20');
  assert.equal(pageDate(page('REV12 Updates - 12/16/2026', '2026-12-10T10:00:00Z', '2026-12-16')), '2026-12-16');
  assert.equal(pageDate(page('REV12 PCM Documentation', '2026-08-10T10:00:00Z')), null);
});

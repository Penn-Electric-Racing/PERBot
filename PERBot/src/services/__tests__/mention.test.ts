import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'test';
const { clipMiddle, needsExtraction, parseMention } = await import('../mention.js');
const { heuristicIntent } = await import('../llm.js');
const { buildResultBlocks } = await import('../slack-format.js');

const BOT = 'U0BOT';

test('the request is what follows the last bot tag', () => {
  const m = parseMention(`<@${BOT}> Yes, I read your source.\n\nTesting docs next:\n\n<@${BOT}|PERBot> how does the PCM talk to the inverter?`, BOT);
  assert.equal(m.request, 'how does the PCM talk to the inverter?');
  assert.ok(m.full.startsWith('Yes, I read your source.'));
  assert.ok(needsExtraction(m));
});

test('a trailing tag or filler falls back to the whole message', () => {
  assert.equal(parseMention(`how is the PCM wired? <@${BOT}>`, BOT).request, 'how is the PCM wired?');
  assert.match(parseMention(`how is the PCM wired? <@${BOT}> please`, BOT).request, /PCM wired/);
});

test('short plain mentions are left alone', () => {
  const m = parseMention(`<@${BOT}> have the accumulator cells been ordered?`, BOT);
  assert.equal(m.request, 'have the accumulator cells been ordered?');
  assert.equal(needsExtraction(m), false);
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

test('the results header stays one short line', () => {
  const text = buildResultBlocks(`a \`b\`\n${'c'.repeat(5000)}`, 's', [])[0].text.text as string;
  assert.ok(text.length < 300);
  assert.equal(text.match(/`/g)?.length, 2);
  assert.ok(!text.includes('\n'));
});

test('"motor controller" also searches "inverter", unless an older REV is named', async () => {
  const { expandTerms } = await import('../search.js');
  const terms = (q: string) => expandTerms(q).map((t) => t.term);
  assert.ok(terms('how does the PCM talk to the motor controllers?').includes('inverter'));
  assert.ok(!terms('REV11 motor controller').includes('inverter'));
  assert.ok(!terms('how does the PCM talk to the inverter?').includes('moc'));
});

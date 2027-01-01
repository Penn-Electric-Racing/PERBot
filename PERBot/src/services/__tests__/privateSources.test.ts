import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'test';
const { redactSecrets, safePageText } = await import('../../utils/redact.js');
const { chunkCode, isIndexableCode, parseRepo } = await import('../../sources/githubCode.js');
const { groupLoose, isTeamMessage, markSocial, plainText, toDocument } = await import('../../sources/slackHistory.js');
const { budgetMode, costOf } = await import('../usage.js');

test('passwords and tokens are hidden, ordinary text is not', () => {
  for (const s of ['Password: hunter22', '**Password**: hunter22', 'password is hunter22', 'api_key = "hunter22"', 'https://me:hunter22@host/x', `token ghp_${'hunter22'.repeat(4)}`]) {
    assert.ok(!redactSecrets(s).includes('hunter22'), s);
  }
  for (const s of ['The password reset page', 'secret = process.env.SECRET', 'the key: use 10 mm bolts', 'CAN token bus runs at 500 kbps']) assert.equal(redactSecrets(s), s);
  assert.ok(!safePageText('List of PER Accounts and Passwords', 'gmail | someone | hunter22').includes('hunter22'));
});

test('only team-written source files are indexed', () => {
  assert.deepEqual(parseRepo('o/r@rev12-beta'), { repo: 'o/r', branch: 'rev12-beta' });
  assert.deepEqual(parseRepo('o/r'), { repo: 'o/r', branch: undefined });
  for (const f of ['embedded/boards/pcm/PCM.cpp', 'shared/src/can.rs', 'CMakeLists.txt', 'README.md', 'codegen/BMS.xml']) assert.ok(isIndexableCode(f), f);
  for (const f of ['extern/embedded/hal.c', 'a/node_modules/x.js', 'package-lock.json', 'img/logo.png', 'app/types.d.ts']) assert.ok(!isIndexableCode(f), f);
});

test('code chunks cover every line once and carry their line range', () => {
  const src = Array.from({ length: 300 }, (_, i) => (i % 12 ? `  value_${i} = ${i};` : `void f${i}() {`)).join('\n');
  const chunks = chunkCode(src);
  let next = 1;
  for (const c of chunks) {
    const [, from, to] = c.heading.match(/^L(\d+)-L(\d+)$/)!;
    assert.equal(Number(from), next);
    next = Number(to) + 1;
  }
  assert.equal(next, 301);
});

test('Slack: bots and questions to PERBot are skipped, nearby messages group, private bits resolve', () => {
  assert.ok(isTeamMessage({ ts: '1', user: 'U1', text: 'cells are in' }, 'UBOT'));
  assert.ok(!isTeamMessage({ ts: '1', user: 'U1', text: '<@UBOT> are cells in?' }, 'UBOT'));
  assert.ok(!isTeamMessage({ ts: '1', user: 'U1', bot_id: 'B', text: 'x' }, 'UBOT'));
  assert.ok(!isTeamMessage({ ts: '1', user: 'U1', subtype: 'channel_join' }, 'UBOT'));
  assert.equal(groupLoose([{ ts: '100000' }, { ts: '100' }, { ts: '200' }]).length, 2);
  assert.equal(plainText('<@U1> see <https://x.co/a|the doc> &amp; <#C1|ele_daq>', { U1: 'Sam' }), '@Sam see the doc (https://x.co/a) & #ele_daq');
  const doc = toDocument(
    [{ ts: '1796500000.000100', user: 'U1', text: 'We picked the 5 inch display for the dashboard because the old one washed out in the sun. password: hunter22' }],
    { id: 'C1', name: 'ele_daq' }, 'https://t.slack.com/', { U1: 'Sam' }
  )!;
  assert.equal(doc.url, 'https://t.slack.com/archives/C1/p1796500000000100');
  assert.ok(doc.cleanText.startsWith('Sam (2026-12-05): We picked') && !JSON.stringify(doc).includes('hunter22'));
});

test('social channels are set apart from work channels', () => {
  const doc = (channel: string) => toDocument([{ ts: '1796500000.000100', user: 'U1', text: 'a message long enough to be worth keeping, '.repeat(3) }], { id: channel, name: channel }, 'https://t.slack.com/', { U1: 'Sam' })!;
  const [work, fun, close] = markSocial([doc('ele_daq'), doc('random'), doc('ele_random')], ['#random']);
  assert.deepEqual([work!.source, fun!.source, close!.source], ['slack', 'social', 'slack']);
});

test('the budget steps down before it runs out', () => {
  assert.equal(budgetMode({ monthUsd: 1, dayUsd: 0.1 }, 20, 2), 'full');
  assert.equal(budgetMode({ monthUsd: 5, dayUsd: 2 }, 20, 2), 'saving');
  assert.equal(budgetMode({ monthUsd: 14, dayUsd: 0 }, 20, 2), 'saving');
  assert.equal(budgetMode({ monthUsd: 20, dayUsd: 0 }, 20, 2), 'minimal');
  assert.equal(costOf('gpt-6.2-sol', { input: 1_000_000, cached: 0, output: 100_000 }), 3);
  assert.ok(costOf('mystery-model', { input: 1000, cached: 0, output: 0 }) >= costOf('gpt-6.2-sol', { input: 1000, cached: 0, output: 0 }));
});

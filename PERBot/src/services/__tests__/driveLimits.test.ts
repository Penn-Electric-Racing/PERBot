import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'test';
const { cacheIsShort, documentLimits } = await import('../../sources/drive.js');
const { isRulebook, oneRulebook } = await import('../../utils/rulebooks.js');

test('rulebooks are kept whole, recent documents get more room than old ones', () => {
  for (const t of ['FSAE_Rules_2027_V1', 'Formula SAE Rules 2026', 'FSAE Autonomous Rules']) assert.ok(isRulebook(t), t);
  for (const t of ['Rules Review Notes', 'FSAE Sponsor Award Rules', 'FSAE Cost Scenario Rules', 'FSAE Rules Breakdown']) assert.ok(!isRulebook(t), t);
  const now = Date.parse('2026-12-25');
  const chunks = (t: string, d: string) => documentLimits(t, d, now).chunks;
  assert.ok(chunks('FSAE_Rules_2027_V1', '2020-01-01') > chunks('Notes', '2026-11-01') && chunks('Notes', '2026-11-01') > chunks('Notes', '2025-01-01'));
});

test('text cached under a smaller limit is read again, once', () => {
  const cut = `${'x'.repeat(60_000)}\n[… truncated …]`;
  assert.ok(cacheIsShort(cut, 200_000));
  assert.ok(!cacheIsShort(cut, 60_000));
  assert.ok(!cacheIsShort('short', 200_000));
});

test('search offers one rulebook: the season asked for, else the newest', () => {
  const hit = (title: string, score: number, source = 'drive') => ({ page: { title, source }, score });
  const ranked = [hit('FSAE_Rules_2025_V1', 10), hit('FSAE_Rules_2025_V1 (1)', 9), hit('Cockpit', 8, 'notion'), hit('FSAE_Rules_2027_V1', 5)];
  const titles = (q: string) => oneRulebook(ranked, q).map((r) => r.page.title);
  assert.deepEqual(titles('harness rules'), ['FSAE_Rules_2027_V1', 'Cockpit']);
  assert.deepEqual(titles('harness rules 2025'), ['FSAE_Rules_2025_V1', 'Cockpit']);
  assert.deepEqual(titles('which harness do we use'), ['Cockpit', 'FSAE_Rules_2027_V1']);
});

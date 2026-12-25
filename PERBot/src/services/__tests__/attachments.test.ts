import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'test';
process.env.USAGE_LEDGER_PATH = `/tmp/perbot-usage-test-${process.pid}.json`;
const { describeAttachments, readAttachment, readFilePages, relevantPages } = await import('../attachments.js');
const { Extras } = await import('../answerer.js');

test('a long document contributes the pages that match the question, plus the first', async () => {
  const pages = Array.from({ length: 80 }, (_, i) => `Page ${i} general text about the product. `.repeat(20));
  pages[41] += ' Maximum continuous current rating 500 A at 85 C.';
  assert.deepEqual(relevantPages(pages, 'maximum continuous current rating', 2200), [0, 41]);
  const file = { name: 'a.pdf', kind: 'document' as const, pages, bytes: Buffer.alloc(0) };
  assert.match(describeAttachments([file], 'maximum continuous current rating'), /page 42 of 80/);
  assert.match(readFilePages([file], 'a.pdf', 1, 'continuous current'), /^"continuous current" is on pages 42/);
  assert.match(readFilePages([file], 'a.pdf', 79, ''), /page 79 of 80[\s\S]*page 80 of 80/);
});

test('data files give a preview and hide secrets', async () => {
  const a = await readAttachment('log.csv', Buffer.from(`t,temp\n${'1,25\n'.repeat(500)}`));
  assert.equal(a.kind, 'data');
  assert.ok(a.pages[0]!.split('\n').length <= 12);
  assert.ok(!(await readAttachment('n.txt', Buffer.from('password: hunter22'))).pages[0]!.includes('hunter22'));
});

test('web citations become numbered sources; uncited links are dropped', async () => {
  const text = 'It carries 500 A ([te.com](https://te.com/x?utm_source=openai)). Again ([te.com](https://te.com/x?utm_source=openai)). See [this](https://evil.example/?q=1). ![plot](sandbox:/mnt/data/a.png)';
  const extras = new Extras();
  const out = await extras.take({ output: [{ type: 'web_search_call' }, { type: 'message', content: [{ type: 'output_text', text, annotations: [{ type: 'url_citation', url: 'https://te.com/x?utm_source=openai', title: 'EV200 datasheet', start_index: 0, end_index: 1 }] }] }] } as any);
  assert.equal(out, 'It carries 500 A [W1]. Again [W1]. See.');
  assert.deepEqual(extras.web, [{ n: 1, url: 'https://te.com/x', title: 'EV200 datasheet' }]);
});

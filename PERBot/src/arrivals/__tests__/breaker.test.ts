import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { row } from './helpers.js';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'secret_test';
process.env.MAINTAINER_SLACK_ID = 'U_MAINTAINER';
const { FailureBreaker } = await import('../breaker.js');
const { ArrivalsNotion } = await import('../notion.js');
const { handlePhoto } = await import('../slack.js');

const NOON = new Date('2026-12-21T12:00:00-05:00');
const NIGHT = new Date('2026-12-21T23:00:00-05:00');
const MORNING = new Date('2026-12-22T09:00:00-05:00');

afterEach(() => {
  mock.restoreAll();
  mock.timers.reset();
});

test('arrivals: five failures post twice and DM the maintainer once; a success resets', async () => {
  mock.timers.enable({ apis: ['Date'], now: NOON });
  const id = 'a'.repeat(32);
  mock.method(ArrivalsNotion.prototype, 'openRows', async () => [row({ id, partNumber: 'P1' })]);
  mock.method(ArrivalsNotion.prototype, 'listUsers', async () => []);
  let up = false;
  mock.method(globalThis, 'fetch', async () =>
    up ? new Response('x', { headers: { 'content-type': 'image/png' } }) : new Response('down', { status: 500 })
  );

  const posts: any[] = [];
  const client: any = {
    chat: { postMessage: async (m: any) => (posts.push(m), { ts: '9.9' }), getPermalink: async () => ({}) },
    conversations: { replies: async () => ({ messages: [] }) },
    users: { list: async () => ({ members: [] }) },
    auth: { test: async () => ({ bot_id: 'B1', user_id: 'UB' }) },
  };
  const photo = (n: number) => ({
    channel: 'C1',
    ts: `1766336400.00000${n}`,
    user: 'U1',
    files: [{ mimetype: 'image/png', url_private: 'https://x', url_private_download: 'https://x' }],
  });
  const warnings = () => posts.filter((p) => p.channel === 'C1' && /couldn’t process/.test(p.text));
  const alerts = () => posts.filter((p) => p.channel === 'U_MAINTAINER');

  for (let n = 1; n <= 5; n++) await handlePhoto(client, photo(n));
  assert.equal(warnings().length, 2);
  assert.doesNotMatch(warnings()[0].text, /Render/);
  assert.equal(alerts().length, 1);
  assert.match(alerts()[0].text, /HTTP 500/);

  // A pasted order link resolves without the vision model, so this success needs no network.
  up = true;
  await handlePhoto(client, photo(6), { correction: true, text: `https://www.notion.so/${id}` });
  assert.equal(warnings().length, 2);

  up = false;
  await handlePhoto(client, photo(7));
  assert.equal(warnings().length, 3, 'the count started again');
  assert.equal(alerts().length, 1);
});

test('breaker: an overnight alert waits for 9am and is sent once', () => {
  const b = new FailureBreaker();
  b.failed(new Error('one'), NIGHT);
  assert.equal(b.failed(new Error('two'), NIGHT).alert, null);
  assert.equal(b.takeHeld(NIGHT), null);
  assert.equal(b.takeHeld(MORNING), 'two');
  assert.equal(b.takeHeld(MORNING), null);
  assert.equal(b.failed(new Error('three'), MORNING).alert, null);
});

test('breaker: a held alert is dropped if photos recover overnight', () => {
  const b = new FailureBreaker();
  b.failed('x', NIGHT);
  b.failed('x', NIGHT);
  b.succeeded();
  assert.equal(b.takeHeld(MORNING), null);
});

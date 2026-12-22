import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEAL_ACTION_IDS } from '../../dealBlocks.js';
import type { PipelineRow } from '../../types.js';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'secret_test';
const { runReplyDm } = await import('../replyDm.js');

const NOON = new Date('2026-12-21T12:00:00-05:00');
const EMAIL = 'dri@example.com';

function setup() {
  const deal = { id: 'd1', url: 'https://notion.so/d1', company: 'Acme', stage: 'In talks', driUserIds: ['n1'] } as PipelineRow;
  const sent: any[] = [];
  const claims = new Set<string>();
  const state = { pending: true };
  const member = { id: 'U1', name: 'dri', real_name: 'Dri Person', profile: { email: EMAIL } };
  const client: any = {
    chat: { postMessage: async (m: any) => void sent.push(m) },
    users: { list: async () => ({ members: [member] }), lookupByEmail: async () => ({ user: member }) },
  };
  const notion: any = {
    queryReplyPending: async () => (state.pending ? [deal] : []),
    listNotionUsers: async () => [{ id: 'n1', name: 'Dri Person', email: EMAIL }],
    clearReplyPending: async () => void (state.pending = false),
  };
  const claim = async (key: string) => !claims.has(key) && Boolean(claims.add(key));
  return { sent, claims, state, run: (now: Date) => runReplyDm({ client, notion, claim, now }) };
}

test('reply DM: two flags for one deal on one day send one DM, and the second flag stays set', async () => {
  const t = setup();
  await t.run(NOON);
  assert.equal(t.sent.length, 1);
  assert.equal(t.state.pending, false);
  assert.ok(t.claims.has('sponsor-reply d1 2026-12-21'));

  t.state.pending = true; // the sponsor wrote again
  await t.run(new Date('2026-12-21T15:00:00-05:00'));
  assert.equal(t.sent.length, 1);
  assert.equal(t.state.pending, true);

  await t.run(new Date('2026-12-22T09:00:00-05:00'));
  assert.equal(t.sent.length, 2);
  assert.equal(t.state.pending, false);
});

test('reply DM: quiet hours send nothing, spend no claim and leave the flag', async () => {
  const t = setup();
  await t.run(new Date('2026-12-21T01:00:00-05:00'));
  assert.equal(t.sent.length, 0);
  assert.equal(t.claims.size, 0);
  assert.equal(t.state.pending, true);
});

test('reply DM: carries the Followed up button for its recipient', async () => {
  const t = setup();
  await t.run(NOON);
  const button = t.sent[0].blocks.find((b: any) => b.type === 'actions').elements[0];
  assert.equal(button.action_id, DEAL_ACTION_IDS.followedUp);
  assert.deepEqual(JSON.parse(button.value), { d: 'd1', u: 'U1' });
});

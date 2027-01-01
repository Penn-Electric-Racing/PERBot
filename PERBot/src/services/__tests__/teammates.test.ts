import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LoadedIndex } from '../index-store.js';
import { namedIn, teammateHistory } from '../teammates.js';

const roster = ['Samantha Lee', 'Alex Kim', 'Theodora Roe'];

test('names, nicknames and tags find the teammate; ordinary words do not', () => {
  assert.deepEqual(namedIn('rate theo 1-10', roster), ['Theodora Roe']);
  assert.deepEqual(namedIn('is ALEX carrying?', roster), ['Alex Kim']);
  assert.deepEqual(namedIn('Samantha Lee honest thoughts', roster), ['Samantha Lee']);
  assert.deepEqual(namedIn('the car is late', roster), []);
});

test('history has what they said and what was said to them, once, from Slack only', () => {
  const line = 'Alex Kim (2026-11-02): the harness is done, I am labeling the connectors now';
  const loaded = {
    index: {
      pages: [{ id: 's', source: 'slack' }, { id: 'c', source: 'code' }, { id: 'r', source: 'social' }],
      chunks: [
        { pageId: 's', text: `${line}\nSamantha Lee (2026-11-03): @Alex Kim these labels are on the wrong connectors` },
        { pageId: 's', text: line },
        { pageId: 'r', text: 'Alex Kim (2026-11-05): who keeps eating the shop granola bars, show yourself' },
        { pageId: 'c', text: 'Alex Kim (2026-11-04): a comment in code that should not count here' },
      ],
    },
  } as unknown as LoadedIndex;
  const history = teammateHistory(loaded, 'thoughts on alex');
  assert.match(history, /^TEAMMATE Alex Kim: 2 messages/);
  assert.match(history, /wrong connectors/);
  assert.match(history, /granola/);
  assert.doesNotMatch(history, /in code/);
  assert.equal(teammateHistory(loaded, 'hello there'), '');
});

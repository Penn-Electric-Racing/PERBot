import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'test';
const { vectorTop } = await import('../search.js');

test('the shortlist finds the same best chunks as scoring everything, and respects filters', () => {
  const dims = 512;
  const count = 3000;
  let seed = 7;
  const rand = () => ((seed = (seed * 48271) % 2147483647) / 2147483647) * 2 - 1;
  const q = Float32Array.from({ length: dims }, rand);
  const embeddings = new Int8Array(count * dims);
  for (let c = 0; c < count; c++) for (let d = 0; d < dims; d++) embeddings[c * dims + d] = Math.round(60 * (c % 300 === 0 ? 0.6 * q[d]! + 0.4 * rand() : rand()));
  const scales = new Float32Array(count).fill(1 / 60 / 100);
  const allowed = new Uint8Array(count).fill(1);
  allowed[300] = 0;
  const loaded = { embeddings, scales, dims };
  const fast = vectorTop(loaded, q, allowed, 9, 200);
  assert.deepEqual(fast, vectorTop(loaded, q, allowed, 9, Infinity));
  assert.equal(fast.length, 9);
  assert.ok(fast.every((r) => r.idx % 300 === 0 && r.idx !== 300));
});

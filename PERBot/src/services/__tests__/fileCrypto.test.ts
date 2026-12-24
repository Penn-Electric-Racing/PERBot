import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { decryptFile, encryptFile } from '../../utils/fileCrypto.js';

const KEY = 'k'.repeat(64);

test('an encrypted file decrypts to the original, and only with the right key', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perbot-enc-'));
  const at = (n: string) => path.join(dir, n);
  try {
    const text = 'accumulator notes '.repeat(50_000);
    await fs.writeFile(at('a'), text);
    await encryptFile(at('a'), at('b'), KEY);
    const sealed = await fs.readFile(at('b'));
    assert.ok(!sealed.includes('accumulator'));
    await decryptFile(at('b'), at('c'), KEY);
    assert.equal(await fs.readFile(at('c'), 'utf8'), text);
    await assert.rejects(decryptFile(at('b'), at('d'), 'x'.repeat(64)));
    sealed[40]! ^= 1;
    await fs.writeFile(at('b'), sealed);
    await assert.rejects(decryptFile(at('b'), at('d'), KEY));
    await assert.rejects(encryptFile(at('a'), at('b'), 'short'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

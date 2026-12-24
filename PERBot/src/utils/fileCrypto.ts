import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';

/**
 * The search index holds the team's Notion and Drive text, and it travels through a release on a
 * public repo, so it is gzipped and then encrypted (AES-256-GCM).
 * Layout: 8-byte magic, 12-byte IV, ciphertext, 16-byte tag.
 */
const MAGIC = Buffer.from('PERBENC1');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + IV_BYTES;

function keyFrom(secret: string): Buffer {
  if (secret.length < 32) throw new Error('INDEX_ENCRYPTION_KEY must be at least 32 characters (use `openssl rand -hex 32`).');
  return createHash('sha256').update(secret).digest();
}

export async function encryptFile(src: string, dest: string, secret: string): Promise<void> {
  const key = keyFrom(secret);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  await fs.writeFile(dest, Buffer.concat([MAGIC, iv]));
  await pipeline(createReadStream(src), createGzip({ level: 9 }), cipher, createWriteStream(dest, { flags: 'a' }));
  await fs.appendFile(dest, cipher.getAuthTag());
}

/** Rejects on a wrong key or a damaged file; `dest` must then be thrown away. */
export async function decryptFile(src: string, dest: string, secret: string): Promise<void> {
  const key = keyFrom(secret);
  const { size } = await fs.stat(src);
  if (size <= HEADER_BYTES + TAG_BYTES) throw new Error('Encrypted index file is truncated.');
  const handle = await fs.open(src, 'r');
  const header = Buffer.alloc(HEADER_BYTES);
  const tag = Buffer.alloc(TAG_BYTES);
  try {
    await handle.read(header, 0, HEADER_BYTES, 0);
    await handle.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
  } finally {
    await handle.close();
  }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Not an encrypted PERBot index file.');
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(MAGIC.length));
  decipher.setAuthTag(tag);
  await pipeline(
    createReadStream(src, { start: HEADER_BYTES, end: size - TAG_BYTES - 1 }),
    decipher,
    createGunzip(),
    createWriteStream(dest)
  );
}

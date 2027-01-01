import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { config } from '../config.js';
import type { SourceKind } from '../types.js';
import { logger } from '../utils/logger.js';
import { assembleIndex, readIndexFiles, type LoadedIndex } from './index-store.js';

/** The Slack + code index the bot builds and keeps on its own disk (see privateIndexer.ts). */
let loaded: LoadedIndex | null = null;
let kinds = new Set<SourceKind>();
let building = false;

export const privateIndex = (): LoadedIndex | null => loaded;
export const hasSource = (kind: SourceKind): boolean => kinds.has(kind);

export async function loadPrivateIndex(): Promise<void> {
  try {
    const { index, embeddings } = await readIndexFiles(config.private.indexPath, config.private.embeddingsPath);
    loaded = assembleIndex(index, embeddings);
    kinds = new Set(index.pages.map((p) => p.source));
    logger.info(`Private index loaded: ${index.pages.length} documents (${[...kinds].join(', ')}), generated ${index.generatedAt}.`);
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') logger.warn('Private index could not be loaded.', err);
  }
}

function build(): void {
  if (building) return;
  building = true;
  const child = spawn(process.execPath, ['--max-old-space-size=700', '--enable-source-maps', 'dist/privateIndexer.js'], { stdio: 'inherit' });
  const done = async (ok: boolean) => {
    building = false;
    if (ok) await loadPrivateIndex();
  };
  child.on('error', (err) => {
    logger.error('Private index build did not start.', err);
    void done(false);
  });
  child.on('exit', (code) => void done(code === 0));
}

export async function startPrivateIndex(): Promise<void> {
  const { slackChannels, socialChannels, codeRepos, refreshHours, indexPath } = config.private;
  if (!slackChannels.length && !socialChannels.length && !codeRepos.length) return;
  await loadPrivateIndex();
  if (refreshHours <= 0) return;
  const age = await fs.stat(indexPath).then((s) => Date.now() - s.mtimeMs, () => Infinity);
  if (age > refreshHours * 3_600_000) build();
  setInterval(build, refreshHours * 3_600_000).unref();
}

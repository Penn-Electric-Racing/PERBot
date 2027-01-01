import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WebClient } from '@slack/web-api';
import { config } from './config.js';
import { embedTexts } from './services/llm.js';
import { quantize, readIndexFiles, saveIndex } from './services/index-store.js';
import { fetchCodeDocuments, type CodeDocument } from './sources/githubCode.js';
import { fetchSlackDocuments, markSocial, type SlackCache } from './sources/slackHistory.js';
import type { SourceDocument } from './sources/types.js';
import type { ChunkRecord, PageRecord, SearchIndex } from './types.js';
import { buildEmbedText, chunkMarkdown } from './utils/chunk.js';
import { logger } from './utils/logger.js';

/**
 * Builds the Slack + code index on the bot's own server (`npm run index:private`; the bot also runs it
 * on a timer). It stays on that disk: unlike the docs index it is never attached to a GitHub release.
 */
const { private: cfg } = config;

const sha1 = (text: string): string => createHash('sha1').update(text).digest('hex');

async function readSlackCache(): Promise<SlackCache> {
  try {
    return JSON.parse(await fs.readFile(cfg.slackCachePath, 'utf8')) as SlackCache;
  } catch {
    return { threads: {}, names: {} };
  }
}

async function saveSlackCache(cache: SlackCache): Promise<void> {
  await fs.writeFile(`${cfg.slackCachePath}.tmp`, JSON.stringify(cache), { mode: 0o600 });
  await fs.rename(`${cfg.slackCachePath}.tmp`, cfg.slackCachePath);
}

function toPage(doc: SourceDocument): PageRecord {
  const full = [...doc.ancestors, doc.title];
  return {
    id: doc.id, source: doc.source, kind: doc.kind, title: doc.title, url: doc.url, path: full, pathText: full.join(' › '),
    createdTime: doc.createdTime, lastEditedTime: doc.lastEditedTime, revNumber: null,
    docDate: doc.source === 'slack' || doc.source === 'social' ? doc.createdTime.slice(0, 10) : null,
    isHistorical: false, textLength: doc.cleanText.length, inferredBranch: 'unknown', inferredSubsystem: 'unknown', inferredDocType: 'unknown',
  };
}

async function main(): Promise<void> {
  await fs.mkdir(path.dirname(cfg.indexPath), { recursive: true, mode: 0o700 });
  const previous = await readIndexFiles(cfg.indexPath, cfg.embeddingsPath).catch(() => null);

  const slackCache = await readSlackCache();
  const channels = [...cfg.slackChannels, ...cfg.socialChannels];
  const slack = channels.length
    ? await fetchSlackDocuments(new WebClient(config.slack.botToken), channels, cfg.slackDays, slackCache, saveSlackCache)
    : { docs: [], failed: [] };
  const code = cfg.codeRepos.length ? await fetchCodeDocuments(cfg.codeRepos, cfg.codeToken) : { docs: [], failed: [] };

  const pages: PageRecord[] = [];
  const chunks: ChunkRecord[] = [];
  const inputs: string[] = [];
  const add = (page: PageRecord, pieces: Array<{ heading: string | null; text: string }>) => {
    if (!pieces.length) return;
    pages.push(page);
    pieces.forEach((piece, chunkIndex) => {
      const embedText = buildEmbedText(page.title, page.path.slice(0, -1), piece.heading, piece.text);
      chunks.push({ id: `${page.id}:${chunkIndex}`, pageId: page.id, chunkIndex, heading: piece.heading, text: piece.text, hash: sha1(embedText), scale: 0 });
      inputs.push(embedText);
    });
  };
  const sizes = { target: config.app.chunkTargetChars, max: config.app.chunkMaxChars, min: config.app.chunkMinChars };
  for (const doc of markSocial(slack.docs, cfg.socialChannels)) add(toPage(doc), chunkMarkdown(doc.cleanText, sizes));
  for (const doc of code.docs as CodeDocument[]) add(toPage(doc), doc.chunks);

  // A channel or repo that couldn't be read this time keeps its last good copy.
  const keep = new Set([...slack.failed, ...code.failed]);
  if (previous && keep.size) {
    const byPage = new Map<string, ChunkRecord[]>();
    for (const c of previous.index.chunks) byPage.set(c.pageId, [...(byPage.get(c.pageId) ?? []), c]);
    for (const p of previous.index.pages) if (keep.has(p.path[1] ?? '')) add(p, byPage.get(p.id) ?? []);
  }
  if (!chunks.length) {
    logger.warn('Private index: nothing to index; leaving the current one alone.');
    return;
  }

  const dims = config.openai.embeddingDims;
  const reuse = new Map<string, { q: Int8Array; scale: number }>();
  if (previous?.index.embeddingDims === dims && previous.index.embeddingModel === config.openai.embeddingModel) {
    previous.index.chunks.forEach((c, i) => reuse.set(c.hash, { q: previous.embeddings.subarray(i * dims, (i + 1) * dims), scale: c.scale }));
  }
  const todo = chunks.flatMap((c, i) => (reuse.has(c.hash) ? [] : [i]));
  logger.info(`Private index: ${pages.length} documents, ${chunks.length} chunks, ${todo.length} to embed.`);
  const embeddings = new Int8Array(chunks.length * dims);
  const place = (i: number, v: { q: Int8Array; scale: number }) => {
    embeddings.set(v.q, i * dims);
    chunks[i]!.scale = v.scale;
  };
  chunks.forEach((c, i) => {
    const v = reuse.get(c.hash);
    if (v) place(i, v);
  });
  for (let k = 0; k < todo.length; k += 500) {
    const batch = todo.slice(k, k + 500);
    const vectors = await embedTexts(batch.map((i) => inputs[i]!));
    batch.forEach((i, j) => place(i, quantize(vectors[j]!)));
  }

  const index: SearchIndex = {
    version: 3, generatedAt: new Date().toISOString(), currentRev: config.app.currentRev,
    embeddingModel: config.openai.embeddingModel, embeddingDims: dims, pages, chunks,
  };
  await saveIndex(index, embeddings, cfg.indexPath, cfg.embeddingsPath);
  logger.info('Private index saved.');
}

main().catch((err) => {
  logger.error('Private index build failed; the previous one stays in use.', err);
  process.exitCode = 1;
});

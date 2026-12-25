import { createHash } from 'node:crypto';
import { config, hasDrive } from './config.js';
import { NotionService } from './services/notion.js';
import { DriveService, documentLimits } from './sources/drive.js';
import { loadServiceAccountKey, ServiceAccountAuth } from './sources/googleAuth.js';
import type { SourceDocument } from './sources/types.js';
import { downloadBuildInputsFromRelease } from './services/index-downloader.js';
import {
  indexExists,
  loadBuildCache,
  readIndexFiles,
  saveBuildCache,
  quantize,
  saveIndex,
  saveStatus,
} from './services/index-store.js';
import { buildEmbedText, chunkMarkdown } from './utils/chunk.js';
import { extractDocDate, extractRevNumber } from './utils/notionText.js';
import { logger } from './utils/logger.js';
import { embedTexts } from './services/llm.js';
import type {
  BuildCache,
  ChunkRecord,
  InferredBranch,
  InferredDocType,
  InferredSubsystem,
  PageRecord,
  SearchIndex,
} from './types.js';

/**
 * Nightly index build. Incremental by default: the previous release's raw-markdown cache skips
 * the Notion fetch for unchanged pages, and its embeddings are reused for any chunk whose
 * embedded text is byte-identical (matched by sha1). A first run from nothing embeds everything.
 */

function normalize(text: string): string {
  return text.toLowerCase();
}

function inferBranch(pathText: string): InferredBranch {
  const joined = normalize(pathText);
  if (joined.includes('mechanical')) return 'mechanical';
  if (joined.includes('electrical')) return 'electrical';
  if (joined.includes('operations') || joined.includes('sponsorship') || joined.includes('business')) return 'operations';
  if (joined.includes('software') || joined.includes('firmware')) return 'software';
  if (joined.includes('general')) return 'general';
  return 'unknown';
}

function inferSubsystem(pathText: string, head: string): InferredSubsystem {
  const joined = normalize(`${pathText} ${head}`);
  const padded = ` ${joined} `;

  if (joined.includes('accumulator') || joined.includes('tractive system accumulator') || padded.includes(' tsa ')) return 'accumulator';
  if (joined.includes('aero') || joined.includes('composites')) return 'aero';
  if (joined.includes('chassis')) return 'chassis';
  if (joined.includes('drivetrain')) return 'drivetrain';
  if (joined.includes('suspension')) return 'suspension';
  if (joined.includes('vehicle dynamics')) return 'vehicle dynamics';
  if (joined.includes('cooling') || joined.includes('thermal') || joined.includes('radiator')) return 'cooling';
  if (joined.includes('driver interface') || joined.includes('cockpit') || joined.includes('pedal') || joined.includes('steering')) return 'driver interface';
  if (joined.includes('daqdash') || joined.includes('daq-dash') || padded.includes(' daq ')) return 'daqdash';
  if (padded.includes(' pcm ')) return 'pcm';
  if (joined.includes('high voltage') || padded.includes(' hv ')) return 'hv';
  if (joined.includes('low voltage') || padded.includes(' lv ')) return 'lv';

  const branch = inferBranch(pathText);
  if (branch === 'mechanical') return 'general';
  if (branch === 'electrical') return 'electrical';
  if (branch === 'operations') return 'operations';
  if (branch === 'software') return 'software';
  return 'unknown';
}

function inferDocType(title: string, pathText: string, head: string): InferredDocType {
  const t = normalize(title);
  const joined = normalize(`${pathText} ${head}`);

  if (/\b(meeting|minutes|agenda|weekly update|updates?)\b/.test(t) || /\b\d{1,2}\/\d{1,2}\b/.test(t)) return 'meeting_notes';
  if (t === 'home' || t.endsWith(' home') || t.startsWith('home ')) return 'home';
  if (/\b(overview|intro|introduction|wiki|guide|readme|summary|how[- ]to|tutorial)\b/.test(t)) return 'overview';
  if (/\b(bom|bill of materials)\b/.test(t)) return 'bom';
  if (/\b(testing log|test log|testing logs)\b/.test(t)) return 'testing_logs';
  if (/\b(q&a|qa|questions|faq)\b/.test(t)) return 'qa';
  if (/\b(spec|specification|requirements)\b/.test(t)) return 'spec';
  if (/\b(design|architecture|packaging|cad|documentation|schematic)\b/.test(joined)) return 'design';
  if (joined.includes('general')) return 'general';
  return 'unknown';
}

/**
 * "Historical" = older than last season. The current REV is in progress for most of the year, so
 * last season's docs are usually the most complete write-up of anything that carried over and
 * must not be penalized; REV(n-2) and older are.
 */
function isHistorical(pathText: string, revNumber: number | null, currentRev: number | null): boolean {
  if (currentRev !== null && revNumber !== null && revNumber < currentRev - 1) return true;
  return /\b(archive|archived|historical|legacy|old season|deprecated|old)\b/i.test(pathText);
}

function sha1(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

function toPageRecord(doc: SourceDocument, currentRev: number | null): PageRecord {
  const path = [...doc.ancestors, doc.title];
  const pathText = path.join(' › ');
  const head = doc.cleanText.slice(0, 500);
  const revNumber = extractRevNumber(doc.title, pathText, head);
  return {
    id: doc.id,
    source: doc.source,
    kind: doc.kind,
    title: doc.title,
    url: doc.url,
    path,
    pathText,
    createdTime: doc.createdTime,
    lastEditedTime: doc.lastEditedTime,
    revNumber,
    docDate: extractDocDate(doc.title),
    isHistorical: isHistorical(pathText, revNumber, currentRev),
    textLength: doc.cleanText.length,
    inferredBranch: inferBranch(pathText),
    inferredSubsystem: inferSubsystem(pathText, head),
    inferredDocType: inferDocType(doc.title, pathText, head),
  };
}

/** Google Shared Drive documents, or none when the service account isn't configured or fails. */
async function buildDriveDocuments(cache: BuildCache): Promise<{ docs: SourceDocument[]; cache: BuildCache['drive'] }> {
  if (!hasDrive()) {
    logger.info('Google Drive source not configured (GDRIVE_SERVICE_ACCOUNT_JSON unset); Notion only.');
    return { docs: [], cache: cache.drive };
  }
  try {
    const key = await loadServiceAccountKey({ json: config.gdrive.serviceAccountJson, file: config.gdrive.serviceAccountFile });
    if (!key) return { docs: [], cache: cache.drive };
    const auth = new ServiceAccountAuth(key, ['https://www.googleapis.com/auth/drive.readonly']);
    logger.info(`Google Drive source: indexing as ${auth.email}.`);
    return await new DriveService(auth).buildDocuments(cache, async (partial) => {
      await saveBuildCache({ ...cache, drive: partial });
    });
  } catch (err) {
    // A Drive outage must not take the Notion index down with it; keep last night's Drive text.
    logger.error('Google Drive indexing failed; continuing with Notion only.', err);
    return { docs: [], cache: cache.drive };
  }
}

type StoredVector = { q: Int8Array; scale: number };

async function loadPreviousEmbeddings(): Promise<Map<string, StoredVector>> {
  const reuse = new Map<string, StoredVector>();
  if (!config.app.indexIncremental) return reuse;
  // On Render the bot has index + embeddings but never the build cache; fetch whatever is missing.
  await downloadBuildInputsFromRelease();
  if (!(await indexExists())) return reuse;
  try {
    const { index, embeddings } = await readIndexFiles();
    if (index.embeddingModel !== config.openai.embeddingModel || index.embeddingDims !== config.openai.embeddingDims) {
      logger.info(
        `Previous index used ${index.embeddingModel}@${index.embeddingDims}; re-embedding everything with ${config.openai.embeddingModel}@${config.openai.embeddingDims}.`
      );
      return reuse;
    }
    const dims = index.embeddingDims;
    for (let i = 0; i < index.chunks.length; i++) {
      const chunk = index.chunks[i]!;
      reuse.set(chunk.hash, { q: embeddings.subarray(i * dims, (i + 1) * dims), scale: chunk.scale });
    }
    logger.info(`Loaded ${reuse.size} previous embeddings for reuse.`);
  } catch (err) {
    logger.warn('Previous index unreadable; re-embedding everything.', err);
  }
  return reuse;
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  logger.info('Starting PERBot Notion indexing job...');
  await saveStatus({ state: 'indexing', phase: 'discovering', startedAt });

  const previous = await loadPreviousEmbeddings();
  const cache = config.app.indexIncremental ? await loadBuildCache() : { version: 1 as const, pages: {} };

  const notion = new NotionService();
  await saveStatus({ state: 'indexing', phase: 'building_pages', startedAt });
  const { docs: notionDocs, cache: pagesCache } = await notion.buildIndexableDocuments(cache);
  const { docs: driveDocs, cache: driveCache } = await buildDriveDocuments(cache);
  const docs = [...notionDocs, ...driveDocs];
  await saveBuildCache({ version: 1, pages: pagesCache, ...(driveCache ? { drive: driveCache } : {}) });

  await saveStatus({ state: 'indexing', phase: 'chunking', startedAt, totalPages: docs.length });
  const currentRevNumber = Number(config.app.currentRev.replace(/\D/g, '')) || null;
  const pages: PageRecord[] = [];
  const chunks: ChunkRecord[] = [];
  const embedInputs: string[] = [];

  for (const doc of docs) {
    const page = toPageRecord(doc, currentRevNumber);
    const pieces = chunkMarkdown(doc.cleanText, {
      target: config.app.chunkTargetChars,
      max: config.app.chunkMaxChars,
      min: config.app.chunkMinChars,
    });
    if (pieces.length === 0) continue;
    // Cap chunks per document so one 200-page datasheet can't dominate the index or the memory budget.
    const cap =
      doc.source !== 'drive'
        ? config.app.maxChunksPerDoc
        : doc.kind === 'record'
          ? config.gdrive.recordMaxChunks
          : doc.ancestors.some((a) => /datasheet/i.test(a))
            ? config.gdrive.datasheetMaxChunks
            : documentLimits(doc.title, doc.lastEditedTime).chunks;
    if (pieces.length > cap) pieces.length = cap;
    pages.push(page);
    pieces.forEach((piece, chunkIndex) => {
      const embedText = buildEmbedText(page.title, doc.ancestors, piece.heading, piece.text);
      chunks.push({
        id: `${page.id}:${chunkIndex}`,
        pageId: page.id,
        chunkIndex,
        heading: piece.heading,
        text: piece.text,
        hash: sha1(embedText),
        scale: 0,
      });
      embedInputs.push(embedText);
    });
  }
  logger.info(`Prepared ${chunks.length} chunks from ${pages.length} pages.`);

  // Reuse what we can, embed the rest.
  const dims = previous.size ? previous.values().next().value!.q.length : 0;
  const toEmbed: number[] = [];
  const vectors: Array<StoredVector | null> = chunks.map((c) => previous.get(c.hash) ?? null);
  vectors.forEach((v, i) => {
    if (!v) toEmbed.push(i);
  });
  const reused = chunks.length - toEmbed.length;
  logger.info(`Reusing ${reused} embeddings; embedding ${toEmbed.length} new chunks.`);
  await saveStatus({
    state: 'indexing',
    phase: 'embedding',
    startedAt,
    totalPages: pages.length,
    totalChunks: chunks.length,
    reusedEmbeddings: reused,
    totalChunkBatches: Math.ceil(toEmbed.length / 100),
    embeddedChunkBatches: 0,
  });

  const fresh = await embedTexts(
    toEmbed.map((i) => embedInputs[i]!),
    (done, total) => {
      logger.info(`Embedded batch ${done} / ${total}`);
      if (done % 10 !== 0 && done !== total) return;
      saveStatus({
        state: 'indexing',
        phase: 'embedding',
        startedAt,
        totalPages: pages.length,
        totalChunks: chunks.length,
        reusedEmbeddings: reused,
        totalChunkBatches: total,
        embeddedChunkBatches: done,
      }).catch((err) => logger.warn('Could not write index status.', err));
    }
  );
  toEmbed.forEach((chunkIdx, k) => {
    vectors[chunkIdx] = quantize(fresh[k]!);
  });

  const finalDims = dims || (vectors.find(Boolean)?.q.length ?? 0);
  if (!finalDims) throw new Error('No embeddings produced.');
  const embeddings = new Int8Array(chunks.length * finalDims);
  vectors.forEach((v, i) => {
    if (!v || v.q.length !== finalDims) throw new Error(`Chunk ${i} has no embedding of the expected size.`);
    embeddings.set(v.q, i * finalDims);
    chunks[i]!.scale = v.scale;
  });

  await saveStatus({ state: 'indexing', phase: 'saving', startedAt, totalPages: pages.length, totalChunks: chunks.length });
  const index: SearchIndex = {
    version: 3,
    generatedAt: new Date().toISOString(),
    currentRev: config.app.currentRev,
    embeddingModel: config.openai.embeddingModel,
    embeddingDims: finalDims,
    pages,
    chunks,
  };
  await saveIndex(index, embeddings);
  await saveStatus({
    state: 'ready',
    phase: 'complete',
    startedAt,
    completedAt: new Date().toISOString(),
    generatedAt: index.generatedAt,
    indexedPages: pages.length,
    indexedChunks: chunks.length,
    reusedEmbeddings: reused,
  });
  logger.info(`Saved PERBot index (${pages.length} pages, ${chunks.length} chunks) to ${config.app.indexPath}`);
}

main().catch(async (error) => {
  logger.error('Indexing failed.', error);
  await saveStatus({ state: 'error', phase: 'error', failedAt: new Date().toISOString(), lastError: String((error as Error)?.stack ?? error) });
  process.exitCode = 1;
});

import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { nowET } from '../utils/schedule.js';
import { diffSnapshots, snapshotOf, type Change } from './diff.js';
import { buildBlocks, pageUrl, readPage, replacePage, stateBlock } from './page.js';
import { addToLog, contentHash, type MapState } from './state.js';
import { fetchTimeline, makeNotion } from './timeline.js';

/**
 * Redraws the dependency-map page in Notion from the REV12 Master Timeline.
 *
 * Runs daily from GitHub Actions and on demand from `/map refresh`. It posts nothing to
 * Slack: the page is the output, and the Wednesday meeting notes pick up the "what
 * changed" lines from it (see digest.ts).
 *
 * Idempotency: the job compares what it would draw with what it drew last time (a hash
 * kept in the page's state block). Same content ⇒ it writes nothing, so any number of
 * extra cron fires are no-ops, and a change is logged once however often the job runs.
 * No Job Log claim on purpose — a claim would turn one failed run into a skipped day.
 */

export interface RefreshResult {
  rows: number;
  changes: Change[];
  rewritten: boolean;
  /** True when there was no earlier state to compare with (nothing is reported as changed). */
  firstRun: boolean;
  pageUrl: string;
}

let running: Promise<RefreshResult> | null = null;

/** One redraw at a time within this process (cron and `/map refresh` share this). */
export function refreshDepMap(options: { dryRun?: boolean } = {}): Promise<RefreshResult> {
  if (!running) running = redraw(options).finally(() => { running = null; });
  return running;
}

async function redraw({ dryRun = false }: { dryRun?: boolean }): Promise<RefreshResult> {
  const pageId = config.depMap.pageId;
  if (!pageId) throw new Error('Dep map: DEP_MAP_PAGE_ID is not set, so there is no page to draw on.');
  const client = makeNotion();

  const rows = await fetchTimeline(client);
  if (rows.length === 0) {
    throw new Error('Dep map: the Master Timeline returned no rows. Check that the database is shared with the PERBot integration.');
  }
  const { state: previous, blocks: oldBlocks } = await readPage(client, pageId);
  if (previous && rows.length < Object.keys(previous.rows).length / 2) {
    throw new Error(`Dep map: read ${rows.length} rows but the last run had ${Object.keys(previous.rows).length}. That looks like a partial read, so nothing was changed.`);
  }

  const today = nowET().dateIso;
  const snapshot = snapshotOf(rows);
  const changes = previous ? diffSnapshots(previous.rows, snapshot) : [];
  const log = addToLog(previous?.log ?? [], changes, today);
  const blocks = buildBlocks(rows, log, today);
  const hash = contentHash(blocks);
  const result: RefreshResult = { rows: rows.length, changes, rewritten: false, firstRun: !previous, pageUrl: pageUrl(pageId) };

  if (previous && previous.hash === hash && changes.length === 0) {
    logger.info(`Dep map: ${rows.length} rows read, nothing changed since ${previous.at}. Page left as it is.`);
    return result;
  }
  for (const change of changes) logger.info(`Dep map change: ${change.text}`);
  if (dryRun) {
    logger.info(`Dep map (dry run): would redraw ${blocks.length} blocks with ${changes.length} change(s).`);
    return result;
  }
  const state: MapState = { v: 1, at: new Date().toISOString(), hash, rows: snapshot, log };
  await replacePage(client, pageId, oldBlocks, [...blocks, stateBlock(state)]);
  logger.info(`Dep map: redrew ${result.pageUrl} from ${rows.length} rows, ${changes.length} change(s)${previous ? '' : ' (first run: baseline only)'}.`);
  return { ...result, rewritten: true };
}

export async function runDepMapJob(force = process.env.FORCE_DEP_MAP?.toLowerCase() === 'true'): Promise<void> {
  // Late-tolerant gate: any fire from 6am ET on does the work; before that it waits for the next one.
  if (!force && nowET().hour < 6) {
    logger.info('Dep map: before 6:00 ET and not forced. Skipping.');
    return;
  }
  await refreshDepMap({ dryRun: process.env.DEP_MAP_DRY_RUN?.toLowerCase() === 'true' });
}

// Entrypoint when run directly (GitHub Actions).
const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  runDepMapJob().catch((err) => {
    logger.error('Dep map job failed.', err);
    process.exitCode = 1;
  });
}

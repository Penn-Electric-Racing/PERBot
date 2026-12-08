import { config } from '../config.js';
import { nowET } from '../utils/schedule.js';
import { shortDate } from './graph.js';
import { pageUrl, readPage } from './page.js';
import { entriesSince, isoDaysAgo, type MapState } from './state.js';
import { makeNotion } from './timeline.js';

/**
 * "What changed on the timeline" for the existing Wednesday meeting notes. This adds no
 * message of its own: it only hands lines to a digest that already goes out.
 */

export interface TimelineDigest {
  lines: string[];
  /** All changes in the window; `lines` is capped. */
  total: number;
  pageUrl: string;
}

/** The state the job last saved, or null if the page has never been drawn. */
export async function readMapState(): Promise<MapState | null> {
  if (!config.depMap.pageId) return null;
  return (await readPage(makeNotion(), config.depMap.pageId)).state;
}

export function digestFrom(state: MapState | null, todayIso: string, days = 7, max = 12): TimelineDigest | null {
  if (!state) return null;
  const recent = entriesSince(state.log, isoDaysAgo(todayIso, days));
  if (recent.length === 0) return null;
  return {
    lines: recent.slice(0, max).map((entry) => `${shortDate(entry.d)} · ${entry.text}`),
    total: recent.length,
    pageUrl: pageUrl(config.depMap.pageId),
  };
}

/** Changes first seen in the last `days` days, or null when there are none (silence is valid). */
export async function timelineDigest(days = 7): Promise<TimelineDigest | null> {
  return digestFrom(await readMapState(), nowET().dateIso, days);
}

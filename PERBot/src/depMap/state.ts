import { createHash } from 'node:crypto';
import type { Change, Snapshot } from './diff.js';

/**
 * What the job remembers between runs. It lives in a code block at the bottom of the page
 * the job draws, so there is nothing else to host and the page carries its own history.
 */

export const STATE_MARKER = 'PERBOT_DEP_MAP_STATE_V1';
export const STATE_TOGGLE_TITLE = 'PERBot state (do not edit)';

export interface LogEntry {
  /** ET date the change was first seen, YYYY-MM-DD. */
  d: string;
  team: string;
  text: string;
}

export interface MapState {
  v: 1;
  /** When the page was last redrawn (ISO timestamp). */
  at: string;
  /** Hash of the drawn content; an unchanged hash means there is nothing to redraw. */
  hash: string;
  rows: Snapshot;
  log: LogEntry[];
}

export function serializeState(state: MapState): string {
  return `${STATE_MARKER}\n${JSON.stringify(state)}`;
}

export function parseState(text: string): MapState | null {
  const at = text.indexOf(STATE_MARKER);
  if (at < 0) return null;
  try {
    const state = JSON.parse(text.slice(at + STATE_MARKER.length)) as MapState;
    if (state?.v !== 1 || typeof state.rows !== 'object' || !Array.isArray(state.log)) return null;
    return state;
  } catch {
    return null;
  }
}

/** YYYY-MM-DD `days` before `todayIso`. */
export function isoDaysAgo(todayIso: string, days: number): string {
  return new Date(Date.parse(`${todayIso}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
}

/** Append today's changes and drop entries older than `keepDays`. */
export function addToLog(log: LogEntry[], changes: Change[], todayIso: string, keepDays = 35): LogEntry[] {
  const cutoff = isoDaysAgo(todayIso, keepDays);
  const fresh = changes.map((c) => ({ d: todayIso, team: c.team, text: c.text }));
  return [...log, ...fresh].filter((entry) => entry.d >= cutoff);
}

/** Entries first seen on or after `sinceIso`, newest first. */
export function entriesSince(log: LogEntry[], sinceIso: string): LogEntry[] {
  return log.filter((entry) => entry.d >= sinceIso).sort((a, b) => b.d.localeCompare(a.d) || a.team.localeCompare(b.team) || a.text.localeCompare(b.text));
}

export function contentHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

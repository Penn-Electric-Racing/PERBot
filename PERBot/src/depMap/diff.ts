import { dateLabel, daysBetween, lastDay } from './graph.js';
import type { Status, TimelineRow } from './timeline.js';

/**
 * "What changed" between two reads of the timeline. The job keeps the previous read in a
 * state block on the generated page, so a change shows up exactly once however many times
 * the job runs.
 */

export interface SnapRow {
  n: string;
  s: string | null;
  e: string | null;
  st: Status;
  t: string;
  u: string;
  c: boolean;
  b: string[];
}
export type Snapshot = Record<string, SnapRow>;

export interface Change {
  id: string;
  team: string;
  text: string;
}

export function snapshotOf(rows: TimelineRow[]): Snapshot {
  const snap: Snapshot = {};
  for (const r of rows) snap[r.id] = { n: r.name, s: r.start, e: r.end, st: r.status, t: r.team, u: r.subsystem, c: r.critical, b: [...r.blockedBy].sort() };
  return snap;
}

/** Snapshot rows back in the shape the diagram code reads. */
export function rowsOf(snap: Snapshot): TimelineRow[] {
  return Object.entries(snap).map(([id, r]) => ({
    id, name: r.n, status: r.st, type: '', team: r.t, subsystem: r.u ?? '', start: r.s, end: r.e, critical: r.c === true, blockedBy: r.b ?? [],
  }));
}

const dates = (r: SnapRow): string => dateLabel({ start: r.s, end: r.e });

function dateChange(before: SnapRow, after: SnapRow): string | null {
  if (before.s === after.s && before.e === after.e) return null;
  const from = lastDay({ start: before.s, end: before.e });
  const to = lastDay({ start: after.s, end: after.e });
  let shift = '';
  if (from && to && from !== to) {
    const n = daysBetween(from, to);
    shift = ` (${Math.abs(n)} day${Math.abs(n) === 1 ? '' : 's'} ${n > 0 ? 'later' : 'earlier'})`;
  }
  return `${dates(before)} → ${dates(after)}${shift}`;
}

export function diffSnapshots(prev: Snapshot, next: Snapshot): Change[] {
  const changes: Change[] = [];
  const name = (id: string): string => next[id]?.n ?? prev[id]?.n ?? 'a removed row';
  for (const [id, after] of Object.entries(next)) {
    const before = prev[id];
    if (!before) {
      changes.push({ id, team: after.t, text: `Added: ${after.n} (${dates(after)})` });
      continue;
    }
    const parts: string[] = [];
    if (before.st !== after.st) parts.push(`${before.st} → ${after.st}`);
    const moved = dateChange(before, after);
    if (moved) parts.push(moved);
    const added = after.b.filter((b) => !before.b.includes(b)).map(name);
    const dropped = before.b.filter((b) => !after.b.includes(b)).map(name);
    if (added.length) parts.push(`now also waits on ${added.join(', ')}`);
    if (dropped.length) parts.push(`no longer waits on ${dropped.join(', ')}`);
    if (before.n !== after.n) parts.push(`renamed from "${before.n}"`);
    if (parts.length) changes.push({ id, team: after.t, text: `${after.n}: ${parts.join('; ')}` });
  }
  for (const [id, before] of Object.entries(prev)) {
    if (!next[id]) changes.push({ id, team: before.t, text: `Removed: ${before.n}` });
  }
  return changes.sort((a, b) => a.team.localeCompare(b.team) || a.text.localeCompare(b.text));
}

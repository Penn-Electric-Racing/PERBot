import type { TimelineRow } from './timeline.js';

/** Pure helpers over timeline rows: dates, lookups, and the chain that sets the end date. */

export const isOpen = (row: Pick<TimelineRow, 'status'>): boolean => row.status !== 'Done';

/** Last day of a row (its end, or its single date). */
export const lastDay = (row: Pick<TimelineRow, 'start' | 'end'>): string | null => row.end ?? row.start;

/** "2027-02-01" → "2/1". */
export function shortDate(iso: string | null): string {
  if (!iso) return '';
  const [, m, d] = iso.split('-');
  return `${Number(m)}/${Number(d)}`;
}

/** "2/1–2/7", "3/26", or "no date". */
export function dateLabel(row: Pick<TimelineRow, 'start' | 'end'>): string {
  if (!row.start) return 'no date';
  return row.end ? `${shortDate(row.start)}–${shortDate(row.end)}` : shortDate(row.start);
}

/** Whole days from `a` to `b` (both YYYY-MM-DD). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export function byId<T extends { id: string }>(rows: T[]): Map<string, T> {
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * The chain that sets the finish: start at the last-ending open row that nothing else
 * waits on (the competition), then keep stepping back to whichever open blocker finishes
 * last. Returned oldest first. This is the same walk a person does to find a critical
 * path by hand; it needs no extra field in Notion.
 */
export function drivingChain(rows: TimelineRow[]): TimelineRow[] {
  const index = byId(rows);
  const waitedOn = new Set(rows.flatMap((r) => r.blockedBy));
  const dated = rows.filter((r) => isOpen(r) && r.start);
  const later = (a: TimelineRow, b: TimelineRow): number =>
    lastDay(b)!.localeCompare(lastDay(a)!) || Number(b.critical) - Number(a.critical) || a.name.localeCompare(b.name);

  let current = dated.filter((r) => !waitedOn.has(r.id)).sort(later)[0];
  const chain: TimelineRow[] = [];
  const seen = new Set<string>();
  while (current && !seen.has(current.id)) {
    chain.unshift(current);
    seen.add(current.id);
    current = current.blockedBy
      .map((id) => index.get(id))
      .filter((r): r is TimelineRow => !!r && isOpen(r) && !!r.start && !seen.has(r.id))
      .sort(later)[0];
  }
  return chain;
}

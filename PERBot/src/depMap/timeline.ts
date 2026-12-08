import { Client } from '@notionhq/client';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

/**
 * Reads the REV12 Master Timeline (Notion data source) into plain rows. Everything the
 * dependency map draws comes from here — nobody edits a diagram by hand.
 */

export type Status = 'Not started' | 'In progress' | 'Done';

export interface TimelineRow {
  /** Notion page id, 32 hex chars, no dashes. */
  id: string;
  name: string;
  status: Status;
  type: string;
  /** Mechanical / Electrical / Cross-team. */
  team: string;
  subsystem: string;
  /** YYYY-MM-DD or null. `end` is null for single-date rows. */
  start: string | null;
  end: string | null;
  critical: boolean;
  /** Ids of the rows this one waits on. */
  blockedBy: string[];
}

export function makeNotion(): Client {
  return new Client({ auth: config.notion.token, notionVersion: config.notion.apiVersion });
}

export const bareId = (id: string): string => id.replace(/-/g, '').toLowerCase();

const STATUSES: Status[] = ['Not started', 'In progress', 'Done'];
const day = (value: unknown): string | null => (typeof value === 'string' && /^\d{4}-\d\d-\d\d/.test(value) ? value.slice(0, 10) : null);
const optionName = (prop: any): string => prop?.select?.name ?? prop?.status?.name ?? '';

/** One Notion page → one row. Returns null for anything that isn't a usable timeline row. */
export function parseTimelineRow(page: any): TimelineRow | null {
  const props = page?.properties;
  if (!page?.id || !props) return null;
  const name = (props.Name?.title ?? []).map((t: any) => t.plain_text ?? '').join('').trim();
  if (!name) return null;
  const status = optionName(props.Status) as Status;
  const start = day(props.Dates?.date?.start);
  const end = day(props.Dates?.date?.end);
  if (props['Blocked by']?.has_more) {
    logger.warn(`Dep map: "${name}" has more than 25 blockers; only the first 25 are drawn.`);
  }
  return {
    id: bareId(page.id),
    name,
    status: STATUSES.includes(status) ? status : 'Not started',
    type: optionName(props.Type),
    team: optionName(props.Subteam),
    subsystem: optionName(props.Subsystem),
    start,
    end: start && end && end > start ? end : null,
    critical: props['Critical path']?.checkbox === true,
    blockedBy: (props['Blocked by']?.relation ?? []).map((r: any) => bareId(r.id)),
  };
}

/** Every row of the Master Timeline (paginated). */
export async function fetchTimeline(client: Client = makeNotion()): Promise<TimelineRow[]> {
  const rows: TimelineRow[] = [];
  let cursor: string | undefined;
  do {
    const response: any = await client.dataSources.query({
      data_source_id: config.depMap.timelineDataSourceId,
      page_size: 100,
      start_cursor: cursor,
    });
    for (const page of response.results ?? []) {
      const row = parseTimelineRow(page);
      if (row) rows.push(row);
    }
    cursor = response.has_more ? response.next_cursor ?? undefined : undefined;
  } while (cursor);
  return rows;
}

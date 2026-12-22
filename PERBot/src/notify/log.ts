import { Client } from '@notionhq/client';
import { config } from '../config.js';

/** PERBot Message Log: one row per proactive message, held and dropped ones included. */

export type Outcome = 'Sent' | 'Held' | 'Dropped' | 'Failed';
export type HoldReason = 'Quiet hours' | 'Budget' | 'Paused' | 'Muted' | 'Duplicate';
export type Feedback = 'Useful' | 'Not useful';

export interface LogRow {
  id: string;
  /** `<type> <subject> <recipient> <ET date>` */
  key: string;
  type: string;
  /** Slack user ID, or channel ID for a channel post. */
  recipient: string;
  /** Set only on shadow copies: who it would have gone to. */
  intendedRecipient: string;
  channel: string;
  ts: string;
  sentAt: string | null;
  outcome: Outcome;
  holdReason: HoldReason | null;
  summary: string;
  actedAt: string | null;
  action: string;
  feedback: Feedback | null;
  bundledAt: string | null;
}

export interface MessageLog {
  /** False when no data source is configured: nothing is logged and history checks are skipped. */
  readonly enabled: boolean;
  create(row: Omit<LogRow, 'id'>): Promise<string>;
  update(id: string, patch: Partial<LogRow>): Promise<void>;
  get(id: string): Promise<LogRow | null>;
  /** Sent rows whose key starts with `keyPrefix`, sent at or after `since`. */
  sentByKey(keyPrefix: string, since: Date): Promise<LogRow[]>;
  sentTo(recipient: string, since: Date): Promise<LogRow[]>;
  /** Held rows never shown in a Sunday digest, oldest first. */
  heldUnbundled(): Promise<LogRow[]>;
  createdBetween(start: Date, end: Date): Promise<LogRow[]>;
  byMessage(channel: string, ts: string): Promise<LogRow | null>;
}

const PROPS: Record<keyof Omit<LogRow, 'id'>, { name: string; kind: 'title' | 'text' | 'date' | 'select' }> = {
  key: { name: 'Key', kind: 'title' },
  type: { name: 'Type', kind: 'text' },
  recipient: { name: 'Recipient', kind: 'text' },
  intendedRecipient: { name: 'Intended recipient', kind: 'text' },
  channel: { name: 'Channel', kind: 'text' },
  ts: { name: 'Slack timestamp', kind: 'text' },
  sentAt: { name: 'Sent at', kind: 'date' },
  outcome: { name: 'Outcome', kind: 'select' },
  holdReason: { name: 'Hold reason', kind: 'select' },
  summary: { name: 'Summary', kind: 'text' },
  actedAt: { name: 'Acted at', kind: 'date' },
  action: { name: 'Action', kind: 'text' },
  feedback: { name: 'Feedback', kind: 'select' },
  bundledAt: { name: 'Bundled at', kind: 'date' },
};

const text = (s: string) => (s ? [{ text: { content: s.slice(0, 1900) } }] : []);

export function toProperties(row: Partial<LogRow>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [field, { name, kind }] of Object.entries(PROPS)) {
    const value = row[field as keyof LogRow];
    if (value === undefined) continue;
    if (kind === 'title') out[name] = { title: text(value ?? '') };
    else if (kind === 'text') out[name] = { rich_text: text(value ?? '') };
    else if (kind === 'date') out[name] = { date: value ? { start: value } : null };
    else out[name] = { select: value ? { name: value } : null };
  }
  return out;
}

export function parseRow(page: any): LogRow {
  const row: Record<string, any> = { id: page.id };
  for (const [field, { name, kind }] of Object.entries(PROPS)) {
    const p = page?.properties?.[name];
    if (kind === 'title' || kind === 'text') row[field] = (p?.title ?? p?.rich_text ?? []).map((t: any) => t?.plain_text ?? '').join('');
    else if (kind === 'date') row[field] = p?.date?.start ?? null;
    else row[field] = p?.select?.name ?? null;
  }
  return row as LogRow;
}

const SENT = { property: 'Outcome', select: { equals: 'Sent' } };
const sentSince = (since: Date) => ({ property: 'Sent at', date: { on_or_after: since.toISOString() } });
const textIs = (property: string, equals: string) => ({ property, rich_text: { equals } });

export class NotionMessageLog implements MessageLog {
  private client = new Client({ auth: config.notion.token, notionVersion: config.notion.apiVersion });
  private dsId = config.notify.messageLogDataSourceId;

  get enabled(): boolean {
    return Boolean(this.dsId && config.notify.messageTypesDataSourceId);
  }

  async create(row: Omit<LogRow, 'id'>): Promise<string> {
    const page: any = await this.client.pages.create({
      parent: { type: 'data_source_id', data_source_id: this.dsId },
      properties: toProperties(row) as any,
    });
    return page.id;
  }

  async update(id: string, patch: Partial<LogRow>): Promise<void> {
    await this.client.pages.update({ page_id: id, properties: toProperties(patch) as any });
  }

  async get(id: string): Promise<LogRow | null> {
    return parseRow(await this.client.pages.retrieve({ page_id: id }));
  }

  sentByKey(keyPrefix: string, since: Date): Promise<LogRow[]> {
    return this.query({ and: [{ property: 'Key', title: { starts_with: keyPrefix } }, SENT, sentSince(since)] });
  }

  sentTo(recipient: string, since: Date): Promise<LogRow[]> {
    return this.query({ and: [textIs('Recipient', recipient), SENT, sentSince(since)] });
  }

  heldUnbundled(): Promise<LogRow[]> {
    return this.query({
      and: [
        { property: 'Outcome', select: { equals: 'Held' } },
        { property: 'Bundled at', date: { is_empty: true } },
      ],
    });
  }

  createdBetween(start: Date, end: Date): Promise<LogRow[]> {
    return this.query({
      and: [
        { timestamp: 'created_time', created_time: { on_or_after: start.toISOString() } },
        { timestamp: 'created_time', created_time: { before: end.toISOString() } },
      ],
    });
  }

  async byMessage(channel: string, ts: string): Promise<LogRow | null> {
    return (await this.query({ and: [textIs('Channel', channel), textIs('Slack timestamp', ts)] }))[0] ?? null;
  }

  private async query(filter: any): Promise<LogRow[]> {
    if (!this.dsId) return [];
    const rows: LogRow[] = [];
    let cursor: string | undefined;
    do {
      const res: any = await this.client.dataSources.query({
        data_source_id: this.dsId,
        filter,
        sorts: [{ timestamp: 'created_time', direction: 'ascending' }],
        start_cursor: cursor,
        page_size: 100,
      });
      rows.push(...(res.results ?? []).map(parseRow));
      cursor = res.has_more ? res.next_cursor ?? undefined : undefined;
    } while (cursor);
    return rows;
  }
}

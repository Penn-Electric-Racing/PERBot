import { Client } from '@notionhq/client';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

/**
 * PERBot Message Types: what each proactive message is, and whether it's on. The Notion data
 * source is where people switch a type to Shadow or Muted; SEED_TYPES is what `notify:setup`
 * creates, and the fallback when Notion isn't configured or can't be read.
 */

export type MessageClass = 'Event' | 'Reminder';
export type TypeStatus = 'Live' | 'Shadow' | 'Muted';

export interface MessageType {
  key: string;
  class: MessageClass;
  status: TypeStatus;
  cooldownHours: number;
  actedSignal: 'Button' | 'None';
  /** The registry row; absent for a fallback. */
  id?: string;
  editedAt?: string;
}

const seed = (key: string, cls: MessageClass, cooldownHours: number, actedSignal: MessageType['actedSignal']): MessageType => ({
  key,
  class: cls,
  status: 'Live',
  cooldownHours,
  actedSignal,
});

export const SEED_TYPES: MessageType[] = [
  seed('sponsor.reply', 'Event', 24, 'Button'),
  seed('sponsor.win', 'Event', 0, 'None'),
  // Sent by the PER-Purchasing price listener with PERBot's token, so it doesn't pass the gate.
  seed('price.flag', 'Event', 0, 'Button'),
  seed('arrivals.arrived', 'Event', 0, 'None'),
  // Answered on the card in #packages, not on the DM, so there's no signal to read here.
  seed('arrivals.unconfirmed', 'Event', 0, 'None'),
  seed('ops.assigned', 'Event', 0, 'Button'),
  seed('sponsor.stale', 'Reminder', 144, 'Button'),
  seed('sponsor.weekly_digest', 'Reminder', 144, 'None'),
  seed('sponsor.quota_audit', 'Reminder', 144, 'None'),
  seed('ops.tasks_digest', 'Reminder', 144, 'Button'),
  seed('maintainer.failure', 'Event', 0, 'None'),
  seed('maintainer.scorecard', 'Reminder', 144, 'None'),
];

/**
 * Reminders that neither count against the weekly budget nor are held by it: the Sunday digest
 * (it carries the held ones) and what goes only to the maintainer.
 */
export function budgetExempt(key: string): boolean {
  return key.startsWith('maintainer.') || key === 'ops.tasks_digest' || key === 'sponsor.quota_audit';
}

export interface Registry {
  get(key: string): Promise<MessageType>;
  all(): Promise<MessageType[]>;
  mute(type: MessageType): Promise<void>;
}

export function parseType(page: any): MessageType {
  const p = page?.properties ?? {};
  const status = p.Status?.select?.name;
  return {
    id: page.id,
    editedAt: page.last_edited_time,
    key: (p.Type?.title ?? []).map((t: any) => t?.plain_text ?? '').join('').trim(),
    class: p.Class?.select?.name === 'Reminder' ? 'Reminder' : 'Event',
    status: status === 'Shadow' || status === 'Muted' ? status : 'Live',
    cooldownHours: p['Cooldown hours']?.number ?? 0,
    actedSignal: p['Acted signal']?.select?.name === 'Button' ? 'Button' : 'None',
  };
}

const CACHE_MS = 5 * 60_000;

export class NotionRegistry implements Registry {
  private cache: { at: number; types: MessageType[] } | null = null;
  private client = new Client({ auth: config.notion.token, notionVersion: config.notion.apiVersion });

  async all(): Promise<MessageType[]> {
    const dsId = config.notify.messageTypesDataSourceId;
    if (!dsId) return SEED_TYPES;
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.types;
    try {
      const res: any = await this.client.dataSources.query({ data_source_id: dsId, page_size: 100 });
      this.cache = { at: Date.now(), types: (res.results ?? []).map(parseType) };
      return this.cache.types;
    } catch (err) {
      // Stale settings beat none: a type someone muted should stay muted through a Notion blip.
      logger.warn('Notify: could not read PERBot Message Types; using the last known settings.', err);
      return this.cache?.types ?? SEED_TYPES;
    }
  }

  async get(key: string): Promise<MessageType> {
    const known = (await this.all()).find((t) => t.key === key);
    if (known) return known;
    logger.warn(`Notify: "${key}" is not in PERBot Message Types; treating it as Live.`);
    return SEED_TYPES.find((t) => t.key === key) ?? { key, class: 'Event', status: 'Live', cooldownHours: 0, actedSignal: 'None' };
  }

  async mute(type: MessageType): Promise<void> {
    if (!type.id) return;
    await this.client.pages.update({ page_id: type.id, properties: { Status: { select: { name: 'Muted' } } } as any });
    this.cache = null;
  }
}

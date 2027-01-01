import { WebClient } from '@slack/web-api';
import { logger } from '../utils/logger.js';
import { redactSecrets } from '../utils/redact.js';
import { sleep } from '../utils/chunk.js';
import type { SourceDocument } from './types.js';

/**
 * Slack as a source: only public channels on the allow list that PERBot is a member of. One document
 * per thread, or per run of nearby messages. Every run re-reads channel history, so edits and deletions
 * drop out; replies are re-read only when a thread changed. Bots, and questions put to PERBot, are
 * skipped so it never learns from its own answers.
 */
interface RawMessage {
  ts: string;
  user?: string;
  text?: string;
  subtype?: string;
  bot_id?: string;
  thread_ts?: string;
  reply_count?: number;
  latest_reply?: string;
  files?: Array<{ name?: string }>;
}

export interface SlackCache {
  /** `${channel}:${thread_ts}` → replies as of `stamp`. */
  threads: Record<string, { stamp: string; messages: RawMessage[] }>;
  names: Record<string, string>;
}

const KEEP_SUBTYPES = new Set([undefined, 'file_share', 'thread_broadcast', 'me_message']);
const GAP_SECONDS = 2 * 3600;
const MAX_DOC_CHARS = 12_000;

const day = (ts: string): string => new Date(Number(ts) * 1000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

export function isTeamMessage(m: RawMessage, botUserId: string): boolean {
  if (m.bot_id || !m.user || !KEEP_SUBTYPES.has(m.subtype)) return false;
  return !(m.text ?? '').includes(`<@${botUserId}`);
}

export function plainText(text: string, names: Record<string, string>): string {
  return text
    .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id: string) => `@${names[id] ?? 'someone'}`)
    .replace(/<#[A-Z0-9]+\|([^>]*)>/g, '#$1')
    .replace(/<!(?:subteam\^[A-Z0-9]+\|)?@?([^>]*)>/g, '@$1')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)')
    .replace(/<((?:https?|mailto):[^>]+)>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

export interface Channel {
  id: string;
  name: string;
}

export function toDocument(messages: RawMessage[], channel: Channel, teamUrl: string, names: Record<string, string>): SourceDocument | null {
  const lines = messages
    .map((m) => {
      const files = (m.files ?? []).map((f) => f.name).filter(Boolean).join(', ');
      const body = [plainText(m.text ?? '', names).trim(), files && `[attached: ${files}]`].filter(Boolean).join(' ');
      return body ? `${names[m.user!] ?? 'someone'} (${day(m.ts)}): ${body}` : '';
    })
    .filter(Boolean);
  const text = redactSecrets(lines.join('\n')).slice(0, MAX_DOC_CHARS);
  // "ok" and "lol" on their own answer nothing.
  if (lines.reduce((n, l) => n + l.length, 0) < 90) return null;
  const first = messages[0]!;
  const lead = redactSecrets(plainText(first.text ?? '', names)).replace(/\s+/g, ' ').trim().slice(0, 80);
  return {
    id: `slack:${channel.id}:${first.ts}`,
    source: 'slack',
    kind: 'doc',
    title: `#${channel.name} ${day(first.ts)}: ${lead || 'conversation'}`,
    url: `${teamUrl}archives/${channel.id}/p${first.ts.replace('.', '')}`,
    ancestors: ['Slack', `#${channel.name}`],
    cleanText: text,
    createdTime: new Date(Number(first.ts) * 1000).toISOString(),
    lastEditedTime: new Date(Number(messages.at(-1)!.ts) * 1000).toISOString(),
  };
}

/** Sets conversations from social channels apart, so a search for 'slack' can't return them. */
export function markSocial(docs: SourceDocument[], socialChannels: string[]): SourceDocument[] {
  const social = new Set(socialChannels.map((n) => `#${n.replace(/^#/, '')}`));
  return docs.map((d) => (social.has(d.ancestors[1] ?? '') ? { ...d, source: 'social' as const } : d));
}

/** Un-threaded messages close together in time read as one conversation. */
export function groupLoose(messages: RawMessage[]): RawMessage[][] {
  const groups: RawMessage[][] = [];
  for (const m of [...messages].sort((a, b) => Number(a.ts) - Number(b.ts))) {
    const last = groups.at(-1);
    if (last && last.length < 25 && Number(m.ts) - Number(last.at(-1)!.ts) <= GAP_SECONDS) last.push(m);
    else groups.push([m]);
  }
  return groups;
}

export async function fetchSlackDocuments(
  client: WebClient,
  allowed: string[],
  days: number,
  cache: SlackCache,
  save: (cache: SlackCache) => Promise<void>
): Promise<{ docs: SourceDocument[]; failed: string[] }> {
  const auth: any = await client.auth.test();
  const wanted = new Set(allowed.map((n) => n.replace(/^#/, '')));
  const channels: Channel[] = [];
  let cursor: string | undefined;
  do {
    const res: any = await client.conversations.list({ types: 'public_channel', exclude_archived: true, limit: 200, cursor });
    for (const c of res.channels ?? []) {
      // Checked again here: a channel made private or shared with another workspace stops being read.
      if (wanted.has(c.name) && c.is_member && !c.is_private && !c.is_ext_shared) channels.push({ id: c.id, name: c.name });
    }
    cursor = res.response_metadata?.next_cursor || undefined;
  } while (cursor);
  const missing = [...wanted].filter((n) => !channels.some((c) => c.name === n));
  if (missing.length) logger.warn(`Slack: can't read ${missing.map((n) => `#${n}`).join(', ')} (invite PERBot there first).`);

  const oldest = String(Date.now() / 1000 - days * 86_400);
  const conversations: Array<{ channel: Channel; messages: RawMessage[] }> = [];
  const live = new Set<string>();
  const failed: string[] = [];
  let fetched = 0;
  for (const channel of channels) {
    try {
      const history: RawMessage[] = [];
      let next: string | undefined;
      do {
        const res: any = await client.conversations.history({ channel: channel.id, oldest, limit: 200, cursor: next });
        history.push(...(res.messages ?? []));
        next = res.has_more ? res.response_metadata?.next_cursor || undefined : undefined;
        await sleep(1300);
      } while (next);

      const loose: RawMessage[] = [];
      for (const m of history) {
        if (!m.reply_count) {
          if (isTeamMessage(m, auth.user_id)) loose.push(m);
          continue;
        }
        const key = `${channel.id}:${m.ts}`;
        const stamp = `${m.latest_reply}:${m.reply_count}`;
        live.add(key);
        if (cache.threads[key]?.stamp !== stamp) {
          const replies: any = await client.conversations.replies({ channel: channel.id, ts: m.ts, limit: 200 });
          const slim = (replies.messages ?? []).map((r: any) => ({
            ts: r.ts, user: r.user, text: r.text, subtype: r.subtype, bot_id: r.bot_id, files: r.files?.map((f: any) => ({ name: f.name })),
          }));
          cache.threads[key] = { stamp, messages: slim };
          if (++fetched % 100 === 0) {
            logger.info(`Slack: read ${fetched} threads so far (#${channel.name}).`);
            await save(cache);
          }
          await sleep(1300);
        }
        const kept = cache.threads[key]!.messages.filter((r) => isTeamMessage(r, auth.user_id));
        if (kept.length) conversations.push({ channel, messages: kept });
      }
      for (const messages of groupLoose(loose)) conversations.push({ channel, messages });
    } catch (err) {
      logger.warn(`Slack: could not read #${channel.name}; keeping what was indexed before.`, err);
      failed.push(`#${channel.name}`);
    }
  }
  for (const key of Object.keys(cache.threads)) {
    const channel = channels.find((c) => key.startsWith(`${c.id}:`));
    if (!live.has(key) && !(channel && failed.includes(`#${channel.name}`))) delete cache.threads[key];
  }

  const users = new Set<string>();
  for (const { messages } of conversations) {
    for (const m of messages) {
      users.add(m.user!);
      for (const t of (m.text ?? '').matchAll(/<@([A-Z0-9]+)/g)) users.add(t[1]!);
    }
  }
  for (const id of users) {
    if (cache.names[id]) continue;
    try {
      const info: any = await client.users.info({ user: id });
      cache.names[id] = info.user?.real_name || info.user?.profile?.display_name || info.user?.name || 'someone';
    } catch {
      cache.names[id] = 'someone';
    }
    await sleep(700);
  }
  await save(cache);
  const docs = conversations
    .map((c) => toDocument(c.messages, c.channel, auth.url, cache.names))
    .filter((d): d is SourceDocument => d !== null);
  logger.info(`Slack: ${docs.length} conversations from ${channels.length} channels.`);
  return { docs, failed };
}

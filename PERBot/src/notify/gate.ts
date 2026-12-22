import type { WebClient } from '@slack/web-api';
import { config } from '../config.js';
import { etWallTimeToUtc, isoAddDays } from '../sponsorship/dates.js';
import { logger } from '../utils/logger.js';
import { isPaused, isQuietHoursET, nowET } from '../utils/schedule.js';
import { HoldReason, LogRow, MessageLog, NotionMessageLog, Outcome } from './log.js';
import { budgetExempt, MessageType, NotionRegistry, Registry, SEED_TYPES } from './registry.js';

/**
 * The one way PERBot sends something nobody just asked for. `send` runs the checks in order
 * (paused, muted, shadow, duplicate, quiet hours, budget), and the first that applies decides.
 * Whatever happens is written to PERBot Message Log.
 *
 * Not for replies: slash-command, button and mention responses post directly.
 *
 * Quiet hours have no queue. A job that claims a run or clears a flag asks `canSend` first and
 * leaves its flag alone on a no, so the next run retries. The always-on bot uses `sendWhenAwake`.
 *
 * If Notion is down or not set up, history checks are skipped and the message still goes out:
 * each job keeps its own dedupe, and a lost sponsor reply costs more than a repeated reminder.
 */

export interface Message {
  /** Registry key, e.g. `sponsor.reply`. */
  type: string;
  /** What it's about (a deal id, a week). With type and recipient, identifies a duplicate. */
  subject: string;
  /** Slack user ID for a DM… */
  recipient?: string;
  /** …or channel ID for a channel post. Quiet hours and the budget apply only to DMs. */
  channel?: string;
  text: string;
  blocks?: any[];
  /** One line for the Sunday digest if this is held. */
  summary?: string;
  metadata?: any;
  /** A forced manual run: ignores the pause. */
  force?: boolean;
}

export interface SendResult {
  outcome: 'sent' | 'held' | 'dropped' | 'failed';
  reason?: HoldReason;
  ts?: string;
  /** Went to the maintainer, not the recipient. */
  shadow?: boolean;
}

export interface GateDeps {
  log?: MessageLog;
  registry?: Registry;
  now?: Date;
  paused?: boolean;
  dryRun?: boolean;
  maintainer?: string;
}

let defaultLog: MessageLog | null = null;
let defaultRegistry: Registry | null = null;
export const messageLog = (): MessageLog => (defaultLog ??= new NotionMessageLog());
export const registry = (): Registry => (defaultRegistry ??= new NotionRegistry());

export const NOT_USEFUL_ACTION_ID = 'notify_not_useful';
export const USEFUL_ACTION_ID = 'notify_useful';
export const FEEDBACK_BLOCK_ID = 'notify_feedback';
const SLACK_MAX_BLOCKS = 50;

/**
 * The start of a window of `hours`. From a day up it counts whole ET dates, today included:
 * GitHub cron drifts by hours, so an exact 24h would let Monday's 3pm DM block Tuesday's 9am
 * run, and an exact 7 days would hold a Wednesday reminder because last week's ran later.
 */
export function windowStart(hours: number, now: Date): Date {
  if (hours < 24) return new Date(now.getTime() - hours * 3_600_000);
  return etWallTimeToUtc(isoAddDays(nowET(now).dateIso, 1 - Math.floor(hours / 24)), 0);
}

/** May a DM of this type go out now? Ask before claiming a run or clearing a flag. */
export async function canSend(type: string, deps: GateDeps & { force?: boolean; toChannel?: boolean } = {}): Promise<boolean> {
  const now = deps.now ?? new Date();
  const t = await (deps.registry ?? registry()).get(type);
  const no =
    !deps.force && t.class === 'Reminder' && (deps.paused ?? isPaused(now))
      ? 'paused'
      : t.status === 'Muted'
        ? 'muted'
        : t.status === 'Shadow' && !(deps.maintainer ?? config.notify.maintainerSlackId)
          ? 'in Shadow, but MAINTAINER_SLACK_ID is not set'
          : // A shadow copy of a channel post is a DM.
            (!deps.toChannel || t.status === 'Shadow') && isQuietHoursET(now)
            ? 'quiet hours'
            : null;
  if (no) logger.info(`Notify: ${type} can't send now (${no}).`);
  return !no;
}

export async function send(client: WebClient, msg: Message, deps: GateDeps = {}): Promise<SendResult> {
  const now = deps.now ?? new Date();
  const log = deps.log ?? messageLog();
  const reg = deps.registry ?? registry();
  const dryRun = deps.dryRun ?? config.notify.dryRun;
  const maintainer = deps.maintainer ?? config.notify.maintainerSlackId;
  const target = msg.recipient ?? msg.channel;
  if (!target) {
    logger.warn(`Notify: ${msg.type} has no recipient; not sent.`);
    return { outcome: 'dropped' };
  }

  const type = await reg.get(msg.type);
  const shadow = type.status === 'Shadow';
  const to = shadow ? maintainer : target;
  const base: Omit<LogRow, 'id'> = {
    key: `${msg.type} ${msg.subject} ${to} ${nowET(now).dateIso}`,
    type: msg.type,
    recipient: to,
    intendedRecipient: shadow ? target : '',
    channel: '',
    ts: '',
    sentAt: null,
    outcome: 'Sent',
    holdReason: null,
    summary: msg.summary ?? '',
    actedAt: null,
    action: '',
    feedback: null,
    bundledAt: null,
  };

  const record = async (row: Omit<LogRow, 'id'>): Promise<string | null> => {
    if (dryRun) return null;
    if (!log.enabled) {
      logger.warn('Notify: NOTION_MESSAGE_TYPES_DS_ID or NOTION_MESSAGE_LOG_DS_ID not set; not logging this message.');
      return null;
    }
    return attempt('write to PERBot Message Log', () => log.create(row), null);
  };
  const stop = async (outcome: 'Held' | 'Dropped', reason: HoldReason): Promise<SendResult> => {
    logger.info(`Notify: ${msg.type} to ${target} ${outcome.toLowerCase()} (${reason.toLowerCase()}).`);
    await record({ ...base, outcome, holdReason: reason });
    return { outcome: outcome === 'Held' ? 'held' : 'dropped', reason };
  };

  if (!msg.force && type.class === 'Reminder' && (deps.paused ?? isPaused(now))) return stop('Dropped', 'Paused');
  if (type.status === 'Muted') return stop('Dropped', 'Muted');
  if (shadow) {
    if (!to) {
      logger.warn(`Notify: ${msg.type} is in Shadow but MAINTAINER_SLACK_ID is not set; not sent.`);
      return { outcome: 'dropped' };
    }
    if (isQuietHoursET(now)) return stop('Held', 'Quiet hours');
  } else {
    if (log.enabled && type.cooldownHours > 0) {
      const earlier = await attempt(
        'check for a duplicate',
        () => log.sentByKey(`${msg.type} ${msg.subject} ${target} `, windowStart(type.cooldownHours, now)),
        []
      );
      if (earlier.length > 0) return stop('Dropped', 'Duplicate');
    }
    if (msg.recipient && isQuietHoursET(now)) return stop('Held', 'Quiet hours');
    if (log.enabled && msg.recipient && type.class === 'Reminder' && !budgetExempt(msg.type)) {
      const used = await attempt('check the weekly budget', () => remindersSent(log, reg, target, now), 0);
      if (used >= config.notify.weeklyReminderBudget) return stop('Held', 'Budget');
    }
  }

  let { text, blocks } = msg;
  if (shadow) {
    const lead = `*Would send to ${await plainName(client, msg)}*`;
    text = `${lead}\n${text}`;
    // Leaves room for the lead and the feedback buttons under Slack's cap.
    if (blocks) blocks = [{ type: 'section', text: { type: 'mrkdwn', text: lead } }, ...blocks.slice(0, SLACK_MAX_BLOCKS - 2)];
  }
  if (dryRun) {
    logger.info(`Notify (dry run): ${msg.type} → ${to}:\n${text}`);
    return { outcome: 'dropped' };
  }

  // Logged before sending, like claimOnce: a crash in between reads as sent, not as "send again".
  const rowId = await record({ ...base, channel: to, sentAt: now.toISOString() });
  if (rowId && (msg.recipient || shadow)) blocks = withFeedback(text, blocks, rowId, shadow);
  try {
    const res: any = await client.chat.postMessage({
      channel: to,
      text,
      ...(blocks ? { blocks } : {}),
      ...(msg.metadata ? { metadata: msg.metadata } : {}),
      unfurl_links: false,
    });
    // A DM is posted to a user ID but lives in a D… channel, which is what a button click reports.
    if (rowId) await attempt('save the Slack timestamp', () => log.update(rowId, { ts: res?.ts ?? '', channel: res?.channel ?? to }), undefined);
    return { outcome: 'sent', ts: res?.ts, ...(shadow ? { shadow } : {}) };
  } catch (err) {
    logger.error(`Notify: ${msg.type} to ${to} failed`, err);
    if (rowId) await attempt('mark the message failed', () => log.update(rowId, { outcome: 'Failed' satisfies Outcome }), undefined);
    return { outcome: 'failed' };
  }
}

/** Reminder DMs already sent to this person in the last seven ET days that count against the budget. */
async function remindersSent(log: MessageLog, reg: Registry, recipient: string, now: Date): Promise<number> {
  const rows = await log.sentTo(recipient, windowStart(7 * 24, now));
  const reminders = new Set([...SEED_TYPES, ...(await reg.all())].filter((t: MessageType) => t.class === 'Reminder').map((t) => t.key));
  return rows.filter((r) => reminders.has(r.type) && !budgetExempt(r.type) && !r.intendedRecipient).length;
}

/** The recipient's name (or #channel), never an @-mention. */
async function plainName(client: WebClient, msg: Message): Promise<string> {
  if (!msg.recipient) {
    const info: any = await client.conversations.info({ channel: msg.channel! }).catch(() => null);
    return info?.channel?.name ? `#${info.channel.name}` : msg.channel!;
  }
  const info: any = await client.users.info({ user: msg.recipient }).catch(() => null);
  return info?.user?.profile?.display_name || info?.user?.real_name || msg.recipient;
}

/** The message with a *Not useful* button at the end, plus *Useful* on a shadow copy (left off if Slack's block cap leaves no room). */
function withFeedback(text: string, blocks: any[] | undefined, rowId: string, shadow: boolean): any[] {
  const body = blocks ?? [{ type: 'section', text: { type: 'mrkdwn', text: text.slice(0, 3000) } }];
  if (body.length >= SLACK_MAX_BLOCKS) return body;
  const button = (text: string, action_id: string) => ({ type: 'button', text: { type: 'plain_text', text }, action_id, value: rowId });
  return [
    ...body,
    {
      type: 'actions',
      block_id: FEEDBACK_BLOCK_ID,
      elements: [...(shadow ? [button('Useful', USEFUL_ACTION_ID)] : []), button('Not useful', NOT_USEFUL_ACTION_ID)],
    },
  ];
}

async function attempt<T>(what: string, run: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await run();
  } catch (err) {
    logger.warn(`Notify: could not ${what}`, err);
    return fallback;
  }
}

// --- For the always-on bot ------------------------------------------------------------------------

const waiting: Array<{ client: WebClient; msg: Message }> = [];
let timer: NodeJS.Timeout | null = null;

/**
 * `send`, but a DM raised in quiet hours waits for 9am instead of being held: for things someone
 * did in Slack at night that no job would retry (a package marked arrived, a task assigned).
 * Kept in memory, so a restart overnight loses it; the Notion row it's about is already written.
 */
export async function sendWhenAwake(client: WebClient, msg: Message): Promise<void> {
  if (!isQuietHoursET()) {
    await send(client, msg);
    return;
  }
  waiting.push({ client, msg });
  logger.info(`Notify: ${msg.type} to ${msg.recipient} waits for 9am ET.`);
  timer ??= setInterval(() => void flushWaiting(), 5 * 60_000).unref();
}

export async function flushWaiting(now: Date = new Date(), deps: GateDeps = {}): Promise<void> {
  if (isQuietHoursET(now)) return;
  for (const { client, msg } of waiting.splice(0)) await send(client, msg, { now, ...deps });
}

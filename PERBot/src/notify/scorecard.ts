import { config } from '../config.js';
import { etWallTimeToUtc, isoAddDays } from '../sponsorship/dates.js';
import { makeSlackClient } from '../sponsorship/jobs/shared.js';
import { logger } from '../utils/logger.js';
import { claimJobRun, isSlotOpenET, nowET } from '../utils/schedule.js';
import { canSend, messageLog, registry, send } from './gate.js';
import type { LogRow } from './log.js';
import type { MessageType } from './registry.js';

/**
 * Monday 9 AM ET: DM the maintainer how last week's messages did (Monday to Sunday, ET), and
 * mute reminder types people ignore. Only a person sets a muted type back to Live, in Notion.
 *
 * Env: FORCE_SCORECARD=true runs off-schedule; SCORECARD_DRY_RUN=true prints it and mutes nothing.
 */

const DAY_MS = 86_400_000;
/** A message counts as acted on if a button was pressed within this long of sending. */
const ACTED_WITHIN_MS = 2 * DAY_MS;

export interface Week {
  startIso: string;
  endIso: string;
  start: Date;
  end: Date;
}

/** The Monday-to-Sunday week `weeksAgo` before the current one. */
export function weekBefore(now: Date, weeksAgo = 1): Week {
  const { dateIso } = nowET(now);
  const sinceMonday = (new Date(`${dateIso}T12:00:00Z`).getUTCDay() + 6) % 7;
  const startIso = isoAddDays(dateIso, -sinceMonday - 7 * weeksAgo);
  const nextMonday = isoAddDays(startIso, 7);
  return { startIso, endIso: isoAddDays(startIso, 6), start: etWallTimeToUtc(startIso, 0), end: etWallTimeToUtc(nextMonday, 0) };
}

export interface TypeStats {
  sent: number;
  held: number;
  dropped: number;
  failed: number;
  acted: number;
  notUseful: number;
  shadow: number;
  /** The maintainer's ratings of shadow copies. */
  shadowUseful: number;
  shadowNotUseful: number;
  /** Sent under 48 hours ago, so its answer may still come. */
  open: number;
}

export function statsFor(rows: LogRow[], now: Date): TypeStats {
  const s: TypeStats = { sent: 0, held: 0, dropped: 0, failed: 0, acted: 0, notUseful: 0, shadow: 0, shadowUseful: 0, shadowNotUseful: 0, open: 0 };
  for (const r of rows) {
    if (r.outcome === 'Held') s.held++;
    else if (r.outcome === 'Dropped') s.dropped++;
    else if (r.outcome === 'Failed') s.failed++;
    else if (r.intendedRecipient) {
      s.shadow++;
      if (r.feedback === 'Useful') s.shadowUseful++;
      if (r.feedback === 'Not useful') s.shadowNotUseful++;
    } else {
      if (r.feedback === 'Not useful') s.notUseful++;
      s.sent++;
      const sentAt = Date.parse(r.sentAt ?? '');
      if (r.actedAt && Date.parse(r.actedAt) - sentAt <= ACTED_WITHIN_MS) s.acted++;
      else if (now.getTime() - sentAt < ACTED_WITHIN_MS) s.open++;
    }
  }
  return s;
}

export const byType = (rows: LogRow[], key: string) => rows.filter((r) => r.type === key);

/**
 * Reminder types to mute: enough sent, and too few acted on, in each of two weeks running.
 * `weeks` is last week and the two before it, newest first. A type sent on Sunday still has open
 * messages on Monday morning, so it's judged on the two weeks before instead. A change to its
 * registry row (someone set it back to Live) starts the two weeks over.
 */
export function typesToMute(types: MessageType[], weeks: { week: Week; rows: LogRow[] }[], now: Date): MessageType[] {
  const { autoMuteMinSent, autoMuteActedShare } = config.notify;
  return types.filter((t) => {
    if (t.class !== 'Reminder' || t.actedSignal === 'None' || t.status !== 'Live') return false;
    const stats = weeks.map(({ rows }) => statsFor(byType(rows, t.key), now));
    const from = stats[0]!.open > 0 ? 1 : 0;
    const judged = stats.slice(from, from + 2);
    const oldest = weeks[from + 1];
    if (!oldest || (t.editedAt && Date.parse(t.editedAt) > oldest.week.start.getTime())) return false;
    return judged.every((s) => s.sent >= autoMuteMinSent && s.acted / s.sent < autoMuteActedShare);
  });
}

const fmtDay = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** The DM, or null when there was nothing to report. The scorecard leaves itself out. */
export function buildScorecard(week: Week, rows: LogRow[], types: MessageType[], muted: MessageType[], now: Date): string | null {
  const keys = [...new Set(rows.map((r) => r.type))].filter((k) => k !== 'maintainer.scorecard').sort();
  if (keys.length === 0) return null;
  const lines = keys.map((key) => {
    const s = statsFor(byType(rows, key), now);
    const parts = [`${s.sent} sent`];
    if (s.shadow) {
      const rated = s.shadowUseful + s.shadowNotUseful;
      parts.push(`${s.shadow} in shadow (${rated ? `${Math.round((s.shadowUseful / rated) * 100)}% useful, ${rated} rated` : 'none rated'})`);
    }
    if (s.held) parts.push(`${s.held} held`);
    if (s.dropped) parts.push(`${s.dropped} dropped`);
    if (s.failed) parts.push(`${s.failed} failed`);
    if (s.sent && types.find((t) => t.key === key)?.actedSignal === 'Button') {
      parts.push(`${Math.round((s.acted / s.sent) * 100)}% acted on${s.open ? ' so far' : ''}`);
    }
    if (s.notUseful) parts.push(`${s.notUseful} marked Not useful`);
    return `• *${key}*: ${parts.join(', ')}`;
  });
  const out = [`:bar_chart: *PERBot messages, ${fmtDay(week.startIso)} to ${fmtDay(week.endIso)}*`, ...lines];
  if (muted.length) {
    const share = Math.round(config.notify.autoMuteActedShare * 100);
    out.push(`:mute: *Muted:* ${muted.map((t) => t.key).join(', ')}. Under ${share}% acted on two weeks running. Set Status back to Live in PERBot Message Types to undo.`);
  }
  return out.join('\n');
}

export async function runScorecard(force = process.env.FORCE_SCORECARD?.toLowerCase() === 'true'): Promise<void> {
  const now = new Date();
  if (!force && !isSlotOpenET('Monday', 9, now)) {
    logger.info('Scorecard: not Monday ≥9:00 ET and not forced — skipping.');
    return;
  }
  const log = messageLog();
  if (!log.enabled) {
    logger.warn('Scorecard: NOTION_MESSAGE_TYPES_DS_ID or NOTION_MESSAGE_LOG_DS_ID not set — nothing to report.');
    return;
  }
  const dryRun = config.notify.dryRun || process.env.SCORECARD_DRY_RUN?.toLowerCase() === 'true';
  if (!dryRun) {
    if (!(await canSend('maintainer.scorecard', { force }))) return;
    if (!force && !(await claimJobRun('notify-scorecard'))) return;
  }

  const types = await registry().all();
  const weeks = [];
  for (const ago of [1, 2, 3]) {
    const week = weekBefore(now, ago);
    weeks.push({ week, rows: await log.createdBetween(week.start, week.end) });
  }
  const muted = typesToMute(types, weeks, now);
  if (!dryRun) for (const t of muted) await registry().mute(t);

  const { week, rows } = weeks[0]!;
  const text = buildScorecard(week, rows, types, muted, now);
  if (!text) {
    logger.info(`Scorecard: no messages the week of ${week.startIso} — nothing to send.`);
    return;
  }
  if (dryRun) {
    logger.info(`Scorecard (dry run):\n${text}`);
    return;
  }
  const { outcome } = await send(makeSlackClient(), {
    type: 'maintainer.scorecard',
    subject: `week-${week.startIso}`,
    recipient: config.notify.maintainerSlackId,
    text,
    force,
  });
  if (outcome === 'failed') process.exitCode = 1;
  logger.info(`Scorecard: week of ${week.startIso} ${outcome}.`);
}

// Entrypoint when run directly (GitHub Actions).
const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  runScorecard().catch((err) => {
    logger.error('Scorecard job failed.', err);
    process.exitCode = 1;
  });
}

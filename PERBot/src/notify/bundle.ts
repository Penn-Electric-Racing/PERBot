import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { messageLog, registry } from './gate.js';
import type { LogRow, MessageLog } from './log.js';
import type { Registry } from './registry.js';

/** Reminders that were held, shown as one short list in the person's next Sunday Ops digest. */

const MAX_LINES = 5;

/** Slack user ID → their held reminders, oldest first, at most five. The rest wait a week. */
export async function heldReminders(log: MessageLog = messageLog(), reg: Registry = registry()): Promise<Map<string, LogRow[]>> {
  const out = new Map<string, LogRow[]>();
  if (!log.enabled) return out;
  try {
    for (const row of await log.heldUnbundled()) {
      if (!row.summary || row.intendedRecipient || (await reg.get(row.type)).class !== 'Reminder') continue;
      const rows = out.get(row.recipient) ?? [];
      if (rows.length < MAX_LINES) out.set(row.recipient, [...rows, row]);
    }
  } catch (err) {
    logger.warn('Notify: could not read held reminders; sending the digest without them.', err);
  }
  return out;
}

export function fmtHeld(rows: LogRow[]): string {
  return [
    `:file_folder: *Held this week* _(PERBot sends at most ${config.notify.weeklyReminderBudget} reminders a week)_`,
    ...rows.map((r) => `• ${r.summary}`),
  ].join('\n');
}

export async function markBundled(rows: LogRow[], log: MessageLog = messageLog(), now: Date = new Date()): Promise<void> {
  for (const row of rows) {
    await log.update(row.id, { bundledAt: now.toISOString() }).catch((err) => logger.warn(`Notify: could not mark ${row.key} bundled`, err));
  }
}

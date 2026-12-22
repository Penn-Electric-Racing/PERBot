import type { App } from '@slack/bolt';
import { logger } from '../utils/logger.js';
import { FEEDBACK_BLOCK_ID, messageLog, NOT_USEFUL_ACTION_ID, USEFUL_ACTION_ID } from './gate.js';
import type { Feedback, LogRow, MessageLog } from './log.js';

/**
 * Buttons that count as acting on a message: every deal, Ops task, price and arrival button.
 * Not the price DM's View-listing links or the arrival checkboxes, which decide nothing.
 */
export const TRACKED_ACTION_RE = /^(deal_|ops_task_|price_swap_(use|keep|undo)|arrival_(?!item))/;

/** Our row id, carried by the message's own feedback button. */
function rowIdIn(body: any): string | null {
  const block = (body?.message?.blocks ?? []).find((b: any) => b?.block_id === FEEDBACK_BLOCK_ID);
  return block?.elements?.[0]?.value || null;
}

async function rowFor(body: any, log: MessageLog): Promise<LogRow | null> {
  const id = rowIdIn(body);
  if (id) return log.get(id);
  // Only DMs carry tracked buttons, so a click on a channel card isn't worth a lookup.
  const channel = String(body?.channel?.id ?? '');
  const ts = body?.message?.ts;
  return channel.startsWith('D') && ts ? log.byMessage(channel, ts) : null;
}

/** Stamp the first action on a logged message. No row is fine: `/sponsor me` lists have the same buttons. */
export async function trackAction(body: any, actionId: string, log: MessageLog = messageLog(), now: Date = new Date()): Promise<void> {
  if (!log.enabled) return;
  const row = await rowFor(body, log);
  // The maintainer pressing a button on a shadow copy says nothing about its recipient.
  if (!row || row.actedAt || row.intendedRecipient) return;
  await log.update(row.id, { actedAt: now.toISOString(), action: actionId });
}

export function registerNotifyActions(app: App): void {
  // Bolt runs every matching listener, so this sits beside each feature's own handler, which acks.
  app.action(TRACKED_ACTION_RE, async ({ body, action }) => {
    const actionId = (action as any)?.action_id as string;
    await trackAction(body, actionId).catch((err) => logger.warn(`Notify: could not record ${actionId}`, err));
  });

  const feedback = (actionId: string, value: Feedback, thanks: string) =>
    app.action(actionId, async ({ ack, action, respond }) => {
      await ack();
      const whisper = (text: string) => respond({ response_type: 'ephemeral', replace_original: false, text });
      try {
        await messageLog().update(String((action as any)?.value ?? ''), { feedback: value });
        await whisper(thanks);
      } catch (err) {
        logger.warn('Notify: could not save feedback', err);
        await whisper('✗ Could not save that. Try again in a minute.');
      }
    });
  feedback(NOT_USEFUL_ACTION_ID, 'Not useful', 'Thanks, noted. Messages like this get reviewed every week.');
  // Only on shadow copies, which go to the maintainer.
  feedback(USEFUL_ACTION_ID, 'Useful', 'Saved as Useful.');
}

import type { WebClient } from '@slack/web-api';
import { logger } from '../../utils/logger.js';
import { claimOnce, isQuietHoursET, nowET } from '../../utils/schedule.js';
import { replyDealBlocks } from '../dealBlocks.js';
import { fetchSlackDirectory, notionUserToSlackId } from '../identity.js';
import { SponsorNotion } from '../notion.js';
import { NotionUser } from '../types.js';
import { makeSlackClient } from './shared.js';

/** Overridable for tests. */
export interface ReplyDmDeps {
  client?: WebClient;
  notion?: Pick<SponsorNotion, 'queryReplyPending' | 'listNotionUsers' | 'clearReplyPending'>;
  claim?: (key: string, job: string) => Promise<boolean>;
  now?: Date;
}

/**
 * Phase-3 reply DM (the PERBot half of the hybrid). A Power Automate flow watches the
 * shared inbox, matches a sponsor's reply to its Pipeline deal, stamps Last contact +
 * Stage `In talks`, and ticks the deal's **Reply pending** checkbox. This job (short
 * cron) DMs the deal's DRI(s) so they follow up, then clears the flag.
 *
 * Idempotency: clearing the flag after a successful DM makes re-runs a no-op, and a Job Log
 * claim per deal per ET day caps it at one DM a day however often the flow re-ticks the flag.
 * A flag that arrives after the day's DM, or in quiet hours, stays set for the 9am run. If a
 * deal has DRIs but every DM throws, the flag stays set and the next day's run retries (the
 * day's claim is already spent); if no DRI is reachable at all, the flag is cleared (with a
 * warning) so it can't loop.
 */
export async function runReplyDm(deps: ReplyDmDeps = {}): Promise<void> {
  const now = deps.now ?? new Date();
  if (isQuietHoursET(now)) {
    logger.info('Reply DM: quiet hours (21:00–09:00 ET) — leaving flags for the morning run.');
    return;
  }
  const client = deps.client ?? makeSlackClient();
  const notion = deps.notion ?? new SponsorNotion();
  const claim = deps.claim ?? claimOnce;

  const deals = await notion.queryReplyPending();
  if (deals.length === 0) {
    logger.info('Reply DM: nothing pending.');
    return;
  }

  const notionUsersById = new Map<string, NotionUser>((await notion.listNotionUsers()).map((u) => [u.id, u]));
  const slackDir = await fetchSlackDirectory(client);

  for (const deal of deals) {
    const recipients: string[] = [];
    let sent = 0;

    for (const notionId of deal.driUserIds) {
      const user = notionUsersById.get(notionId);
      if (!user) continue;
      const slackUserId = await notionUserToSlackId(client, user, slackDir);
      if (!slackUserId) {
        logger.warn(`Reply DM: no Slack match for DRI ${user.name || notionId} on ${deal.company}.`);
        continue;
      }
      if (!recipients.includes(slackUserId)) recipients.push(slackUserId);
    }

    if (recipients.length > 0 && !(await claim(`sponsor-reply ${deal.id} ${nowET(now).dateIso}`, 'sponsor-reply'))) {
      logger.info(`Reply DM: ${deal.company} already had its DM today — leaving flag set for tomorrow.`);
      continue;
    }

    for (const slackUserId of recipients) {
      try {
        // Post straight to the user ID — Slack opens the DM automatically, so this needs
        // only `chat:write` (not the `im:write` that conversations.open requires).
        const text =
          `:incoming_envelope: *${deal.company}* just replied to your outreach — follow up soon! ` +
          `<${deal.url}|Open the deal>`;
        await client.chat.postMessage({ channel: slackUserId, text, blocks: replyDealBlocks(deal, slackUserId, text), unfurl_links: false });
        sent++;
      } catch (err) {
        logger.error(`Reply DM: failed to DM DRI for ${deal.company}`, err);
      }
    }

    // Clear the flag when we sent at least one DM, or when there was no one to DM at all
    // (so it can't loop). Leave it set only when DRIs resolved but every send failed.
    if (sent > 0 || recipients.length === 0) {
      await notion.clearReplyPending(deal.id);
      if (sent === 0) logger.warn(`Reply DM: ${deal.company} had no reachable DRI — flag cleared, no DM sent.`);
      else logger.info(`Reply DM: notified ${sent} DRI(s) for ${deal.company}.`);
    } else {
      logger.warn(`Reply DM: all DMs failed for ${deal.company} — leaving flag set to retry.`);
    }
  }
}

// Entrypoint when run directly (GitHub Actions).
const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  runReplyDm().catch((err) => {
    logger.error('Reply DM job failed.', err);
    process.exitCode = 1;
  });
}

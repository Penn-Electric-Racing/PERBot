import type { WebClient } from '@slack/web-api';
import { config } from '../config.js';
import { logger } from './logger.js';

/** DM the maintainer (`MAINTAINER_SLACK_ID`). Unset: warn and skip. Returns whether it was sent. */
export async function dmMaintainer(client: WebClient, text: string): Promise<boolean> {
  const id = config.notify.maintainerSlackId;
  if (!id) {
    logger.warn('Maintainer DM skipped: MAINTAINER_SLACK_ID is not set.');
    return false;
  }
  await client.chat.postMessage({ channel: id, text, unfurl_links: false });
  return true;
}

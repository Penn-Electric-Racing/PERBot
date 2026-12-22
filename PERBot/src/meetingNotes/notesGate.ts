import { isPaused, isSlotOpenET } from '../utils/schedule.js';

/**
 * Why the Wednesday notes job should not run now, or null to run it.
 *
 * GitHub cron fires hours late here (2026-12-16: the first fire landed at 5:28pm ET and the old
 * 11am–1pm gate skipped it, so there was no page), so any time from 11am ET on Wednesday counts.
 * A manual run, or a NOTES_DATE recovery run, skips both checks.
 *
 * Kept out of timeCheck.ts because the Monday job imports that without a Notion key, which
 * config.ts (via schedule.ts) requires.
 */
export function notesSkipReason(
  now: Date = new Date(),
  opts: { manual?: boolean; paused?: boolean } = {}
): string | null {
  const manual = opts.manual ?? (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' || Boolean(process.env.NOTES_DATE));
  if (manual) return null;
  if (opts.paused ?? isPaused(now)) return 'paused (PERBOT_PAUSE_UNTIL)';
  if (!isSlotOpenET('Wednesday', 11, now)) return 'not Wednesday ≥11:00 ET';
  return null;
}

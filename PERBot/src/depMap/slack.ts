import type { App } from '@slack/bolt';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { nowET } from '../utils/schedule.js';
import { escapeSlack } from '../utils/text.js';
import { rowsOf } from './diff.js';
import { readMapState } from './digest.js';
import { dateLabel, drivingChain, shortDate } from './graph.js';
import { refreshDepMap, type RefreshResult } from './job.js';
import { pageUrl } from './page.js';
import { entriesSince, isoDaysAgo, type MapState } from './state.js';

/**
 * `/map` — where the dependency map lives, the chain that sets the finish, and what
 * changed this week. `/map refresh` redraws the Notion page now. Replies are ephemeral:
 * this never posts to a channel.
 */

export type MapCommand = { kind: 'show' } | { kind: 'refresh' } | { kind: 'help' };

export function parseMap(text: string): MapCommand {
  const word = text.trim().toLowerCase().split(/\s+/)[0] ?? '';
  if (['refresh', 'redraw', 'update'].includes(word)) return { kind: 'refresh' };
  if (['help', '?'].includes(word)) return { kind: 'help' };
  return { kind: 'show' };
}

export function linksLine(): string {
  const links = [`<${pageUrl(config.depMap.pageId)}|Diagrams in Notion>`, `<${config.depMap.timelineUrl}|Master Timeline>`];
  if (config.depMap.interactiveUrl) links.unshift(`<${config.depMap.interactiveUrl}|Interactive map>`);
  return links.join(' · ');
}

export const HELP_TEXT = [
  '*`/map`* — links to the REV12 dependency map, the chain that sets the finish, and what changed this week.',
  '*`/map refresh`* — redraw the Notion diagrams from the Master Timeline right now.',
  'The map is drawn from the Master Timeline, so to change it, change the timeline.',
].join('\n');

export function mapText(state: MapState | null, todayIso: string): string {
  const lines = ['*REV12 dependency map*', linksLine()];
  if (!state) {
    lines.push('The Notion diagrams have not been drawn yet. Run `/map refresh` to draw them.');
    return lines.join('\n');
  }
  const chain = drivingChain(rowsOf(state.rows));
  if (chain.length > 1) {
    lines.push('', '*The chain that sets the finish*', chain.map((r) => `${escapeSlack(r.name)} (${dateLabel(r)})`).join(' → '));
  }
  const recent = entriesSince(state.log, isoDaysAgo(todayIso, 7));
  lines.push('', recent.length ? `*Changed in the last 7 days (${recent.length})*` : '*No timeline changes in the last 7 days.*');
  for (const entry of recent.slice(0, 10)) lines.push(`• ${shortDate(entry.d)} · ${escapeSlack(entry.text)}`);
  if (recent.length > 10) lines.push(`…and ${recent.length - 10} more on the Notion page.`);
  return lines.join('\n');
}

export function refreshText(result: RefreshResult): string {
  if (result.firstRun) return `Drew the map from ${result.rows} timeline rows. This is the baseline, so changes show from the next run. <${result.pageUrl}|Open it in Notion>`;
  if (!result.rewritten) return `Read ${result.rows} timeline rows. Nothing has changed since the last redraw. <${result.pageUrl}|Open it in Notion>`;
  const head = `Redrew the map from ${result.rows} timeline rows: ${result.changes.length} change${result.changes.length === 1 ? '' : 's'}. <${result.pageUrl}|Open it in Notion>`;
  return [head, ...result.changes.slice(0, 10).map((c) => `• ${escapeSlack(c.text)}`)].join('\n');
}

export function registerMapCommand(app: App, deps = { readState: readMapState, refresh: refreshDepMap }): void {
  app.command('/map', async ({ ack, command, respond }) => {
    await ack();
    const parsed = parseMap(command.text ?? '');
    try {
      if (parsed.kind === 'help') {
        await respond({ response_type: 'ephemeral', text: HELP_TEXT });
      } else if (parsed.kind === 'refresh') {
        await respond({ response_type: 'ephemeral', text: 'Reading the Master Timeline and redrawing. This takes up to a minute.' });
        await respond({ response_type: 'ephemeral', text: refreshText(await deps.refresh()) });
      } else {
        await respond({ response_type: 'ephemeral', text: mapText(await deps.readState(), nowET().dateIso) });
      }
    } catch (err) {
      logger.error('/map failed.', err);
      const reason = err instanceof Error ? err.message : 'unknown error';
      await respond({ response_type: 'ephemeral', text: `The map couldn't be ${parsed.kind === 'refresh' ? 'redrawn' : 'read'}: ${reason}\n${linksLine()}` });
    }
  });
}

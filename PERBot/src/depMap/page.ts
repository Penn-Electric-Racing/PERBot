import type { Client } from '@notionhq/client';
import { config } from '../config.js';
import { sleep } from '../utils/chunk.js';
import { dateLabel, drivingChain, isOpen, shortDate } from './graph.js';
import { chainDiagram, subsystemDiagram } from './mermaid.js';
import { entriesSince, isoDaysAgo, parseState, serializeState, STATE_TOGGLE_TITLE, type LogEntry, type MapState } from './state.js';
import type { TimelineRow } from './timeline.js';

/**
 * The Notion page PERBot draws. PERBot owns the whole page: each run writes the new
 * content, then removes the old blocks. Child pages and databases someone adds are left
 * alone.
 */

export const CHANGE_WINDOW_DAYS = 14;

/* ---------- block builders ---------- */

type Rich = { type: 'text'; text: { content: string; link?: { url: string } } };
const text = (content: string, link?: string): Rich => ({ type: 'text', text: { content, ...(link ? { link: { url: link } } : {}) } });

/** Notion caps one rich-text item at 2,000 characters; long text is split across items. */
export function chunks(value: string, size = 1900): Rich[] {
  const out: Rich[] = [];
  for (let i = 0; i < value.length; ) {
    let end = Math.min(value.length, i + size);
    const code = value.charCodeAt(end - 1);
    if (end < value.length && code >= 0xd800 && code <= 0xdbff) end -= 1; // don't split a surrogate pair
    out.push(text(value.slice(i, end)));
    i = end;
  }
  return out.length ? out : [text('')];
}

const paragraph = (rich: Rich[]) => ({ object: 'block', type: 'paragraph', paragraph: { rich_text: rich } });
const heading = (value: string) => ({ object: 'block', type: 'heading_2', heading_2: { rich_text: [text(value)] } });
const bullet = (value: string) => ({ object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: chunks(value) } });
const code = (source: string, language: string) => ({ object: 'block', type: 'code', code: { language, rich_text: chunks(source) } });
const toggle = (title: string, children: any[]) => ({ object: 'block', type: 'toggle', toggle: { rich_text: [text(title)], children } });
const callout = (rich: Rich[]) => ({ object: 'block', type: 'callout', callout: { icon: { type: 'emoji', emoji: '⚙️' }, rich_text: rich } });

/* ---------- content ---------- */

/** Subsystems that still have open rows, by name (rows with no subsystem come last). */
export function subsystemsOf(rows: TimelineRow[]): string[] {
  const names = new Set(rows.filter(isOpen).map((r) => r.subsystem));
  return [...names].sort((a, b) => Number(!a) - Number(!b) || a.localeCompare(b));
}

/** Everything on the page except the state block. Pure: same rows + log + date ⇒ same blocks. */
export function buildBlocks(rows: TimelineRow[], log: LogEntry[], todayIso: string): any[] {
  const blocks: any[] = [];
  const links: Rich[] = [text('Drawn by PERBot from the REV12 Master Timeline. Don’t edit this page: the next run replaces it. To change the map, change the timeline. ')];
  if (config.depMap.interactiveUrl) links.push(text('Interactive map', config.depMap.interactiveUrl), text(' · '));
  links.push(text('Master Timeline', config.depMap.timelineUrl));
  blocks.push(callout(links));

  blocks.push(heading(`What changed in the last ${CHANGE_WINDOW_DAYS} days`));
  const recent = entriesSince(log, isoDaysAgo(todayIso, CHANGE_WINDOW_DAYS));
  if (recent.length === 0) blocks.push(paragraph([text('No date, status or link changes.')]));
  for (const entry of recent.slice(0, 40)) blocks.push(bullet(`${shortDate(entry.d)} · ${entry.text}`));
  if (recent.length > 40) blocks.push(paragraph([text(`…and ${recent.length - 40} more.`)]));

  blocks.push(heading('The chain that sets the finish'));
  blocks.push(paragraph([text('Start at the last open item and step back to whichever open blocker finishes last. Black = in progress, white = not started, red outline = critical path.')]));
  const chain = chainDiagram(drivingChain(rows));
  blocks.push(chain ? code(chain, 'mermaid') : paragraph([text('No linked open items to draw.')]));

  blocks.push(heading('Open work by subsystem'));
  blocks.push(paragraph([text('Each diagram shows a subsystem’s open items and what they wait on. Dashed = an item in another subsystem.')]));
  for (const subsystem of subsystemsOf(rows)) {
    const own = rows.filter((r) => isOpen(r) && r.subsystem === subsystem);
    const title = `${subsystem || 'No subsystem'} · ${own.length} open`;
    const diagram = subsystemDiagram(subsystem, rows);
    const children = diagram
      ? [code(diagram, 'mermaid')]
      : own.sort((a, b) => (a.start ?? '9999').localeCompare(b.start ?? '9999')).map((r) => bullet(`${r.name} (${dateLabel(r)})`));
    blocks.push(toggle(title, children));
  }
  return blocks;
}

export function stateBlock(state: MapState): any {
  return toggle(STATE_TOGGLE_TITLE, [code(serializeState(state), 'json')]);
}

/* ---------- Notion I/O ---------- */

const plain = (rich: any[] | undefined): string => (rich ?? []).map((t) => t.plain_text ?? '').join('');

async function listChildren(client: Client, blockId: string): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | undefined;
  do {
    const response: any = await client.blocks.children.list({ block_id: blockId, page_size: 100, start_cursor: cursor });
    out.push(...(response.results ?? []));
    cursor = response.has_more ? response.next_cursor ?? undefined : undefined;
  } while (cursor);
  return out;
}

/** The saved state (the newest, if an interrupted run left two) and the blocks now on the page. */
export async function readPage(client: Client, pageId: string): Promise<{ state: MapState | null; blocks: any[] }> {
  const blocks = await listChildren(client, pageId);
  let state: MapState | null = null;
  for (const block of blocks) {
    if (block.type !== 'toggle' || !plain(block.toggle?.rich_text).startsWith(STATE_TOGGLE_TITLE)) continue;
    for (const child of await listChildren(client, block.id)) {
      const parsed = child.type === 'code' ? parseState(plain(child.code?.rich_text)) : null;
      if (parsed) state = parsed;
    }
  }
  return { state, blocks };
}

/**
 * Write the new content, then delete what was there. In that order on purpose: if a run
 * dies halfway the page has two copies for a day rather than none, and the next run reads
 * the newer state and cleans up.
 */
export async function replacePage(client: Client, pageId: string, oldBlocks: any[], newBlocks: any[]): Promise<void> {
  for (let i = 0; i < newBlocks.length; i += 40) {
    await client.blocks.children.append({ block_id: pageId, children: newBlocks.slice(i, i + 40) });
  }
  for (const block of oldBlocks) {
    if (block.type === 'child_page' || block.type === 'child_database') continue;
    await client.blocks.delete({ block_id: block.id });
    await sleep(340); // Notion allows about three requests a second
  }
}

export const pageUrl = (pageId: string): string => `https://www.notion.so/${pageId.replace(/-/g, '')}`;

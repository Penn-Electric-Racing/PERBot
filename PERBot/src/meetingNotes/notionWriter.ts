import { Client } from '@notionhq/client';
import { ParsedUpdate } from './parseUpdates.js';
import { NOTION_PARENT_PAGE_ID } from './config.js';

const notion = new Client({ auth: process.env.NOTION_API_KEY ?? process.env.NOTION_TOKEN });

export interface SubsystemContent {
  subsystem: string;
  updates: ParsedUpdate;
  threadLink: string | null;
  imageCount: number;
}

/** "What changed on the Master Timeline" lines, supplied by depMap/digest.ts. Optional. */
export interface TimelineChanges {
  lines: string[];
  total: number;
  pageUrl: string;
}

export async function createMeetingNotesPage(
  date: Date,
  subsystemContents: SubsystemContent[],
  timeline: TimelineChanges | null = null
): Promise<string> {
  // Format: "5/24" — Notion title convention used historically
  const month = date.toLocaleString('en-US', { month: 'numeric', timeZone: 'America/New_York' });
  const day = date.toLocaleString('en-US', { day: 'numeric', timeZone: 'America/New_York' });
  const title = `${month}/${day} Mechanical Meeting`;

  const children = buildPageBlocks(subsystemContents, timeline);

  // Notion caps `children` at 100 blocks per request — create the page with
  // the first batch, then append the rest in batches of 100.
  const BATCH_SIZE = 100;

  const result = await notion.pages.create({
    parent: { page_id: NOTION_PARENT_PAGE_ID },
    properties: {
      title: { title: [{ text: { content: title } }] },
    },
    children: children.slice(0, BATCH_SIZE),
  });

  const pageId = (result as { id: string }).id;
  for (let i = BATCH_SIZE; i < children.length; i += BATCH_SIZE) {
    await notion.blocks.children.append({
      block_id: pageId,
      children: children.slice(i, i + BATCH_SIZE),
    });
  }

  return (result as { url: string }).url;
}


/**
 * Check if a meeting notes page for today's date already exists under the
 * parent page. Returns the page URL if found, else null. Used for idempotency
 * when the Wednesday job might fire multiple times due to GitHub Actions cron
 * unreliability.
 */
export async function findExistingMeetingPageForToday(date: Date = new Date()): Promise<string | null> {
  const month = date.toLocaleString('en-US', {
    month: 'numeric',
    timeZone: 'America/New_York',
  });
  const day = date.toLocaleString('en-US', {
    day: 'numeric',
    timeZone: 'America/New_York',
  });
  const expectedTitle = `${month}/${day} Mechanical Meeting`;
 
  let cursor: string | undefined;
  do {
    const result: any = await notion.blocks.children.list({
      block_id: NOTION_PARENT_PAGE_ID,
      start_cursor: cursor,
    });
    for (const block of result.results as any[]) {
      if (block.type === 'child_page' && block.child_page?.title === expectedTitle) {
        // Build the page URL
        const pageId = block.id.replace(/-/g, '');
        return `https://www.notion.so/${pageId}`;
      }
    }
    cursor = result.has_more ? result.next_cursor || undefined : undefined;
  } while (cursor);
 
  return null;
}

export function buildPageBlocks(contents: SubsystemContent[], timeline: TimelineChanges | null = null): any[] {
  const blocks: any[] = [];

  // Top: General Updates section (left empty — subteam leads fill in manually morning of meeting)
  blocks.push(h1('General Updates/Announcements'));
  blocks.push(numberedListItem(''));

  // Dates, statuses and links that changed on the REV12 Master Timeline this week. Left out
  // entirely when nothing changed or the dependency map hasn't been drawn yet.
  if (timeline && timeline.lines.length > 0) {
    blocks.push(h2('Master Timeline changes since last Wednesday'));
    for (const line of timeline.lines) blocks.push(bulletItem(line));
    const more = timeline.total - timeline.lines.length;
    blocks.push(paragraphWithLink(more > 0 ? `…and ${more} more. ` : '', 'Open the dependency map', timeline.pageUrl));
  }

  for (const { subsystem, updates, threadLink, imageCount } of contents) {
    blocks.push(h1(subsystem));

    // 3-column block: Deadlines | Complete | Incomplete
    blocks.push(
      columnList([
        [h2('Deadlines'), ...parseLines(updates.deadlines)],
        [boldParagraph('Complete'), ...parseLines(updates.complete)],
        [boldParagraph('Incomplete'), ...parseLines(updates.incomplete)],
      ])
    );

    blocks.push(h2('Logistical Updates'));
    blocks.push(...parseBullets(updates.logisticalUpdates));

    blocks.push(h2('Design Updates (design issues, PDR feedback, CAD updates/screenshots, etc.)'));
    blocks.push(...parseBullets(updates.designUpdates));

    blocks.push(h2('Manufacturing Updates'));
    blocks.push(...parseBullets(updates.manufacturingUpdates));

    blocks.push(h2('Overdue Items + Catchup Plan'));
    blocks.push(...parseBullets(updates.overdueItems));

    blocks.push(h2('14-day Look-Ahead Overview'));
    blocks.push(...parseBullets(updates.lookAhead));

    // Slack thread link — always include so people can verify source
    if (threadLink) {
      if (imageCount > 0) {
        blocks.push(
          paragraphWithLink(`📷 ${imageCount} image(s) posted in thread — `, 'view in Slack', threadLink)
        );
      } else {
        blocks.push(paragraphWithLink('💬 ', 'View source thread in Slack', threadLink));
      }
    } else {
      blocks.push(italicParagraph('⚠️ No update thread found for this subsystem this week'));
    }
  }

  return blocks;
}

// --- Notion block helpers -----------------------------------------------------

function h1(text: string) {
  return {
    object: 'block',
    type: 'heading_1',
    heading_1: { rich_text: [{ type: 'text', text: { content: text } }] },
  };
}

function h2(text: string) {
  return {
    object: 'block',
    type: 'heading_2',
    heading_2: { rich_text: [{ type: 'text', text: { content: text } }] },
  };
}

function boldParagraph(text: string) {
  return {
    object: 'block',
    type: 'paragraph',
    paragraph: {
      rich_text: [
        {
          type: 'text',
          text: { content: text },
          annotations: { bold: true },
        },
      ],
    },
  };
}

function italicParagraph(text: string) {
  return {
    object: 'block',
    type: 'paragraph',
    paragraph: {
      rich_text: [
        {
          type: 'text',
          text: { content: text },
          annotations: { italic: true, color: 'gray' },
        },
      ],
    },
  };
}

function paragraph(text: string) {
  return {
    object: 'block',
    type: 'paragraph',
    paragraph: { rich_text: text ? [{ type: 'text', text: { content: text } }] : [] },
  };
}

function paragraphWithLink(prefix: string, linkText: string, url: string) {
  return {
    object: 'block',
    type: 'paragraph',
    paragraph: {
      rich_text: [
        { type: 'text', text: { content: prefix } },
        { type: 'text', text: { content: linkText, link: { url } } },
      ],
    },
  };
}

function bulletItem(text: string) {
  return {
    object: 'block',
    type: 'bulleted_list_item',
    bulleted_list_item: { rich_text: [{ type: 'text', text: { content: text } }] },
  };
}

function numberedListItem(text: string) {
  return {
    object: 'block',
    type: 'numbered_list_item',
    numbered_list_item: { rich_text: text ? [{ type: 'text', text: { content: text } }] : [] },
  };
}

function columnList(columns: any[][]) {
  return {
    object: 'block',
    type: 'column_list',
    column_list: {
      children: columns.map((blocksInColumn) => ({
        object: 'block',
        type: 'column',
        column: {
          // Notion requires at least one child block per column
          children: blocksInColumn.length > 0 ? blocksInColumn : [paragraph('')],
        },
      })),
    },
  };
}

/**
 * Parse content that should become bulleted list items. Lines that already
 * start with "- " or "* " are treated as bullets; anything else is wrapped.
 * Empty input → a single empty paragraph (Notion needs something there).
 */
function parseBullets(text: string): any[] {
  if (!text.trim()) return [paragraph('')];
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.map((line) => bulletItem(line.replace(/^[-*]\s*/, '')));
}

/**
 * Parse content for the Deadlines/Complete/Incomplete columns — each line
 * becomes a plain bullet without preserving leading dashes.
 */
function parseLines(text: string): any[] {
  if (!text.trim()) return [];
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => bulletItem(line.replace(/^[-*]\s*/, '')));
}

import { escapeSlack } from '../utils/text.js';
import { resultUrl, type Answer, type CitedSource } from './answerer.js';
import { pageDate } from './search.js';

function sourceLine({ n, result }: CitedSource): string {
  const { page, chunk } = result;
  const parent = page.path.slice(0, -1).at(-1) ?? '';
  const where = page.source === 'code' ? [page.path[1], parent, chunk.heading?.replace(/L/g, '')] : page.source === 'slack' ? [] : [parent, page.revNumber ? `REV${page.revNumber}` : ''];
  const icon = page.source === 'slack' ? ':speech_balloon:' : page.source === 'code' ? ':computer:' : page.source === 'drive' ? ':open_file_folder:' : ':page_facing_up:';
  const date = page.source === 'notion' || page.source === 'drive' ? pageDate(page) : null;
  const meta = [...where, date, page.isHistorical ? 'older season' : ''].filter(Boolean).join(', ');
  const title = escapeSlack(page.title.replace(/\s+/g, ' ')).replace(/\|/g, '/').slice(0, 110);
  return `[${n}] ${icon} <${resultUrl(result)}|${title}>${meta ? `  _${escapeSlack(meta)}_` : ''}`;
}

/** One line, no backticks (they'd end the code span), and short enough for Slack's block limit. */
function queryLabel(query: string): string {
  const line = query.replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  return escapeSlack(line.length > 200 ? `${line.slice(0, 199)}…` : line);
}

/** Slack caps a section at 3000 characters; cut between lines so a link is never split. */
function linesUpTo(lines: string[], max = 2900): string {
  let out = '';
  for (const l of lines) {
    if (out.length + l.length + 1 > max) break;
    out += (out ? '\n' : '') + l;
  }
  return out;
}

/** The answer, then only the sources it used. `lookedUp` is shown when PERBot reworded the question. */
export function buildAnswerBlocks(answer: Answer, lookedUp?: string): any[] {
  const blocks: any[] = [{ type: 'section', text: { type: 'mrkdwn', text: answer.summary.slice(0, 2900) } }];
  const sources = answer.cited.length ? answer.cited : answer.closest;
  if (sources.length) {
    const lines = [...(answer.cited.length ? [] : ['Closest pages:']), ...sources.slice(0, 14).map(sourceLine)];
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: linesUpTo(lines) }] });
  }
  if (answer.web?.length) {
    const lines = answer.web.slice(0, 6).map((w) => `[W${w.n}] :globe_with_meridians: <${w.url.replace(/[<>|]/g, encodeURIComponent)}|${escapeSlack(w.title.replace(/[\s|]+/g, ' ')).slice(0, 90)}>`);
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: linesUpTo(['From the web, not team records:', ...lines]) }] });
  }
  if (answer.purchaseLinks.length) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `:package: ${linesUpTo(answer.purchaseLinks)}` }] });
  if (answer.note) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `:calendar: ${escapeSlack(answer.note)}` }] });
  if (lookedUp) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `Looked up: \`${queryLabel(lookedUp)}\`` }] });
  return blocks;
}

/**
 * Finds the actual request in an @PERBot message. People write context first and the question
 * last, often re-tagging the bot right before it; searching (or classifying) the whole message
 * buries the question.
 */

export interface MentionText {
  /** The whole message with user tags removed. */
  full: string;
  /** What was said after the last bot tag when that is a request on its own; otherwise `full`. */
  request: string;
}

function stripTags(text: string): string {
  return text
    .replace(/<@[^>]+>/g, ' ')
    .replace(/^\s*PERBot[:,\-]?\s*/i, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

const wordCount = (s: string): number => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

export function parseMention(raw: string, botUserId?: string): MentionText {
  const full = stripTags(raw);
  if (!botUserId) return { full, request: full };
  const tail = stripTags(raw.split(new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`)).at(-1) ?? '');
  // "how is the PCM wired? @PERBot please" — the tail isn't the request there.
  const standsAlone = wordCount(tail) >= 3 || (tail.includes('?') && wordCount(tail) >= 2);
  return { full, request: standsAlone ? tail : full };
}

/** Longer or multi-line messages, or ones with text before the request, need the question pulled out. */
export function needsExtraction({ full, request }: MentionText): boolean {
  return request !== full || full.length > 200 || full.includes('\n');
}

/** Shortens long text from the middle: the question is usually at the start or the end. */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.4);
  return `${text.slice(0, head)}\n[…]\n${text.slice(-(max - head))}`;
}

/**
 * Finds the actual request in an @PERBot message. People write context first and the question
 * last, often re-tagging the bot right before it; searching (or classifying) the whole message
 * buries the question.
 */

export interface MentionText {
  /** The whole message, with the bot's tag removed and other people's tags turned into names. */
  full: string;
  /** What was said after the last bot tag when that is a request on its own; otherwise `full`. */
  request: string;
}

const TAG = /<@([A-Z0-9]+)(?:\|([^>]*))?>/g;

/** User ids tagged in a message, without the bot's own. */
export function taggedUsers(raw: string, botUserId?: string): string[] {
  return [...new Set([...raw.matchAll(TAG)].map((m) => m[1]!))].filter((id) => id !== botUserId);
}

function stripTags(text: string, names: ReadonlyMap<string, string>, botUserId?: string): string {
  return text
    // "who is @Sam" has to stay "who is Sam", not "who is".
    .replace(TAG, (_, id: string, label?: string) => (id === botUserId ? ' ' : ` ${names.get(id) ?? label ?? ''} `))
    .replace(/ +([?.!,])/g, '$1')
    .replace(/^\s*PERBot[:,\-]?\s*/i, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

const wordCount = (s: string): number => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

export function parseMention(raw: string, botUserId?: string, names: ReadonlyMap<string, string> = new Map()): MentionText {
  const full = stripTags(raw, names, botUserId);
  if (!botUserId) return { full, request: full };
  const tail = stripTags(raw.split(new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`)).at(-1) ?? '', names, botUserId);
  // "how is the PCM wired? @PERBot please" — the tail isn't the request there.
  const standsAlone = wordCount(tail) >= 3 || (tail.includes('?') && wordCount(tail) >= 2);
  return { full, request: standsAlone ? tail : full };
}

/** Shortens long text from the middle: the question is usually at the start or the end. */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.4);
  return `${text.slice(0, head)}\n[…]\n${text.slice(-(max - head))}`;
}

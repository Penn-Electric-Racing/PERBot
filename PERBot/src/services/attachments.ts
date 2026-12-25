import { extractText, getDocumentProxy } from 'unpdf';
import mammoth from 'mammoth';
import { toFile } from 'openai';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { redactSecrets } from '../utils/redact.js';
import { contentTerms } from '../utils/text.js';
import { getOpenAIClient } from './llm.js';

/**
 * Files people attach to a question. Documents are read here and only the pages that matter are put in
 * front of the model (a full datasheet as page images costs more than the rest of the answer). Data
 * files are uploaded so the model can compute on every row, then deleted.
 */
export interface Attachment {
  name: string;
  kind: 'document' | 'data';
  /** Page texts of a document; a preview for data. */
  pages: string[];
  bytes: Buffer;
}

const DOCUMENT = /\.(?:pdf|docx|txt|md|log|json|xml|ya?ml|ini|cfg|c|h|cc|cpp|hpp|rs|py|ts|js|sql|dbc|kicad_\w+)$/i;
const DATA = /\.(?:csv|tsv|xlsx|xls)$/i;
const MAX_BYTES = 25_000_000;
const PAGE_CHARS = 3000;

export const isReadableFile = (file: any): boolean => DOCUMENT.test(file?.name ?? '') || DATA.test(file?.name ?? '');

function paginate(text: string): string[] {
  const pages: string[] = [];
  for (let i = 0; i < text.length; i += PAGE_CHARS) pages.push(text.slice(i, i + PAGE_CHARS));
  return pages;
}

export async function readAttachment(name: string, bytes: Buffer): Promise<Attachment> {
  if (DATA.test(name)) {
    const preview = /\.(?:csv|tsv)$/i.test(name) ? bytes.subarray(0, 4000).toString('utf8').split('\n').slice(0, 12).join('\n') : '(spreadsheet)';
    return { name, kind: 'data', pages: [redactSecrets(preview)], bytes };
  }
  let pages: string[];
  if (/\.pdf$/i.test(name)) {
    const { text } = await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: false });
    pages = text;
  } else if (/\.docx$/i.test(name)) pages = paginate((await mammoth.extractRawText({ buffer: bytes })).value);
  else pages = paginate(bytes.toString('utf8'));
  return { name, kind: 'document', pages: pages.map(redactSecrets), bytes };
}

export async function loadAttachments(files: any[]): Promise<{ attachments: Attachment[]; problems: string[] }> {
  const attachments: Attachment[] = [];
  const problems: string[] = [];
  for (const file of files.filter(isReadableFile).slice(0, 3)) {
    try {
      if (file.size > MAX_BYTES) {
        problems.push(`${file.name} is over 25 MB`);
        continue;
      }
      const res = await fetch(file.url_private_download ?? file.url_private, { headers: { Authorization: `Bearer ${config.slack.botToken}` }, signal: AbortSignal.timeout(30_000) });
      // Slack answers with its sign-in page, not an error, when it won't hand over a file.
      if (!res.ok || (res.headers.get('content-type') ?? '').startsWith('text/html')) throw new Error(`HTTP ${res.status}`);
      const read = await readAttachment(file.name, Buffer.from(await res.arrayBuffer()));
      if (!read.pages.some((p) => p.trim())) problems.push(`${file.name} has no readable text (a scan?); send screenshots of the pages that matter`);
      else attachments.push(read);
    } catch (err) {
      logger.warn('Could not read an attached file.', err);
      problems.push(`I couldn't open ${file.name}`);
    }
  }
  return { attachments, problems };
}

/** The pages that share the most (and the rarest) words with the question, in page order, plus page 1. */
export function relevantPages(pages: string[], question: string, maxChars: number): number[] {
  const terms = [...new Set(contentTerms(question))];
  const lower = pages.map((p) => p.toLowerCase());
  const weight = new Map(terms.map((t) => [t, Math.log(1 + pages.length / (1 + lower.filter((p) => p.includes(t)).length))]));
  const score = (i: number) => terms.reduce((s, t) => s + Math.min(3, lower[i]!.split(t).length - 1) * weight.get(t)!, 0);
  const order = [...pages.keys()].sort((a, b) => Number(b === 0) - Number(a === 0) || score(b) - score(a) || a - b);
  const picked: number[] = [];
  let used = 0;
  for (const i of order) {
    const size = Math.min(pages[i]!.length, 5000);
    if (used + size > maxChars) break;
    picked.push(i);
    used += size;
  }
  return picked.sort((a, b) => a - b);
}

const pageText = (a: Attachment, i: number): string => `--- ${a.name}, page ${i + 1} of ${a.pages.length} ---\n${a.pages[i]!.slice(0, 5000)}`;

export function describeAttachments(attachments: Attachment[], question: string): string {
  return attachments
    .map((a) => {
      if (a.kind === 'data') return `Attached data file "${a.name}" (open it with code_interpreter to compute on all of it). First rows:\n${a.pages[0]}`;
      const picked = relevantPages(a.pages, question, 28_000 / attachments.length);
      const all = picked.length === a.pages.length;
      return `Attached document "${a.name}", ${a.pages.length} pages${all ? '' : `; most relevant pages below, use read_file for others`}:\n${picked.map((i) => pageText(a, i)).join('\n')}`;
    })
    .join('\n\n');
}

export function readFilePages(attachments: Attachment[], name: string, from: number, find: string): string {
  const a = attachments.find((x) => x.name === name) ?? attachments[0];
  if (!a) return '(no such file)';
  if (find.trim()) {
    const needle = find.toLowerCase().trim();
    const hits = [...a.pages.keys()].filter((i) => a.pages[i]!.toLowerCase().includes(needle));
    return hits.length ? `"${find}" is on pages ${hits.slice(0, 30).map((i) => i + 1).join(', ')}\n${hits.slice(0, 3).map((i) => pageText(a, i)).join('\n')}` : `("${find}" is not in ${a.name})`;
  }
  const start = Math.max(0, Math.min(a.pages.length - 1, Math.floor(from) - 1 || 0));
  return a.pages.slice(start, start + 3).map((_, k) => pageText(a, start + k)).join('\n');
}

/** Uploads data files for code_interpreter. Call `cleanUp` when the answer is done. */
export async function uploadForCode(attachments: Attachment[]): Promise<{ ids: string[]; cleanUp: () => Promise<void> }> {
  const client = getOpenAIClient();
  const ids: string[] = [];
  for (const a of attachments.filter((x) => x.kind === 'data')) {
    ids.push((await client.files.create({ file: await toFile(a.bytes, a.name), purpose: 'user_data' })).id);
  }
  return {
    ids,
    cleanUp: async () => {
      for (const id of ids) await client.files.delete(id).catch((err) => logger.warn('Could not delete an uploaded file from OpenAI.', err));
    },
  };
}

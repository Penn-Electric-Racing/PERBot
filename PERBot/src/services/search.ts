import { oneRulebook } from '../utils/rulebooks.js';
import { config } from '../config.js';
import type { ChunkRecord, PageRecord, ParsedQuery, SearchResponse, SearchResult, SourceKind } from '../types.js';
import { bm25Query } from '../utils/bm25.js';
import { reciprocalRankFusion } from '../utils/rrf.js';
import { contentTerms, excerptAroundMatch, tokenize } from '../utils/text.js';
import { safePageText } from '../utils/redact.js';
import { addDays, teamToday } from '../utils/dates.js';
import type { LoadedIndex } from './index-store.js';
import { embedTexts, rerankResults } from './llm.js';

/**
 * Hybrid retrieval over chunks:
 *   query → (vector top-N, BM25 top-N) → reciprocal rank fusion → best chunk per page →
 *   title/path/recency boosts → Groq rerank of the top pages → top-K.
 *
 * `retrieve()` is the deterministic half (no LLM beyond the query embedding) so the eval
 * harness can score it on its own; `searchIndex()` adds the reranker and excerpts.
 */

const VECTOR_CANDIDATES = 80;
const BM25_CANDIDATES = 80;
const RERANK_CANDIDATES = 15;
/** Below this cosine, even the best chunk is probably not about the question. */
const WEAK_COSINE = 0.34;

/** PER acronyms → words, added to the lexical query at reduced weight (and the reverse). */
const GLOSSARY: Record<string, string[]> = {
  pcm: ['powertrain', 'control', 'module'],
  daq: ['data', 'acquisition'],
  daqdash: ['daq', 'dash', 'dashboard'],
  dash: ['dashboard', 'daqdash'],
  tsa: ['tractive', 'system', 'accumulator'],
  ts: ['tractive', 'system'],
  air: ['accumulator', 'isolation', 'relay'],
  airs: ['accumulator', 'isolation', 'relay'],
  bspd: ['brake', 'system', 'plausibility', 'device'],
  imd: ['insulation', 'monitoring', 'device'],
  ams: ['accumulator', 'management', 'system', 'bms'],
  bms: ['battery', 'management', 'system', 'ams'],
  lvbms: ['low', 'voltage', 'bms'],
  pdu: ['power', 'distribution', 'unit'],
  lv: ['low', 'voltage'],
  hv: ['high', 'voltage'],
  vd: ['vehicle', 'dynamics'],
  di: ['driver', 'interface'],
  moc: ['motor', 'controller'],
  mocs: ['motor', 'controllers'],
  rtds: ['ready', 'to', 'drive', 'sound'],
  sdc: ['shutdown', 'circuit'],
  ebs: ['emergency', 'brake', 'system'],
  hil: ['hardware', 'in', 'the', 'loop'],
  cfd: ['computational', 'fluid', 'dynamics'],
  fea: ['finite', 'element', 'analysis'],
  bom: ['bill', 'of', 'materials'],
  pefs: ['purchasing', 'procurement'],
  cdr: ['critical', 'design', 'review'],
  pdr: ['preliminary', 'design', 'review'],
  ses: ['structural', 'equivalency', 'spreadsheet'],
  fsae: ['formula', 'sae'],
  lec: ['lincoln', 'electric', 'competition'],
  '4wd': ['four', 'wheel', 'drive', 'awd'],
  awd: ['all', 'wheel', 'drive', '4wd'],
  tc: ['traction', 'control'],
  tv: ['torque', 'vectoring'],
  can: ['canbus'],
  canbus: ['can', 'bus'],
  dti: ['drivetrain', 'innovation', 'inverter'],
};

/**
 * Older docs say "motor controller" where REV12 docs say "inverter", so the old name alone ranks old
 * seasons first. One-way (the reverse pulls old pages into "inverter" questions), and skipped when
 * the question names an older REV.
 */
const MOTOR_CONTROLLER = /\b(?:motor controllers?|mocs?)\b/i;
const INVERTER_TERMS = ['inverter', 'inverters', 'dti'];
const INVERTER_WEIGHT = 0.6;

function namesOlderRev(query: string): boolean {
  const current = config.app.currentRev.replace(/\D/g, '');
  return [...query.matchAll(/\brev\s?(\d{1,2}|x)\b/gi)].some((m) => m[1] !== current);
}

/** Glossary keys that are also ordinary words; only expanded when typed in capitals ("AIR", "CAN"). */
const UPPERCASE_ONLY = new Set(['can', 'air', 'airs', 'di', 'ts', 'tc', 'tv', 'dash', 'ses']);

const HIGH_LEVEL_HINTS = ['high level', 'overview', 'intro', 'introduction', 'summary', 'where should i start', 'new member', 'guide', 'wiki', 'learn', 'onboarding'];
const NOTES_HINTS = ['latest notes', 'recent notes', 'meeting notes', 'meeting', 'notes', 'minutes', 'agenda', 'recent', 'latest', 'update', 'updates', 'this week', 'last week'];

export function parseQuery(input: string): ParsedQuery {
  const tokens = input.trim().split(/\s+/).filter(Boolean);
  const filters: ParsedQuery['filters'] = {};
  const remaining: string[] = [];

  for (const token of tokens) {
    const [rawKey, ...rest] = token.split(':');
    const value = rest.join(':').trim();
    const key = (rawKey ?? '').toLowerCase();
    if (!value) {
      remaining.push(token);
      continue;
    }
    if (key === 'season' || key === 'rev') {
      filters.season = value.toUpperCase().replace(/^(\d+)$/, 'REV$1');
      continue;
    }
    if (key === 'subsystem') {
      filters.subsystem = value.toLowerCase();
      continue;
    }
    if (key === 'historical') {
      filters.historical = /^(true|yes|1)$/i.test(value);
      continue;
    }
    if (key === 'source' || key === 'in') {
      const v = value.toLowerCase();
      if (v === 'notion' || v === 'drive' || v === 'slack' || v === 'code') {
        filters.source = v;
        continue;
      }
    }
    remaining.push(token);
  }

  return { raw: input, cleaned: remaining.join(' ').trim(), filters };
}

function passesFilters(parsed: ParsedQuery, page: PageRecord): boolean {
  const f = parsed.filters;
  if (f.source && page.source !== f.source) return false;
  if (f.historical !== undefined && page.isHistorical !== f.historical) return false;
  if (f.season) {
    const n = Number(f.season.replace(/\D/g, ''));
    const hay = page.pathText.toLowerCase();
    if (!(page.revNumber === n || hay.includes(f.season.toLowerCase()))) return false;
  }
  if (f.subsystem) {
    const hay = `${page.inferredSubsystem} ${page.pathText}`.toLowerCase();
    if (!hay.includes(f.subsystem)) return false;
  }
  return true;
}

export function expandTerms(query: string): Array<{ term: string; weight: number }> {
  const typed = tokenize(query);
  const out = new Map<string, number>();
  for (const t of typed) out.set(t, 1);
  const content = new Set(contentTerms(query));
  const joined = typed.join(' ');
  for (const [acronym, words] of Object.entries(GLOSSARY)) {
    const typedIt =
      content.has(acronym) &&
      (!UPPERCASE_ONLY.has(acronym) || new RegExp(`\\b${acronym.toUpperCase()}\\b`).test(query));
    if (typedIt) {
      for (const w of words) if (!out.has(w)) out.set(w, 0.4);
    } else if (words.length > 1 && joined.includes(words.join(' ')) && !out.has(acronym)) {
      out.set(acronym, 0.8);
    }
  }
  if (MOTOR_CONTROLLER.test(query) && !namesOlderRev(query)) {
    for (const w of INVERTER_TERMS) if (!out.has(w)) out.set(w, INVERTER_WEIGHT);
  }
  return [...out.entries()].map(([term, weight]) => ({ term, weight }));
}

/** Dot product over the first `n` dimensions, four at a time (V8 doesn't vectorize a plain loop). */
function dotAt(q: Float32Array, e: Int8Array, base: number, n: number): number {
  let a = 0, b = 0, c = 0, d = 0;
  let i = 0;
  for (; i + 3 < n; i += 4) {
    a += q[i]! * e[base + i]!;
    b += q[i + 1]! * e[base + i + 1]!;
    c += q[i + 2]! * e[base + i + 2]!;
    d += q[i + 3]! * e[base + i + 3]!;
  }
  for (; i < n; i++) a += q[i]! * e[base + i]!;
  return a + b + c + d;
}

const COARSE_DIMS = 256;
const SHORTLIST = 2500;

/**
 * Best chunks by cosine. text-embedding-3 vectors carry most of their meaning in the leading dimensions,
 * so those pick a generous shortlist and only that is scored in full. Scoring all of ~50k chunks took
 * 350 ms per phrase, and blocked every other search while it ran.
 */
export function vectorTop(loaded: Pick<LoadedIndex, 'embeddings' | 'scales' | 'dims'>, q: Float32Array, allowed: Uint8Array, topN: number, shortlist = SHORTLIST) {
  const { embeddings, scales, dims } = loaded;
  let ids: number[] = [];
  for (let c = 0; c < allowed.length; c++) if (allowed[c]) ids.push(c);
  if (dims > COARSE_DIMS && ids.length > shortlist) {
    const coarse = new Float32Array(ids.length);
    for (let k = 0; k < ids.length; k++) coarse[k] = dotAt(q, embeddings, ids[k]! * dims, COARSE_DIMS) * scales[ids[k]!]!;
    const cutoff = Float32Array.from(coarse).sort()[ids.length - shortlist]!;
    ids = ids.filter((_, k) => coarse[k]! >= cutoff);
  }
  const scored: Array<{ idx: number; score: number }> = [];
  for (const c of ids) {
    const score = dotAt(q, embeddings, c * dims, dims) * scales[c]!;
    if (score > 0.15) scored.push({ idx: c, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topN);
}

export interface RankedPage {
  page: PageRecord;
  chunk: ChunkRecord;
  chunkIdx: number;
  /** Chunk index (within the page) of the page's second-best matching chunk, if any. */
  secondChunkIndex?: number;
  score: number;
  semanticScore: number;
  lexicalScore: number;
  titleMatch: number;
}

/**
 * The date a page is about: parsed at index time from the title, else "12/5 Operations Meeting" plus
 * the year it was created, else the creation date for meeting notes and updates. Null for the rest:
 * a design doc's creation date says little about when its content applies.
 */
export function pageDate(page: PageRecord): string | null {
  const created = page.createdTime.slice(0, 10);
  // Typos and "9SLASH24SLASH29" titles parse to years that haven't happened.
  if (page.docDate && page.docDate.slice(0, 4) <= String(new Date().getUTCFullYear())) return page.docDate.slice(0, 10);
  if (!created) return null;
  const md = page.title.match(/^\s*(\d{1,2})\/(\d{1,2})(?!\d|\/)/);
  if (md && Number(md[1]) >= 1 && Number(md[1]) <= 12 && Number(md[2]) >= 1 && Number(md[2]) <= 31) {
    const rest = `${md[1]!.padStart(2, '0')}-${md[2]!.padStart(2, '0')}`;
    const year = Number(created.slice(0, 4));
    // Notes are made around the meeting, so take the year that puts the two closest together.
    const distance = (y: number) => Math.abs(Date.parse(`${y}-${rest}`) - Date.parse(created));
    const best = [year - 1, year, year + 1].filter((y) => !Number.isNaN(distance(y))).sort((a, b) => distance(a) - distance(b))[0];
    if (best) return `${best}-${rest}`;
  }
  return page.inferredDocType === 'meeting_notes' || /\b(meeting|notes|updates?|minutes|agenda)\b/i.test(page.title) ? created : null;
}

export interface DateWindow {
  since?: string;
  until?: string;
}

function inWindow(page: PageRecord, w: DateWindow): boolean {
  if (page.source === 'slack' || page.source === 'social') {
    // A thread counts for every day it was active, not only the day it was started.
    const [first, last] = [page.createdTime, page.lastEditedTime].map((t) => teamToday(new Date(t))) as [string, string];
    return (!w.since || last >= w.since) && (!w.until || first <= w.until);
  }
  const d = pageDate(page);
  return Boolean(d) && (!w.since || d! >= w.since) && (!w.until || d! <= w.until);
}

/** Deterministic ranking (query embedding aside): fused chunk scores → boosted page list. */
export function rankPages(loaded: LoadedIndex, parsed: ParsedQuery, queryEmbedding: Float32Array, window?: DateWindow): RankedPage[] {
  const queryText = parsed.cleaned || parsed.raw;
  const { index } = loaded;

  const allowed = new Uint8Array(index.chunks.length);
  const pageAllowed = new Map<string, boolean>();
  for (let c = 0; c < index.chunks.length; c++) {
    const pid = index.chunks[c]!.pageId;
    let ok = pageAllowed.get(pid);
    if (ok === undefined) {
      const page = loaded.pageById.get(pid);
      ok = page ? passesFilters(parsed, page) && (!window || inWindow(page, window)) : false;
      pageAllowed.set(pid, ok);
    }
    allowed[c] = ok ? 1 : 0;
  }

  const vec = vectorTop(loaded, queryEmbedding, allowed, VECTOR_CANDIDATES);
  const lex = bm25Query(loaded.bm25, expandTerms(queryText), BM25_CANDIDATES * 2)
    .filter((r) => allowed[r.idx])
    .slice(0, BM25_CANDIDATES);

  const vecScore = new Map(vec.map((v) => [v.idx, v.score]));
  const lexScore = new Map(lex.map((l) => [l.idx, l.score]));
  const fused = reciprocalRankFusion([vec.map((v) => String(v.idx)), lex.map((l) => String(l.idx))]);

  // Best chunk per page, with a little credit for a second matching chunk.
  const byPage = new Map<string, { best: number; bestScore: number; second: number; secondIdx?: number }>();
  for (const [key, score] of fused) {
    const idx = Number(key);
    const pid = index.chunks[idx]!.pageId;
    const cur = byPage.get(pid);
    if (!cur) byPage.set(pid, { best: idx, bestScore: score, second: 0 });
    else if (score > cur.bestScore) byPage.set(pid, { best: idx, bestScore: score, second: cur.bestScore, secondIdx: cur.best });
    else if (score > cur.second) {
      cur.second = score;
      cur.secondIdx = idx;
    }
  }

  const terms = contentTerms(queryText);
  const q = queryText.toLowerCase();
  const wantsHighLevel = HIGH_LEVEL_HINTS.some((h) => q.includes(h));
  const wantsNotes = NOTES_HINTS.some((h) => q.includes(h));
  const wantsHistorical = /\b(historical|old|older|previous|past|rev\s?\d{1,2}|history)\b/.test(q);

  const ranked: RankedPage[] = [];
  for (const [pid, agg] of byPage) {
    const page = loaded.pageById.get(pid)!;
    const chunk = index.chunks[agg.best]!;
    let score = agg.bestScore + 0.3 * agg.second;

    const titleTokens = new Set(tokenize(page.title));
    const ancestorTokens = new Set(tokenize(page.path.slice(0, -1).join(' ')));
    let titleHits = 0;
    let pathHits = 0;
    for (const t of terms) {
      if (titleTokens.has(t)) titleHits++;
      else if (ancestorTokens.has(t)) pathHits++;
    }
    const titleMatch = terms.length ? titleHits / terms.length : 0;
    const pathMatch = terms.length ? pathHits / terms.length : 0;
    score *= 1 + 0.6 * titleMatch + 0.15 * pathMatch;
    if (terms.length >= 2 && page.title.toLowerCase().includes(terms.join(' '))) score *= 1.25;

    if (page.kind === 'record') score *= 0.75;
    // Older-season pages are usually the wrong answer unless the person asked for history;
    // a page from the current or previous season gets a nudge (last season's docs are often
    // the most complete write-up of a subsystem that carried over).
    if (page.isHistorical) score *= wantsHistorical ? 1.05 : config.app.historicalPenalty;

    const docType = page.inferredDocType;
    if (docType === 'meeting_notes') score *= wantsNotes ? 1.1 : 0.9;
    if (wantsHighLevel && (docType === 'home' || docType === 'overview')) score *= 1.15;

    ranked.push({
      page,
      chunk,
      chunkIdx: agg.best,
      secondChunkIndex: agg.secondIdx !== undefined ? index.chunks[agg.secondIdx]!.chunkIndex : undefined,
      score,
      semanticScore: vecScore.get(agg.best) ?? 0,
      lexicalScore: lexScore.get(agg.best) ?? 0,
      titleMatch,
    });
  }

  ranked.sort((a, b) => b.score - a.score);
  return oneRulebook(ranked, queryText);
}

/** fused[0], reranked[0], fused[1], reranked[1], … with duplicates dropped. */
export function interleave(fused: RankedPage[], reranked: RankedPage[]): RankedPage[] {
  const out: RankedPage[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < Math.max(fused.length, reranked.length); i++) {
    for (const r of [fused[i], reranked[i]]) {
      if (r && !seen.has(r.page.id)) {
        seen.add(r.page.id);
        out.push(r);
      }
    }
  }
  return out;
}

/**
 * Folds the extra searches into the question's own ranking. The question keeps double weight and its
 * top hit (right ~90% of the time on the golden set); the others surface pages it missed.
 */
export function mergeRankings(main: RankedPage[], extras: RankedPage[][]): RankedPage[] {
  if (extras.every((e) => e.length === 0)) return main;
  const lists = [main, main, ...extras].map((l) => l.slice(0, 30));
  const byId = new Map<string, RankedPage>();
  for (const r of lists.flat()) if (!byId.has(r.page.id)) byId.set(r.page.id, r);
  const fused = reciprocalRankFusion(lists.map((l) => l.map((r) => r.page.id)));
  const merged = [...fused].sort((a, b) => b[1] - a[1]).map(([id]) => byId.get(id)!);
  return main[0] ? [main[0], ...merged.filter((r) => r.page.id !== main[0]!.page.id)] : merged;
}

export interface SearchOptions extends DateWindow {
  rerank?: boolean;
  topK?: number;
  /** The same question in other words (from the planner). */
  searches?: string[];
  /** Search only this source (the private index holds both Slack and code). */
  source?: SourceKind;
}

export async function searchIndex(loaded: LoadedIndex, rawQuery: string, opts: SearchOptions = {}): Promise<SearchResponse> {
  const within = (p: ParsedQuery): ParsedQuery => (opts.source ? { ...p, filters: { source: opts.source } } : p);
  const parsed = within(parseQuery(rawQuery));
  const queryText = parsed.cleaned || parsed.raw;
  const topK = opts.topK ?? config.app.topKResults;

  const extras = (opts.searches ?? []).map((s) => within(parseQuery(s))).filter((p) => p.cleaned);
  const vectors = await embedTexts([queryText, ...extras.map((p) => p.cleaned)]);
  if (!vectors[0]) throw new Error('Embedding returned empty result for query.');
  const all = [parsed, ...extras];
  const rank = (window?: DateWindow) => {
    const [main, ...rest] = all.map((p, i) => rankPages(loaded, p, vectors[i]!, window));
    return mergeRankings(main!, rest);
  };
  let ranked = rank();
  if (opts.since || opts.until) {
    // Pages from the window go first; the rest still follow in case the notes are undated.
    let dated = rank({ since: opts.since, until: opts.until }).slice(0, 5);
    if (dated.length < 2 && opts.since) {
      // Nothing written up yet: offer the most recent notes before the window, newest first.
      const before = rank({ since: addDays(opts.since, -28), until: opts.until });
      const have = new Set(dated.map((r) => r.page.id));
      const newest = before.filter((r) => !have.has(r.page.id)).slice(0, 10);
      newest.sort((a, b) => (pageDate(b.page) ?? '').localeCompare(pageDate(a.page) ?? ''));
      dated = [...dated, ...newest.slice(0, 4)];
    }
    const ids = new Set(dated.map((r) => r.page.id));
    ranked = [...dated, ...ranked.filter((r) => !ids.has(r.page.id))];
  }
  if (ranked.length === 0) return { results: [], weak: true };

  let ordered = ranked.slice(0, RERANK_CANDIDATES);
  if (opts.rerank !== false && ordered.length > 1) {
    const order = await rerankResults(
      queryText,
      ordered.map((r) => ({
        pageId: r.page.id,
        title: r.page.title,
        pathText: r.page.path.slice(0, -1).join(' › ') || r.page.source,
        text: r.chunk.text.slice(0, 900),
      }))
    );
    // Interleave instead of replacing: search's own #1 is right ~98% of the time on the golden
    // set and a reranker alone dropped that to 73%, but the reranker rescues pages search ranks
    // low (e.g. "REV12 Sensor List" at fused rank 10 for "document with all sensors on REV12").
    const byId = new Map(ordered.map((r) => [r.page.id, r]));
    const reranked = order.map((id) => byId.get(id)!).filter(Boolean);
    ordered = interleave(ordered, reranked);
  }

  const top = ordered.slice(0, topK);
  const best = top[0]!;
  const weak = best.semanticScore < WEAK_COSINE && best.titleMatch < 0.5;

  return {
    weak,
    results: top.map((r) => ({
      page: r.page,
      chunk: r.chunk,
      secondChunkIndex: r.secondChunkIndex,
      score: r.score,
      lexicalScore: r.lexicalScore,
      semanticScore: r.semanticScore,
      excerpt: excerptAroundMatch(safePageText(r.page.title, r.chunk.text), queryText),
    })),
  };
}

/**
 * What the answer model reads for one hit: the best chunk with the chunks around it, plus the
 * page's second-best matching chunk when it sits elsewhere on the page. Chunks are ~900 chars,
 * so the old "best + next" (capped at 1.6–2.6k) often cut off the actual answer.
 */
export function contextForResult(loaded: LoadedIndex, result: SearchResult, maxChars: number): string {
  // Chunks are stored in page order, so a page's k-th chunk is idxs[k].
  const idxs = loaded.chunkIdxByPage.get(result.page.id) ?? [];
  const k = result.chunk.chunkIndex;
  const picked = new Set<number>([k]);
  let used = result.chunk.text.length;
  const tryAdd = (j: number) => {
    const idx = idxs[j];
    if (idx === undefined || picked.has(j)) return false;
    const len = loaded.index.chunks[idx]!.text.length;
    if (used + len > maxChars) return false;
    picked.add(j);
    used += len;
    return true;
  };
  if (result.secondChunkIndex !== undefined) tryAdd(result.secondChunkIndex);
  // Grow outward from the best chunk: next, previous, next+1, previous-1, ...
  for (let step = 1; step < idxs.length; step++) {
    const a = tryAdd(k + step);
    const b = tryAdd(k - step);
    if (!a && !b && used >= maxChars * 0.8) break;
  }
  const ordered = [...picked].sort((x, y) => x - y);
  const parts: string[] = [];
  for (let i = 0; i < ordered.length; i++) {
    if (i > 0 && ordered[i]! !== ordered[i - 1]! + 1) parts.push('[…]');
    const idx = idxs[ordered[i]!];
    parts.push(idx === undefined ? result.chunk.text : loaded.index.chunks[idx]!.text);
  }
  const joined = safePageText(result.page.title, parts.join('\n\n'));
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}…` : joined;
}


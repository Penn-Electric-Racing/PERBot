import type OpenAI from 'openai';
import { citedRowLinks, lookupPurchases, purchasesAsSource } from '../purchasing/answer.js';
import type { PurchaseRecord } from '../purchasing/records.js';
import { config, hasOpenAI } from '../config.js';
import type { PageRecord, SearchResult, SourceKind } from '../types.js';
import { teamToday } from '../utils/dates.js';
import { logger } from '../utils/logger.js';
import { escapeSlack } from '../utils/text.js';
import { relevantCorrections, type Correction } from '../actions/corrections.js';
import { describeAttachments, readFilePages, uploadForCode, type Attachment } from './attachments.js';
import { catchUpInstructions, conversationsFor } from './catchup.js';
import type { LoadedIndex } from './index-store.js';
import { answerInstructions, getOpenAIClient, wellFormed } from './llm.js';
import type { MentionPlan, PlanSource } from './plan.js';
import { hasSource, privateIndex } from './privateIndex.js';
import { contextForResult, pageDate, searchIndex } from './search.js';
import { teammateHistory } from './teammates.js';
import { answerModel, currentMode, recordToolCost, recordUsage, TOOL_USD } from './usage.js';

/**
 * Answers a lookup. The plan's searches run first; then the answer model may look further (another
 * search, more of a page, purchasing rows) for a few rounds before it writes the reply. Every source
 * it sees gets one number for the whole conversation, so citations stay correct across rounds.
 */
type SearchPlace = Exclude<PlanSource, 'purchasing'>;

export interface ImageInput {
  data: Buffer;
  mimeType: string;
}

export interface AnswerRequest {
  plan: MentionPlan;
  asker?: string;
  images?: ImageInput[];
  files?: Attachment[];
  /** False in channels shared with people outside the team: no Slack history or code there. */
  allowPrivate: boolean;
  progress?: Progress;
}

/** Called while an answer is worked out, so the person waiting can see it. */
export interface Progress {
  status(text: string): void;
  partial(text: string): void;
}

/** A page from the web, cited as [W1]. */
export interface WebSource {
  n: number;
  url: string;
  title: string;
}

export interface CitedSource {
  n: number;
  result: SearchResult;
}

export interface Answer {
  summary: string;
  cited: CitedSource[];
  /** Nothing was cited: the closest pages found, offered as a starting point. */
  closest: CitedSource[];
  purchaseLinks: string[];
  web?: WebSource[];
  /** Plots the model drew. */
  plots?: Array<{ name: string; data: Buffer }>;
  model: string;
  /** Shown under the answer, e.g. how recent the Slack data is. */
  note?: string;
}

/** Where a search result points: code links go to the lines that matched. */
export function resultUrl(r: SearchResult): string {
  return r.page.source === 'code' && r.chunk.heading ? `${r.page.url}#${r.chunk.heading}` : r.page.url;
}

export function imageContent(images: ImageInput[]): OpenAI.Responses.ResponseInputImage[] {
  return images.map((i) => ({ type: 'input_image', image_url: `data:${i.mimeType};base64,${i.data.toString('base64')}`, detail: 'high' }));
}

class Sources {
  readonly list: CitedSource[] = [];
  readonly rows: PurchaseRecord[] = [];
  private readonly byPage = new Map<string, CitedSource>();
  private readonly homes = new Map<string, LoadedIndex>();

  constructor(private readonly docs: LoadedIndex, private readonly allowPrivate: boolean) {}

  places(): SearchPlace[] {
    return ['docs', ...(this.allowPrivate ? (['slack', 'code'] as const).filter((k) => hasSource(k)) : [])];
  }

  /**
   * Looks now, numbers later: searches run side by side, and calling the results in a fixed order keeps
   * source numbers matching the order the model reads them in.
   */
  async search(place: SearchPlace, query: string, opts: { searches?: string[]; since?: string; until?: string; topK: number; topChars: number; otherChars: number }): Promise<() => string> {
    if (!this.places().includes(place)) return () => `(${place} search is not available here)`;
    const index = place === 'docs' ? this.docs : privateIndex()!;
    const { results, weak } = await searchIndex(index, query, {
      topK: opts.topK,
      searches: opts.searches,
      // The answer model reads every hit itself. On the golden set reranking changed nothing for the better and cost 2-3 s a search.
      rerank: false,
      since: opts.since,
      until: opts.until,
      ...(place === 'docs' ? {} : { source: place as SourceKind }),
    });
    if (!results.length) return () => `(nothing found in ${place} for "${query}")`;
    return () => {
      const parts = results.map((r, i) => {
        const known = this.byPage.get(r.page.id);
        if (known && known.result.chunk.id === r.chunk.id) return `[${known.n}] ${r.page.title} (already shown above)`;
        const source = known ?? this.add(r, index);
        return this.format(source, contextForResult(index, r, i === 0 ? opts.topChars : opts.otherChars));
      });
      return `${weak ? '(low-confidence matches)\n' : ''}${parts.join('\n\n---\n\n')}`;
    };
  }

  /** Adds a page chosen without a search, for a catch-up. */
  include(page: PageRecord, index: LoadedIndex, text: string): string {
    const first = (index.chunkIdxByPage.get(page.id) ?? [])[0];
    if (first === undefined || this.byPage.has(page.id)) return '';
    return this.format(this.add({ page, chunk: index.index.chunks[first]!, score: 0 } as SearchResult, index), text);
  }

  /** Facts leads approved after PERBot got something wrong. */
  corrections(list: Correction[]): string {
    return list
      .map((c, i) => {
        const id = `correction:${c.at}:${i}`;
        const page = {
          id, source: 'slack', kind: 'doc', title: `Team correction from ${c.by}`, url: c.link, path: ['Slack', 'Team corrections', c.about], pathText: 'Team corrections',
          createdTime: c.at, lastEditedTime: c.at, revNumber: null, docDate: c.at.slice(0, 10), isHistorical: false, textLength: c.fact.length, inferredBranch: 'unknown', inferredSubsystem: 'unknown', inferredDocType: 'unknown',
        } as PageRecord;
        const chunk = { id, pageId: id, chunkIndex: 0, heading: null, text: c.fact, hash: '', scale: 0 };
        const { n } = this.add({ page, chunk, score: 0, lexicalScore: 0, semanticScore: 0, excerpt: '' }, this.docs);
        return `[${n}] TEAM CORRECTION, dated ${c.at.slice(0, 10)}, from ${c.by}, approved by a lead. About: ${c.about}\n${c.fact}`;
      })
      .join('\n\n');
  }

  title(n: number): string | undefined {
    return this.list.find((s) => s.n === n)?.result.page.title;
  }

  /** More of a source already shown, around `find` when given. */
  read(n: number, find: string): string {
    const source = this.list.find((s) => s.n === n);
    const index = source && this.homes.get(source.result.page.id);
    if (!source || !index) return `(there is no source [${n}])`;
    const chunks = (index.chunkIdxByPage.get(source.result.page.id) ?? []).map((i) => index.index.chunks[i]!);
    const needle = find.toLowerCase().trim();
    const hit = needle ? chunks.find((c) => c.text.toLowerCase().includes(needle)) : undefined;
    if (needle && !hit) return `("${find}" does not appear in [${n}], which has ${chunks.length} sections)`;
    return this.format(source, contextForResult(index, { ...source.result, chunk: hit ?? source.result.chunk, secondChunkIndex: undefined }, 14_000));
  }

  async purchases(question: string): Promise<string> {
    const result = await lookupPurchases(question, 20);
    // Rows are numbered across lookups, like the other sources.
    const offset = this.rows.length;
    this.rows.push(...result.rows);
    return purchasesAsSource(result, offset);
  }

  private add(result: SearchResult, index: LoadedIndex): CitedSource {
    const source = { n: this.list.length + 1, result };
    this.list.push(source);
    this.byPage.set(result.page.id, source);
    this.homes.set(result.page.id, index);
    return source;
  }

  private format({ n, result }: CitedSource, text: string): string {
    const { page, chunk } = result;
    const kind = page.source === 'slack' ? 'SLACK conversation' : page.source === 'code' ? 'CODE' : 'DOC';
    const tags = [
      kind,
      page.revNumber ? `REV${page.revNumber}` : null,
      page.isHistorical ? 'HISTORICAL (older season)' : null,
      page.source !== 'code' && pageDate(page) ? `dated ${pageDate(page)}` : null,
    ].filter(Boolean);
    const at = page.source === 'code' && chunk.heading ? ` (match at ${chunk.heading})` : '';
    return `[${n}] ${page.title}: ${tags.join(', ')}\nLocation: ${page.pathText}${at}\n${text}`;
  }
}

function tools(places: SearchPlace[], files: Attachment[]): OpenAI.Responses.FunctionTool[] {
  const fn = (name: string, description: string, properties: Record<string, unknown>): OpenAI.Responses.FunctionTool => ({
    type: 'function', name, description, strict: true,
    parameters: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties },
  });
  return [
    fn('search', 'Search the team\'s knowledge again with different words or in a different place.', {
      place: { type: 'string', enum: places },
      query: { type: 'string', description: 'Short and specific: names, part numbers, identifiers. Plain words only; operators like in:, after: or quotes do nothing.' },
      since: { type: 'string', description: 'YYYY-MM-DD to only see newer docs or messages, or an empty string. Not for code.' },
    }),
    fn('read_more', 'Read more of a source already shown, when the excerpt cuts off before the answer.', {
      source: { type: 'integer', description: 'The source number, e.g. 3 for [3].' },
      find: { type: 'string', description: 'Exact word or identifier to jump to, or an empty string.' },
    }),
    fn('purchases', 'Look up the team\'s orders: what was ordered, when, by whom, status, cost.', {
      question: { type: 'string', description: 'A standalone question.' },
    }),
    ...(files.some((f) => f.kind === 'document')
      ? [fn('read_file', 'Read more of an attached document: three pages from a page number, or every page containing a phrase.', {
          file: { type: 'string', enum: files.filter((f) => f.kind === 'document').map((f) => f.name) },
          page: { type: 'integer', description: 'First page to read. Ignored when find is set.' },
          find: { type: 'string', description: 'Exact phrase to find, or an empty string.' },
        })]
      : []),
  ];
}

/**
 * What the team's work and social channels say about the people and things in a chat message, so an
 * opinion or inside joke rests on something real. Docs are left out on purpose: Drive holds personal
 * reflections, interview notes and incident reports that don't belong in banter.
 */
export async function chatBackground(text: string, names: string[]): Promise<string> {
  const index = privateIndex();
  if (!index) return '';
  const people = teammateHistory(index, [text, ...names].join(' '));
  const look = async (source: 'slack' | 'social'): Promise<string[]> => {
    if (!hasSource(source)) return [];
    const { results } = await searchIndex(index, text, { topK: 5, searches: names.slice(0, 4), rerank: false, source });
    return results.map((r) => `${source === 'social' ? 'SOCIAL CHANNEL' : 'WORK CHANNEL'} ${r.page.title}\n${contextForResult(index, r, 1200).slice(0, 1600)}`);
  };
  try {
    const found = await Promise.all([look('social'), look('slack')]);
    return [people, ...found.flat()].filter(Boolean).join('\n\n---\n\n');
  } catch (err) {
    logger.warn('Could not search Slack for a chat reply; replying with less background.', err);
    return people;
  }
}

export async function answerLookup(docs: LoadedIndex, req: AnswerRequest): Promise<Answer> {
  const { plan, asker, images = [], files = [], progress } = req;
  const { question, since, until } = plan;
  const sources = new Sources(docs, req.allowPrivate);
  const places = sources.places();
  const wanted = plan.sources.filter((s): s is SearchPlace => s !== 'purchasing' && places.includes(s));
  if (!wanted.length) wanted.push('docs');

  const checkingCorrections: Promise<Correction[]> = req.allowPrivate
    ? relevantCorrections(question).catch((err) => {
        logger.warn('Could not check saved corrections.', err);
        return [];
      })
    : Promise.resolve([]);
  progress?.status(`Checking ${placeNames([...wanted, ...(plan.sources.includes('purchasing') ? ['purchasing' as const] : [])])}…`);
  const lookups = await Promise.all([
    ...wanted.map(async (place): Promise<() => string> => {
      const main = place === 'docs';
      const results = await sources.search(place, question, {
        searches: plan.searches, since, until,
        topK: main ? config.app.maxResultsToSummarize + 2 : 5,
        topChars: main ? config.answers.topSourceChars : 3500,
        otherChars: main ? config.answers.otherSourceChars : 2200,
      });
      return () => `## ${place}\n${results()}`;
    }),
    ...(plan.sources.includes('purchasing')
      ? [sources.purchases(question).then((t) => () => `## purchasing database\n${t}`, (err) => {
          logger.warn('Purchasing lookup failed; answering without it.', err);
          return () => '## purchasing database\n(unavailable right now)';
        })]
      : []),
  ]);
  const known = await checkingCorrections;
  const corrected = known.length ? `## corrections\n${sources.corrections(known)}\n\n` : '';
  const first = lookups.map((show) => show());

  const closest = () => sources.list.slice(0, 3);
  if (!hasOpenAI()) {
    return { summary: 'Here are the closest pages. (Set `OPENAI_API_KEY` for PERBot to write an answer.)', cited: [], closest: closest(), purchaseLinks: [], model: 'none' };
  }

  const model = await answerModel();
  const rounds = (await currentMode()) === 'minimal' ? 0 : plan.quick ? Math.min(1, config.answers.maxLookupRounds) : config.answers.maxLookupRounds;
  const effort = plan.quick ? 'low' : config.answers.reasoningEffort;
  const input: OpenAI.Responses.ResponseInputItem[] = [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: wellFormed(`Question: ${question}\n${images.length ? `\nThe question comes with ${images.length} image(s), attached here.\n` : ''}${files.length ? `\n${describeAttachments(files, question)}\n` : ''}\nWhat the first lookups found:\n\n${corrected}${first.join('\n\n')}`) },
        ...imageContent(images),
      ],
    },
  ];
  const full = (await currentMode()) !== 'minimal';
  const web = config.answers.webSearch && full && (plan.web || !plan.quick);
  const compute = config.answers.codeInterpreter && full && (plan.compute || files.some((f) => f.kind === 'data'));
  const instructions = answerInstructions({ today: teamToday(), asker, since, until, places, canLookFurther: rounds > 0, web: web ? (plan.web ? 'expected' : 'allowed') : 'off', compute });
  const uploads = compute && files.length ? await uploadForCode(files) : null;
  const available: OpenAI.Responses.Tool[] = [
    ...tools(places, files),
    ...(web ? [{ type: 'web_search' as const, search_context_size: 'low' as const }] : []),
    ...(compute ? [{ type: 'code_interpreter' as const, container: { type: 'auto' as const, ...(uploads?.ids.length ? { file_ids: uploads.ids } : {}) } }] : []),
  ];

  const extras = new Extras();
  let text = '';
  try {
    for (let round = 0; round <= rounds; round++) {
      const response = await respond(
        {
          model, instructions, input,
          tools: available,
          ...(web || compute ? { max_tool_calls: 8 } : {}),
          tool_choice: round < rounds ? 'auto' : 'none',
          reasoning: { effort: effort as 'low' | 'medium' | 'high' },
          max_output_tokens: 6000,
        },
        progress
      );
      text = await extras.take(response);
      const calls = response.output.filter((o): o is OpenAI.Responses.ResponseFunctionToolCall => o.type === 'function_call');
      if (!calls.length) break;
      input.push(...(response.output as OpenAI.Responses.ResponseInputItem[]));
      progress?.status(describeLookup(calls[0]!, sources));
      const results = await Promise.all(calls.map((call, i) => (i < 5 ? runTool(sources, places, files, call) : () => '(too many lookups at once)')));
      for (const [i, call] of calls.entries()) input.push({ type: 'function_call_output', call_id: call.call_id, output: wellFormed(results[i]!()) });
    }
  } finally {
    await uploads?.cleanUp();
  }

  return { ...finished(text, sources, model, extras.web.length || files.length || images.length ? () => [] : closest), web: extras.web, plots: await extras.plots() };
}

function finished(text: string, sources: Sources, model: string, closest: () => CitedSource[]): Answer {
  const used = new Set([...text.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])));
  const cited = sources.list.filter((s) => used.has(s.n));
  const purchaseLinks = citedRowLinks(text, sources.rows, 'P');
  return {
    summary: text || 'I found related pages but could not write an answer. Try asking again.',
    cited,
    closest: cited.length || purchaseLinks.length ? [] : closest(),
    purchaseLinks,
    model,
  };
}

const PLACE_NAMES: Record<PlanSource, string> = { docs: 'the docs', purchasing: 'orders', slack: 'Slack', code: 'the code' };

function placeNames(places: PlanSource[]): string {
  const names = places.map((p) => PLACE_NAMES[p]);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? 'the docs';
}

/** Model- and page-written text shown in Slack: one short line that can't tag anyone or break formatting. */
const inline = (text: string): string => escapeSlack(text.replace(/[*_`~@\s]+/g, ' ').trim().slice(0, 70));

function describeLookup(call: OpenAI.Responses.ResponseFunctionToolCall, sources: Sources): string {
  try {
    const args = JSON.parse(call.arguments) as Record<string, unknown>;
    if (call.name === 'search') return `Searching ${PLACE_NAMES[args.place as PlanSource] ?? 'the docs'} for “${inline(String(args.query))}”…`;
    if (call.name === 'read_more') return `Reading ${inline(sources.title(Number(args.source)) ?? 'a source')}…`;
    if (call.name === 'read_file') return `Reading ${inline(String(args.file))}…`;
    if (call.name === 'purchases') return 'Checking orders…';
  } catch {
    // Fall through to the generic text.
  }
  return 'Looking further…';
}

const outputText = (response: OpenAI.Responses.Response): string =>
  response.output
    .flatMap((o) => (o.type === 'message' ? o.content : []))
    .map((c) => (c.type === 'output_text' ? c.text : ''))
    .join('')
    .trim();

/** The model links web pages inline; Slack shows that as raw markdown, so links become [W1] markers. */
const WEB_LINK = /\s*\(?\[[^\]\n]*\]\((https?:\/\/[^)\s]+)\)\)?/g;
const withoutWebLinks = (text: string): string => text.replace(WEB_LINK, '');
const plainUrl = (url: string): string => url.replace(/[?&]utm_source=openai$/, '').replace(/([?&])utm_source=openai&/, '$1');

/** What OpenAI's own tools add to an answer: web pages to cite, plots to post, and their cost. */
export class Extras {
  readonly web: WebSource[] = [];
  private readonly files = new Map<string, { container: string; name: string }>();
  private readonly containers = new Set<string>();

  /** The response's text with web links numbered. */
  async take(response: OpenAI.Responses.Response): Promise<string> {
    let usd = 0;
    const titles = new Map<string, string>();
    for (const item of response.output) {
      if (item.type === 'web_search_call') usd += TOOL_USD.web_search;
      else if (item.type === 'code_interpreter_call' && !this.containers.has(item.container_id)) {
        this.containers.add(item.container_id);
        usd += TOOL_USD.code_interpreter;
      } else if (item.type === 'message') {
        for (const part of item.content) {
          if (part.type !== 'output_text') continue;
          for (const a of part.annotations) {
            if (a.type === 'url_citation') titles.set(plainUrl(a.url), a.title);
            else if (a.type === 'container_file_citation') this.files.set(a.file_id, { container: a.container_id, name: a.filename });
          }
        }
      }
    }
    await recordToolCost(usd);
    return outputText(response)
      .replace(WEB_LINK, (_, raw: string) => {
        const url = plainUrl(raw);
        // A link that isn't a citation wasn't necessarily opened, so it isn't offered as a source.
        if (!titles.has(url)) return '';
        let source = this.web.find((w) => w.url === url);
        if (!source) this.web.push((source = { n: this.web.length + 1, url, title: titles.get(url) || new URL(url).hostname }));
        return ` [W${source.n}]`;
      })
      .replace(/\s*!?\[[^\]\n]*\]\(sandbox:[^)]*\)/g, '')
      .trim();
  }

  async plots(): Promise<Array<{ name: string; data: Buffer }>> {
    const out: Array<{ name: string; data: Buffer }> = [];
    for (const [id, f] of [...this.files].filter(([, x]) => /\.(?:png|jpe?g)$/i.test(x.name)).slice(0, 3)) {
      try {
        const res = await getOpenAIClient().containers.files.content.retrieve(id, { container_id: f.container });
        out.push({ name: f.name, data: Buffer.from(await res.arrayBuffer()) });
      } catch (err) {
        logger.warn('Could not fetch a plot.', err);
      }
    }
    return out;
  }
}

/** Streams a response so the answer can be shown while it is being written. */
async function respond(body: OpenAI.Responses.ResponseCreateParamsNonStreaming, progress?: Progress): Promise<OpenAI.Responses.Response> {
  const stream = await getOpenAIClient().responses.create({ ...body, stream: true }, { signal: AbortSignal.timeout(90_000), maxRetries: 1 });
  let text = '';
  for await (const event of stream) {
    if (event.type === 'response.output_text.delta') {
      text += event.delta;
      progress?.partial(withoutWebLinks(text));
    } else if (event.type === 'response.web_search_call.searching') {
      progress?.status('Searching the web…');
    } else if (event.type === 'response.code_interpreter_call.in_progress') {
      progress?.status('Running the numbers…');
    } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      await recordUsage(String(body.model), event.response.usage);
      return event.response;
    } else if (event.type === 'response.failed') {
      throw new Error(`OpenAI could not answer: ${event.response.error?.message ?? 'unknown error'}`);
    } else if (event.type === 'error') {
      throw new Error(`OpenAI stream error: ${event.message}`);
    }
  }
  throw new Error('OpenAI stream ended without a response.');
}

/** "Catch me up": everything said in the topic's channels in the period, plus dated docs and orders. */
export async function answerCatchUp(docs: LoadedIndex, req: AnswerRequest): Promise<Answer> {
  const { plan, asker, progress } = req;
  const today = teamToday();
  const since = plan.since ?? today;
  const until = plan.until ?? today;
  const channels = plan.channels ?? [];
  const sources = new Sources(docs, req.allowPrivate);
  const slack = sources.places().includes('slack') ? privateIndex() : null;
  const topic = channels.length ? plan.question : `${plan.question} ${config.app.currentRev} updates meeting notes`;
  progress?.status(`Reading ${slack ? (channels.length ? channels.map((c) => `#${c}`).join(', ') : 'the work channels') : 'the docs'} since ${since}…`);

  const said = slack ? conversationsFor(slack, channels, since, until) : [];
  const parts = said.map((c) => sources.include(c.page, slack!, c.text));
  const window = { since, until, searches: plan.searches };
  const [notes, elsewhere, orders] = await Promise.all([
    sources.search('docs', topic, { ...window, topK: 6, topChars: 4000, otherChars: 3000 }).then((show) => show()),
    // A topic also comes up outside its own channels.
    slack && channels.length ? sources.search('slack', plan.question, { ...window, topK: 6, topChars: 1800, otherChars: 1800 }).then((show) => show()) : '',
    channels.length
      ? sources.purchases(`${plan.question}: orders placed or received from ${since} to ${until}`).catch((err) => {
          logger.warn('Purchasing lookup failed; catching up without it.', err);
          return '(unavailable right now)';
        })
      : '',
  ]);
  const model = await answerModel();
  logger.info(`Catch-up ${since}..${until} channels=${channels.join(',') || 'all'} conversations=${said.length} model=${model}`);
  progress?.status(`Read ${said.length} conversation${said.length === 1 ? '' : 's'}. Writing it up…`);
  const response = await respond(
    {
      model,
      instructions: catchUpInstructions({ since, until, asker, channels, slack: Boolean(slack) }),
      input: wellFormed(
        `Request: ${plan.question}\n\n## slack, newest first\n${parts.filter(Boolean).join('\n\n---\n\n') || '(nothing)'}\n\n## slack, other channels\n${elsewhere || '(not searched)'}\n\n## docs (check each date; some may be older than the period)\n${notes}\n\n## purchasing database\n${orders || '(not searched)'}`
      ),
      reasoning: { effort: 'low' },
      max_output_tokens: 5000,
    },
    progress
  );
  const answer = finished(outputText(response), sources, model, () => []);
  const asOf = slack && new Date(slack.index.generatedAt).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return { ...answer, note: `${since} to ${until}${asOf ? `, Slack as of ${asOf}` : ''}` };
}

async function runTool(sources: Sources, places: SearchPlace[], files: Attachment[], call: OpenAI.Responses.ResponseFunctionToolCall): Promise<() => string> {
  try {
    const args = JSON.parse(call.arguments) as Record<string, unknown>;
    logger.info(`Lookup ${call.name} ${call.arguments.slice(0, 160)}`);
    if (call.name === 'search') {
      const place = places.find((p) => p === args.place) ?? 'docs';
      const since = place !== 'code' && /^\d{4}-\d{2}-\d{2}$/.test(String(args.since)) ? String(args.since) : undefined;
      return await sources.search(place, String(args.query ?? '').slice(0, 300), { since, topK: 5, topChars: 3500, otherChars: 2000 });
    }
    if (call.name === 'read_more') return () => sources.read(Number(args.source), String(args.find ?? '').slice(0, 100));
    if (call.name === 'read_file') return () => readFilePages(files, String(args.file), Number(args.page), String(args.find ?? '').slice(0, 100));
    if (call.name === 'purchases') {
      const rows = await sources.purchases(String(args.question ?? '').slice(0, 600));
      return () => rows;
    }
    return () => '(unknown lookup)';
  } catch (err) {
    logger.warn(`Lookup ${call.name} failed.`, err);
    return () => '(that lookup failed; answer from what you have)';
  }
}

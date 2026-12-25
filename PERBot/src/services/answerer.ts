import type OpenAI from 'openai';
import { citedRowLinks, lookupPurchases, purchasesAsSource } from '../purchasing/answer.js';
import type { PurchaseRecord } from '../purchasing/records.js';
import { config, hasOpenAI } from '../config.js';
import type { PageRecord, SearchResult, SourceKind } from '../types.js';
import { teamToday } from '../utils/dates.js';
import { logger } from '../utils/logger.js';
import { escapeSlack } from '../utils/text.js';
import { catchUpInstructions, conversationsFor } from './catchup.js';
import type { LoadedIndex } from './index-store.js';
import { answerInstructions, getOpenAIClient, wellFormed } from './llm.js';
import type { MentionPlan, PlanSource } from './plan.js';
import { hasSource, privateIndex } from './privateIndex.js';
import { contextForResult, pageDate, searchIndex } from './search.js';
import { answerModel, currentMode, recordUsage } from './usage.js';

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
  /** False in channels shared with people outside the team: no Slack history or code there. */
  allowPrivate: boolean;
  progress?: Progress;
}

/** Called while an answer is worked out, so the person waiting can see it. */
export interface Progress {
  status(text: string): void;
  partial(text: string): void;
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

  async search(place: SearchPlace, query: string, opts: { searches?: string[]; since?: string; until?: string; topK: number; topChars: number; otherChars: number }): Promise<string> {
    if (!this.places().includes(place)) return `(${place} search is not available here)`;
    const index = place === 'docs' ? this.docs : privateIndex()!;
    const { results, weak } = await searchIndex(index, query, {
      topK: opts.topK,
      searches: opts.searches,
      since: opts.since,
      until: opts.until,
      ...(place === 'docs' ? {} : { source: place as SourceKind }),
    });
    if (!results.length) return `(nothing found in ${place} for "${query}")`;
    const parts = results.map((r, i) => {
      const known = this.byPage.get(r.page.id);
      if (known && known.result.chunk.id === r.chunk.id) return `[${known.n}] ${r.page.title} (already shown above)`;
      const source = known ?? this.add(r, index);
      return this.format(source, contextForResult(index, r, i === 0 ? opts.topChars : opts.otherChars));
    });
    return `${weak ? '(low-confidence matches)\n' : ''}${parts.join('\n\n---\n\n')}`;
  }

  /** Adds a page chosen without a search, for a catch-up. */
  include(page: PageRecord, index: LoadedIndex, text: string): string {
    const first = (index.chunkIdxByPage.get(page.id) ?? [])[0];
    if (first === undefined || this.byPage.has(page.id)) return '';
    return this.format(this.add({ page, chunk: index.index.chunks[first]!, score: 0 } as SearchResult, index), text);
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

function tools(places: SearchPlace[]): OpenAI.Responses.FunctionTool[] {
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
  ];
}

export async function answerLookup(docs: LoadedIndex, req: AnswerRequest): Promise<Answer> {
  const { plan, asker, images = [], progress } = req;
  const { question, since, until } = plan;
  const sources = new Sources(docs, req.allowPrivate);
  const places = sources.places();
  const wanted = plan.sources.filter((s): s is SearchPlace => s !== 'purchasing' && places.includes(s));
  if (!wanted.length) wanted.push('docs');

  progress?.status(`Checking ${placeNames([...wanted, ...(plan.sources.includes('purchasing') ? ['purchasing' as const] : [])])}…`);
  const first = await Promise.all([
    ...wanted.map(async (place) => {
      const main = place === 'docs';
      const text = await sources.search(place, question, {
        searches: plan.searches, since, until,
        topK: main ? config.app.maxResultsToSummarize : 5,
        topChars: main ? config.answers.topSourceChars : 3500,
        otherChars: main ? config.answers.otherSourceChars : 2200,
      });
      return `## ${place}\n${text}`;
    }),
    ...(plan.sources.includes('purchasing')
      ? [sources.purchases(question).then((t) => `## purchasing database\n${t}`, (err) => {
          logger.warn('Purchasing lookup failed; answering without it.', err);
          return '## purchasing database\n(unavailable right now)';
        })]
      : []),
  ]);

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
        { type: 'input_text', text: wellFormed(`Question: ${question}\n${images.length ? `\nThe question comes with ${images.length} image(s), attached here.\n` : ''}\nWhat the first lookups found:\n\n${first.join('\n\n')}`) },
        ...imageContent(images),
      ],
    },
  ];
  const instructions = answerInstructions({ today: teamToday(), asker, since, until, places, canLookFurther: rounds > 0 });

  let text = '';
  for (let round = 0; round <= rounds; round++) {
    const response = await respond(
      {
        model, instructions, input,
        tools: tools(places),
        tool_choice: round < rounds ? 'auto' : 'none',
        reasoning: { effort: effort as 'low' | 'medium' | 'high' },
        max_output_tokens: 6000,
      },
      progress
    );
    text = outputText(response);
    const calls = response.output.filter((o): o is OpenAI.Responses.ResponseFunctionToolCall => o.type === 'function_call');
    if (!calls.length) break;
    input.push(...(response.output as OpenAI.Responses.ResponseInputItem[]));
    progress?.status(describeLookup(calls[0]!, sources));
    // In order, not in parallel, so source numbers match the order the model reads them in.
    for (const [i, call] of calls.entries()) {
      input.push({ type: 'function_call_output', call_id: call.call_id, output: i < 4 ? wellFormed(await runTool(sources, places, call)) : '(too many lookups at once)' });
    }
  }

  return finished(text, sources, model, closest);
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

/** Streams a response so the answer can be shown while it is being written. */
async function respond(body: OpenAI.Responses.ResponseCreateParamsNonStreaming, progress?: Progress): Promise<OpenAI.Responses.Response> {
  const stream = await getOpenAIClient().responses.create({ ...body, stream: true }, { signal: AbortSignal.timeout(90_000), maxRetries: 1 });
  let text = '';
  for await (const event of stream) {
    if (event.type === 'response.output_text.delta') {
      text += event.delta;
      progress?.partial(text);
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
    sources.search('docs', topic, { ...window, topK: 6, topChars: 4000, otherChars: 3000 }),
    // A topic also comes up outside its own channels.
    slack && channels.length ? sources.search('slack', plan.question, { ...window, topK: 6, topChars: 1800, otherChars: 1800 }) : '',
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

async function runTool(sources: Sources, places: SearchPlace[], call: OpenAI.Responses.ResponseFunctionToolCall): Promise<string> {
  try {
    const args = JSON.parse(call.arguments) as Record<string, unknown>;
    logger.info(`Lookup ${call.name} ${call.arguments.slice(0, 160)}`);
    if (call.name === 'search') {
      const place = places.find((p) => p === args.place) ?? 'docs';
      const since = place !== 'code' && /^\d{4}-\d{2}-\d{2}$/.test(String(args.since)) ? String(args.since) : undefined;
      return await sources.search(place, String(args.query ?? '').slice(0, 300), { since, topK: 5, topChars: 3500, otherChars: 2000 });
    }
    if (call.name === 'read_more') return sources.read(Number(args.source), String(args.find ?? '').slice(0, 100));
    if (call.name === 'purchases') return await sources.purchases(String(args.question ?? '').slice(0, 600));
    return '(unknown lookup)';
  } catch (err) {
    logger.warn(`Lookup ${call.name} failed.`, err);
    return '(that lookup failed; answer from what you have)';
  }
}

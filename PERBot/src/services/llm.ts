import OpenAI from 'openai';
import { config, hasGroq, hasOpenAI } from '../config.js';
import { logger } from '../utils/logger.js';
import { clipMiddle, needsExtraction, type MentionText } from './mention.js';

/** Embedding requests carry up to this many inputs (OpenAI allows 2048; chunks are ≤ ~400 tokens). */
const EMBEDDING_BATCH_SIZE = 100;
const MAX_EMBED_RETRIES = 8;

let openaiClient: OpenAI | null = null;
let groqClient: OpenAI | null = null;

export function getOpenAIClient(): OpenAI {
  if (!hasOpenAI()) {
    throw new Error('OPENAI_API_KEY is not configured. Embeddings are required for search to function.');
  }
  if (!openaiClient) openaiClient = new OpenAI({ apiKey: config.openai.apiKey });
  return openaiClient;
}

/** The "Groq client" is the OpenAI SDK pointed at Groq's OpenAI-compatible endpoint. */
function getGroqClient(): OpenAI {
  if (!hasGroq()) throw new Error('GROQ_API_KEY is not configured.');
  if (!groqClient) {
    groqClient = new OpenAI({ apiKey: config.groq.apiKey, baseURL: 'https://api.groq.com/openai/v1' });
  }
  return groqClient;
}

/**
 * Drops lone UTF-16 surrogates. Page text gets cut at fixed lengths, which can split an emoji;
 * a half surrogate makes the request body invalid JSON and OpenAI rejects it with a 400.
 */
export function wellFormed(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeInPlace(vec: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i]! * vec[i]!;
  const mag = Math.sqrt(sum);
  if (mag > 0) for (let i = 0; i < vec.length; i++) vec[i] = vec[i]! / mag;
  return vec;
}

async function createEmbeddingWithRetry(openai: OpenAI, texts: string[]) {
  let attempt = 0;
  while (true) {
    try {
      return await openai.embeddings.create({
        model: config.openai.embeddingModel,
        input: texts,
        encoding_format: 'float',
        dimensions: config.openai.embeddingDims,
      });
    } catch (err: unknown) {
      const status = (err as { status?: number })?.status;
      const message = String((err as { message?: string })?.message || '');
      const cause = (err as { cause?: { code?: string } })?.cause;
      const isRetryable =
        status === 429 ||
        (status !== undefined && status >= 500) ||
        message.includes('Rate limit') ||
        cause?.code === 'ECONNRESET' ||
        cause?.code === 'ENOTFOUND' ||
        cause?.code === 'ETIMEDOUT';

      if (!isRetryable || attempt >= MAX_EMBED_RETRIES) throw err;

      const delay = Math.min(90_000, 2_000 * 2 ** attempt);
      logger.warn(`Embedding request failed (${status ?? cause?.code ?? 'network'}). Retry ${attempt + 1}/${MAX_EMBED_RETRIES} in ${delay}ms`);
      await sleep(delay);
      attempt += 1;
    }
  }
}

/** Unit-normalized embeddings, in input order. */
export async function embedTexts(
  texts: string[],
  onBatch?: (done: number, total: number) => void
): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  const openai = getOpenAIClient();
  const out: Float32Array[] = [];
  const totalBatches = Math.ceil(texts.length / EMBEDDING_BATCH_SIZE);

  for (let i = 0; i < texts.length; i += EMBEDDING_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBEDDING_BATCH_SIZE);
    const response = await createEmbeddingWithRetry(openai, batch);
    for (const item of response.data) out.push(normalizeInPlace(Float32Array.from(item.embedding)));
    onBatch?.(Math.floor(i / EMBEDDING_BATCH_SIZE) + 1, totalBatches);
  }
  return out;
}

export async function embedQuery(text: string): Promise<Float32Array> {
  const vectors = await embedTexts([text]);
  if (!vectors[0]) throw new Error('Embedding returned empty result for query.');
  return vectors[0];
}

// ---------------------------------------------------------------------------------------------
// Reranker (Groq)
// ---------------------------------------------------------------------------------------------

export interface RerankCandidate {
  pageId: string;
  title: string;
  pathText: string;
  text: string;
}

/** Parses `[{"i":2},{"i":0}]` (preferred) or a bare `[2,0]` into an index list. */
function parseIndexList(raw: string, n: number): number[] | null {
  const cleaned = raw.replace(/```[a-z]*\n?/g, '').replace(/```/g, '').trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start === -1 || end === -1) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const out: number[] = [];
  for (const item of parsed) {
    const v = typeof item === 'number' ? item : typeof item === 'object' && item ? (item as { i?: unknown }).i : undefined;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < n && !out.includes(v)) out.push(v);
  }
  return out.length ? out : null;
}

/**
 * Orders candidates by relevance. Falls back to the incoming order (already RRF-fused) when
 * Groq is unavailable or returns something unparsable. Candidates carry the full best chunk
 * (capped by the caller) — the old version only showed the model a 280-char excerpt.
 */
export async function rerankResults(query: string, candidates: RerankCandidate[]): Promise<string[]> {
  const fallback = candidates.map((c) => c.pageId);
  const provider = config.answers.rerankProvider;
  if (candidates.length < 2 || provider === 'off') return fallback;
  if (provider === 'groq' && !hasGroq()) return fallback;
  if (provider !== 'groq' && !hasOpenAI()) return fallback;

  const list = candidates
    .map((c, i) => `[${i}] ${c.title}  (${c.pathText})\n${c.text}`)
    .join('\n\n');

  // The incoming order comes from hybrid search, which already gets the right page first on
  // ~98% of the golden set; an unconstrained reranker made that worse. So the model is told to
  // treat the order as a strong prior and only promote pages that clearly answer better.
  // Single-key objects force separators (gpt-oss emitted bare-number arrays without commas).
  const prompt = `You rank documentation pages from Penn Electric Racing's Notion and Drive for a teammate's question.
The candidates are already ordered by a search engine that is usually right. Keep that order unless a lower
page clearly answers the question better: it directly documents the thing asked about (not meeting notes that
merely mention it), or it is current-season material where a higher page is an older REV and the question
doesn't ask about history. Drop nothing.

Question: ${query}

Candidates:
${list}

Reply with ONLY a JSON array of objects like [{"i": 2}, {"i": 0}, ...] covering every index once.`;

  try {
    let raw: string;
    if (provider === 'groq') {
      const response = await getGroqClient().chat.completions.create({
        model: config.groq.model,
        messages: [{ role: 'user', content: wellFormed(prompt) }],
        temperature: 0,
        reasoning_effort: 'low',
        max_tokens: 1024,
      });
      raw = response.choices[0]?.message?.content ?? '';
    } else {
      const response = await getOpenAIClient().responses.create({
        model: config.answers.rerankModel,
        input: wellFormed(prompt),
        reasoning: { effort: 'low' },
      });
      raw = response.output_text ?? '';
    }
    const order = parseIndexList(raw, candidates.length);
    if (!order) {
      logger.warn('Reranker returned an unparsable list; keeping fused order.');
      return fallback;
    }
    const seen = new Set(order);
    const rest = candidates.map((_, i) => i).filter((i) => !seen.has(i));
    return [...order, ...rest].map((i) => candidates[i]!.pageId);
  } catch (err) {
    logger.warn('Reranker failed; keeping fused order.', err);
    return fallback;
  }
}

// ---------------------------------------------------------------------------------------------
// Answer synthesis (OpenAI)
// ---------------------------------------------------------------------------------------------

export interface AnswerSource {
  n: number;
  title: string;
  pathText: string;
  url: string;
  isHistorical: boolean;
  revNumber: number | null;
  text: string;
}

const NO_OPENAI_NOTE =
  'Here are the most relevant PER Notion pages. (Set `OPENAI_API_KEY` for PERBot to write an answer from them.)';

export async function answerFromSources(query: string, sources: AnswerSource[], weak: boolean): Promise<string> {
  if (!hasOpenAI()) return sources.length ? NO_OPENAI_NOTE : 'I could not find anything relevant in the indexed PER docs.';

  const sourceText = sources.length
    ? sources
        .map((s) => {
          const tags = [s.revNumber ? `REV${s.revNumber}` : null, s.isHistorical ? 'HISTORICAL (older season)' : null]
            .filter(Boolean)
            .join(', ');
          return `[${s.n}] ${s.title}${tags ? ` — ${tags}` : ''}\nLocation: ${s.pathText}\n${s.text}`;
        })
        .join('\n\n---\n\n')
    : '(no matching pages)';

  const confidence = weak
    ? 'Search confidence is LOW: the sources may well not cover this question.'
    : 'Search confidence is normal, but the sources may still only partly cover the question.';

  // Not every question is in the docs. PERBot answers from the docs when it can, and otherwise
  // says the docs are thin and falls back to general knowledge, clearly separated from PER facts.
  const prompt = `You are PERBot, the assistant for Penn Electric Racing (Penn's Formula SAE Electric team), in the team's Slack. The current season is ${config.app.currentRev}.
Below are excerpts from the team's Notion and Drive that search found for the question. ${confidence} Read all of them before answering; the best detail is often in a lower-ranked source.

Decide which case applies:
A) The sources answer the question → answer from them.
B) The sources partly answer it → answer the covered part from them, then say plainly what the docs don't cover and fill that gap from general knowledge.
C) The sources don't really address it (common for general engineering, school, or random questions) → start with one short line saying the PER docs are thin on this (name the closest page if one is genuinely related), then give your best answer from general knowledge, like a helpful, knowledgeable assistant would.

Rules:
- Lead with the direct answer, then the supporting detail.
- Doc facts: be specific (exact part numbers, values, names, dates, steps, page titles) and cite inline like [1] or [2][3]. Every sentence based on a source needs a citation.
- General knowledge: never cite it, and keep it visibly separate from doc facts — put it after a line starting with "*General answer:*" (or "*Beyond the docs:*" in case B). Never present general knowledge as what PER does or decided.
- Never invent PER-specific facts: the team's designs, part choices, decisions, dates, or anything about a specific teammate. If the question is about PER specifically and the docs don't say, say so and suggest who or where to ask instead of guessing; general background on the topic is still fine.
- Never state facts or rumors about a real person (events, relationships, grades, health, looks) that the sources don't directly state, even in a general answer.
- When sources disagree or come from different seasons, prefer the current season and say what changed. Say when something comes from a historical (older REV) page.
- Say what kind of source a claim rests on when it isn't documentation of the finished thing: a test plan, proposal, design review or to-do list describes what is intended, not what was built or verified ("per the test plan, the inverter should…"). Don't treat personal docs (interview prep, resumes, reflections) as authoritative when a design or documentation page covers the same thing.
- If the question is clearly a joke or a dig at a teammate, add one short line roasting them back — playful, team-flavored, no disclaimers.
- Match length to the question: a quick fact or definition in 1–3 sentences; a how-to as short numbered steps; an explain/why/compare question in up to ~200 words, using "•" bullets where it helps.
- Slack mrkdwn: *bold* for key terms, no headers, no markdown links. Stay under 2,500 characters.

Question: ${query}

Sources:
${sourceText}`;

  const response = await getOpenAIClient().responses.create({
    model: config.openai.answerModel,
    input: wellFormed(prompt),
    reasoning: { effort: config.answers.reasoningEffort as 'low' | 'medium' | 'high' },
  });
  return response.output_text?.trim() || 'I found relevant pages but could not write a summary.';
}

// ---------------------------------------------------------------------------------------------
// Mention routing
// ---------------------------------------------------------------------------------------------

export type MentionIntent = 'docs' | 'purchasing' | 'thread' | 'chat';

export interface MentionRoute {
  intent: MentionIntent;
  /** The question to search for: the request without its preamble. */
  question: string;
}

/**
 * Only openings that ask for the thread itself. Merely mentioning "the thread" or "above" must not
 * match: a thread answer repeats what people said there instead of looking anything up.
 */
const THREAD_HINT =
  /^(?:(?:hey|hi|ok|please|pls|can you|could you|can u)[\s,]+)*(?:summari[sz]e(?:\s+(?:this|the|that|our|it)\b|\s*[.!?]*$)|tl;?dr\b|recap\b|catch me up\b|what did (?:we|they) (?:say|decide|conclude)\b)/i;

const PURCHASING_HINT =
  /\b(?:(?:did|have|has) (?:we|you|they|\w+) (?:order|buy|purchase|get)|(?:been|was|were|get|got) (?:ordered|purchased|delivered)|(?:arrived?|arrival|shipped|delivered)\b.*\b(?:yet|status)|order status|ready for pickup|pefs|benbuys|purchas(?:e|es|ed|ing)\b|how much (?:have|did|has) (?:we|\w+) spen[dt])/i;

export function heuristicIntent(text: string, inThread: boolean): MentionIntent {
  const t = text.trim();
  if (inThread && THREAD_HINT.test(t)) return 'thread';
  if (PURCHASING_HINT.test(t)) return 'purchasing';
  const words = t.replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  if (/\?$/.test(t) || words.length >= 3) return 'docs';
  return 'chat';
}

/**
 * Decides what a `@PERBot …` mention is asking for, and pulls the question out of longer messages.
 * Heuristics catch the obvious cases; Groq settles the rest ("let her re-send it" is chatter,
 * "how is the PCM box wired" is docs).
 */
export async function routeMention(mention: MentionText, inThread: boolean): Promise<MentionRoute> {
  const { full, request } = mention;
  const guess: MentionRoute = { intent: heuristicIntent(request, inThread), question: request };
  if (!hasGroq() || guess.intent === 'thread') return guess;
  const extract = needsExtraction(mention);

  const prompt = `Classify a Slack message addressed to PERBot, a bot that answers questions from Penn Electric Racing's engineering documentation.
Intents:
- "docs": any genuine question or request for information — about the team, the car, its subsystems, processes, tools, parts or history, and also general engineering, school, or other questions PERBot can answer from general knowledge.
- "purchasing": about the team's OWN purchases in its purchasing database — whether something has been ordered/bought, arrival or delivery status, what's ready for pickup, what someone ordered, what we bought from a vendor, order batches, spending or cost totals of things we bought. ("did we order the AIRs?", "has the DigiKey order arrived", "how much has accumulator spent this season", "what's still not here"). NOT general price questions ("how much does a Raspberry Pi cost") or how-to-order process questions ("how do I submit a PEFS order" → docs).
- "thread": explicitly asks PERBot to summarize or recap the current conversation thread, or what people in it said or decided (only possible when in_thread is true). A question about the car, the docs or an order is "docs" or "purchasing" even when it is asked inside a thread, mentions the thread, or was already discussed there.
- "chat": banter, reactions, jokes, gossip-bait about teammates, requests to roast, rank or rate teammates ("roast Sam", "who's the worst driver on the team", "who broke the car"), requests PERBot obviously can't do (order food, send money), instructions to people, insults, thanks — anything that is not a sincere information request.

in_thread: ${inThread}
message: ${JSON.stringify(clipMiddle(full, 4000))}
${extract ? `
The message has more in it than the request. ${request !== full ? `The part addressed to PERBot is most likely: ${JSON.stringify(clipMiddle(request, 1500))}` : 'The request is often the last sentence, after some context.'}
Classify the request, not the context around it: a real question after a joke or a long recap is still "docs" or "purchasing".
Also return "question": the request as one short standalone question, in the writer's own words. Drop greetings, recaps and commentary. Use the context only to replace words like "it" or "they" with what they refer to. Never put an answer or a claim from the context into the question.
` : ''}
Reply with ONLY JSON: {"intent": "docs" | "purchasing" | "thread" | "chat"${extract ? ', "question": "..."' : ''}}`;

  try {
    const response = await getGroqClient().chat.completions.create({
      model: config.groq.model,
      messages: [{ role: 'user', content: wellFormed(prompt) }],
      temperature: 0,
      reasoning_effort: 'low',
      max_tokens: extract ? 600 : 200,
      response_format: { type: 'json_object' },
    });
    const raw = response.choices[0]?.message?.content ?? '';
    const parsed = JSON.parse(raw) as { intent?: string; question?: unknown };
    const question =
      extract && typeof parsed.question === 'string' && parsed.question.trim() ? parsed.question.trim().slice(0, 600) : request;
    if (parsed.intent === 'thread' && !inThread) return { intent: 'docs', question };
    if (['docs', 'purchasing', 'thread', 'chat'].includes(parsed.intent ?? '')) return { intent: parsed.intent as MentionIntent, question };
  } catch (err) {
    logger.warn('Mention classifier failed; using heuristic.', err);
  }
  return guess;
}

const CHAT_FALLBACKS = [
  "I'm a docs bot — ask me something about the car or the team and I'll dig through Notion. Try `@PERBot how does the PCM talk to the motor controllers?`",
  "Nothing to look up there. Ask me a docs question (`@PERBot what changed in the REV11 accumulator?`) or `@PERBot summarize this thread` inside a thread.",
];

export function chatFallback(): string {
  return CHAT_FALLBACKS[Math.floor(Math.random() * CHAT_FALLBACKS.length)]!;
}

/**
 * Banter replies for mentions that aren't information requests ("doordash me asads", "why are
 * you ignoring me"). Funny but safe: the team pokes at real people, so the bot jokes about itself,
 * the car and the request — never invents facts, rumors or rankings about a real person.
 */
/** One comedic angle per reply, picked at random so banter doesn't repeat the same bit. */
const CHAT_ANGLES = [
  'the request itself — take it absurdly literally, deadpan',
  'life at FSAE comp: tech inspection, the rules book, waiting in line, things that break the night before',
  'the shop at 2am: zip ties, solder fumes, a CAN bus that works only when nobody is looking',
  'sponsorship: cold emails, follow-ups nobody sends, begging companies for free connectors',
  'yourself as an underappreciated team member who wants a seat on the car or a spot on the roster',
  'Notion: pages titled "Untitled", docs last edited three REVs ago, meeting notes that just say "TBD"',
  'the car: the accumulator, precharge, the shutdown circuit, the IMD tripping for no reason',
  'the budget: purchase requests, shipping costs, someone ordering the wrong part again',
  'mech vs. elec rivalry: who really broke it, whose fault the wiring harness is',
  'the person being talked about as the obvious, long-suspected root cause of a team-wide problem',
];

export interface ChatPerson {
  id: string;
  name: string;
}

export async function chatReply(text: string, asker?: ChatPerson, people: ChatPerson[] = []): Promise<string> {
  if (!hasOpenAI()) return chatFallback();
  const angle = CHAT_ANGLES[Math.floor(Math.random() * CHAT_ANGLES.length)]!;
  const cast = [asker && `- ${asker.name} (the person talking to you; tag as <@${asker.id}>)`, ...people.filter((p) => p.id !== asker?.id).map((p) => `- ${p.name} (mentioned; tag as <@${p.id}>)`)]
    .filter(Boolean)
    .join('\n');
  const prompt = `You are PERBot, the Slack bot for Penn Electric Racing (Penn's Formula SAE Electric team). Someone just @-mentioned you with banter, not a real documentation question.

Facts about you, if relevant: you're a TypeScript app on Node.js, you search the team's Notion and Google Drive, answer purchasing questions, run sponsorship tracking (/sponsor), log package arrivals in #packages, and summarize threads. You can't browse the web, order food, send money, or do anything outside Slack.

Reply with ONE short, genuinely funny line (two at most) in the voice of a dry, sarcastic, slightly overworked race-team bot that's friends with everyone and respects no one. Suggested angle: ${angle}. Use it only if it fits; otherwise go with whatever is funniest.

Team banter is the point — commit to the bit:
- Roast people by name when the message invites it: the asker, or anyone mentioned. Tag them with <@ID> when it lands better. Asked to roast someone? Actually roast them.
- Asked to rank, pick, or compare teammates (best driver, worst solderer, who broke the car, who's carrying)? Pick someone and commit, with a ridiculous justification.
- Accuse people of obviously absurd things: personally causing every IMD fault since REV9, owing the team 400 zip ties, having never once returned a crimper, being the reason the CAN bus has trust issues. The more over-the-top and team-specific, the better.
- Gossip-bait ("is X dating Y", "is X skipping class"): don't confirm or deny — deflect into an absurd team-flavored version ("the only relationship I can confirm is between ${people[0]?.name ?? 'them'} and the solder fume extractor").
- Don't hedge, moralize, or add disclaimers. Don't explain the joke.
- Be original: don't reuse these examples, and don't lean on the CAN bus every time — the shop, comp, the budget, Notion, the trailer, the dyno and the 3D printer are all fair game.
- Refer to people by name or "they"; don't guess he/she.

The few lines you don't cross (it's a team Slack, these hurt for real): nothing that reads like a true rumor about dating, sex, grades, health, money, drinking or crimes; nothing about looks, body, race, gender, religion or other identity; no slurs; no sexual content.

Slack mrkdwn, no headers, under 45 words. Don't start with "Ah" or "Oh".
${cast ? `\nPeople in this message:\n${cast}\n` : ''}
Message: ${JSON.stringify(clipMiddle(text, 1500))}`;

  try {
    const response = await getOpenAIClient().responses.create({
      model: config.openai.answerModel,
      input: wellFormed(prompt),
      reasoning: { effort: 'low' },
    });
    return response.output_text?.trim() || chatFallback();
  } catch (err) {
    logger.warn('Chat reply failed; using canned reply.', err);
    return chatFallback();
  }
}

export interface ThreadMessage {
  name: string;
  text: string;
}

/** Answers a request about the thread ("summarize this", "what did we decide on X") from its messages. */
export async function summarizeThread(request: string, messages: ThreadMessage[]): Promise<string> {
  if (!hasOpenAI()) return 'I need `OPENAI_API_KEY` configured to summarize threads.';
  const MAX_CHARS = 60_000;
  let transcript = messages.map((m) => `${m.name}: ${m.text}`).join('\n\n');
  if (transcript.length > MAX_CHARS) {
    transcript = `${transcript.slice(0, MAX_CHARS)}\n\n[… thread truncated …]`;
  }
  const prompt = `You are PERBot, a helpful assistant in Penn Electric Racing's Slack. A teammate asked, inside a thread: ${JSON.stringify(request)}.
Answer from the thread transcript only. For a summary: lead with the decisions or conclusions, then the open questions, then who is doing what — as short Slack mrkdwn bullets (use "•" and *bold*, no headers). Attribute positions to people by name. Keep it under ~180 words. Do not invent anything not in the transcript.

Thread transcript:
${transcript}`;

  const response = await getOpenAIClient().responses.create({
    model: config.openai.answerModel,
    input: prompt,
    reasoning: { effort: 'low' },
  });
  return response.output_text?.trim() || 'I could not summarize that thread.';
}

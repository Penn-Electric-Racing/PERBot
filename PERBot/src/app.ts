import { App } from '@slack/bolt';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { config } from './config.js';
import { isProgressMessage, LiveReply } from './utils/liveReply.js';
import { logger } from './utils/logger.js';
import {
  assembleIndex,
  getLoadedIndex,
  indexExists,
  loadIndex,
  loadStatus,
  readIndexFiles,
  setLoadedIndex,
  type LoadedIndex,
} from './services/index-store.js';
import { downloadIndexFromRelease, fetchIndexStamp } from './services/index-downloader.js';
import { describeAttachments, isReadableFile, loadAttachments, type Attachment } from './services/attachments.js';
import { answerCatchUp, answerLookup, chatBackground, imageContent, type Answer, type ImageInput, type Progress } from './services/answerer.js';
import { startPrivateIndex, privateIndex } from './services/privateIndex.js';
import { onBudgetChange, usageSummary } from './services/usage.js';
import { answerPurchasing, buildPurchasingBlocks } from './purchasing/answer.js';
import { loadPurchaseRecords } from './purchasing/records.js';
import { chatReply, seriousReply, summarizeThread, type ThreadMessage } from './services/llm.js';
import { parseMention, taggedUsers } from './services/mention.js';
import { planMention, type MentionPlan, threadContext } from './services/plan.js';
import { botTurnAllowed } from './utils/botLoop.js';
import { buildAnswerBlocks } from './services/slack-format.js';
import { registerNotifyActions } from './notify/actions.js';
import { registerOpsTaskActions } from './opsTasks/actions.js';
import { assignFromMention, registerAssignCommand, registerAssignShortcut } from './opsTasks/assign.js';
import { registerSponsorActions } from './sponsorship/actions.js';
import { registerSponsorCommands } from './sponsorship/slack.js';
import { registerBenbuysCommand } from './benbuys/slack.js';
import { draftOrder, formOptions } from './actions/order.js';
import { draftPage } from './actions/page.js';
import { correctionFromThread, correctionFromVote, CORRECTIONS_REQUEST, listCorrections, postOrderDraft, postPageDraft, postTaskDraft, registerActions, taskWording } from './actions/slack.js';
import { logAnswer, newAnswerId, pruneLog } from './feedback/log.js';
import { feedbackBlock, registerFeedback, REPORT_REQUEST, sendReport } from './feedback/slack.js';
import { isImage, loadImages } from './arrivals/pipeline.js';
import { handleArrivalsMention, registerArrivals } from './arrivals/slack.js';
import { registerRaceCommand } from './race/slack.js';
import { registerMapCommand } from './depMap/slack.js';
import { registerPriceCheckActions } from './priceCheck/actions.js';
import { registerPriceCheckStats } from './priceCheck/stats.js';

const app = new App({
  token: config.slack.botToken,
  appToken: config.slack.appToken,
  socketMode: true,
});

let reindexInProgress = false;
/** `updated_at` of the release asset the loaded index came from; drives the hourly refresh. */
let loadedStamp: string | null = null;
/** One in-flight load at a time: concurrent /dt calls during startup all await the same promise. */
let loading: Promise<LoadedIndex | null> | null = null;

function userCanReindex(userId?: string): boolean {
  if (!userId) return false;
  if (config.slack.reindexAllowedUserIds.length === 0) return true;
  return config.slack.reindexAllowedUserIds.includes(userId);
}

function formatStatus(status: Awaited<ReturnType<typeof loadStatus>>): string {
  const loaded = getLoadedIndex();
  const parts = [
    loaded
      ? `*Loaded index:* ${loaded.index.pages.length.toLocaleString()} pages, ${loaded.index.chunks.length.toLocaleString()} chunks, generated ${loaded.index.generatedAt}`
      : '*Loaded index:* none',
  ];
  if (!status) {
    parts.push('No index build status has been recorded on this machine.');
    return parts.join('\n');
  }
  parts.push(
    `*Last build phase:* ${status.phase}`,
    status.message ? `*Message:* ${status.message}` : '',
    status.totalPages ? `*Pages:* ${status.totalPages}` : '',
    status.totalChunks ? `*Chunks:* ${status.totalChunks}` : '',
    status.totalChunkBatches
      ? `*Embedding progress:* ${status.embeddedChunkBatches ?? 0}/${status.totalChunkBatches} batches (${status.reusedEmbeddings ?? 0} reused)`
      : '',
    status.completedAt ? `*Completed:* ${status.completedAt}` : '',
    status.failedAt ? `*Failed:* ${status.failedAt}` : '',
    status.lastError ? `*Last error:* ${status.lastError.slice(0, 800)}` : ''
  );
  return parts.filter(Boolean).join('\n');
}

// ---------------------------------------------------------------------------------------------
// Index lifecycle: load once, hot-swap when the nightly release updates.
// ---------------------------------------------------------------------------------------------

async function ensureIndexLoaded(): Promise<LoadedIndex | null> {
  const cached = getLoadedIndex();
  if (cached) return cached;
  if (!loading) {
    loading = loadOrDownload().finally(() => {
      loading = null;
    });
  }
  return loading;
}

async function loadOrDownload(): Promise<LoadedIndex | null> {
  if (!(await indexExists())) {
    const dl = await downloadIndexFromRelease();
    if (!dl) return null;
    loadedStamp = dl.stamp;
  }
  try {
    const loaded = await loadIndex();
    logger.info(
      `Index loaded: ${loaded.index.pages.length} pages, ${loaded.index.chunks.length} chunks (generated ${loaded.index.generatedAt}).`
    );
    if (!loadedStamp) loadedStamp = await fetchIndexStamp();
    return loaded;
  } catch (err) {
    // A half-replaced pair (download overlapping the nightly upload) would otherwise wedge the bot:
    // the files exist, so nothing re-downloads. Drop them so the next call fetches a fresh pair.
    logger.error('Index files exist but could not be loaded; discarding them.', err);
    await fs.unlink(config.app.indexPath).catch(() => undefined);
    await fs.unlink(config.app.embeddingsPath).catch(() => undefined);
    loadedStamp = null;
    return null;
  }
}

async function refreshIndexIfNewer(): Promise<void> {
  if (reindexInProgress) return;
  const stamp = await fetchIndexStamp();
  if (!stamp || stamp === loadedStamp) return;

  logger.info(`Release index updated (${stamp}); downloading the new one.`);
  const next = { indexPath: `${config.app.indexPath}.next`, embeddingsPath: `${config.app.embeddingsPath}.next` };
  const dl = await downloadIndexFromRelease(next);
  if (!dl) return;
  try {
    // Parse the new files first (cheap to fail), then swap the files into place and rebuild the
    // in-memory index with the old one already released — holding both plus BM25 scratch would
    // roughly triple the heap on a 512 MB worker. Queries during the ~1 s rebuild await `loading`.
    const { index, embeddings } = await readIndexFiles(next.indexPath, next.embeddingsPath);
    await fs.rename(next.indexPath, config.app.indexPath);
    await fs.rename(next.embeddingsPath, config.app.embeddingsPath);
    loadedStamp = dl.stamp;
    setLoadedIndex(null);
    loading = Promise.resolve(assembleIndex(index, embeddings)).then((loaded) => {
      setLoadedIndex(loaded);
      return loaded;
    });
    await loading.finally(() => {
      loading = null;
    });
    logger.info(`Swapped in index generated ${index.generatedAt} (${index.pages.length} pages).`);
  } catch (err) {
    logger.error('New index could not be loaded; keeping the current one.', err);
    await fs.unlink(next.indexPath).catch(() => undefined);
    await fs.unlink(next.embeddingsPath).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------

async function answerQuery(plan: MentionPlan, opts: { asker?: string; images?: ImageInput[]; files?: Attachment[]; allowPrivate: boolean; progress?: Progress }): Promise<Answer> {
  const loaded = await ensureIndexLoaded();
  if (!loaded) {
    const status = await loadStatus();
    const summary =
      status?.state === 'indexing'
        ? `I am still building the PER index.\n${formatStatus(status)}`
        : 'I do not have a search index loaded yet. Run `/reindex`, or check that the nightly index build succeeded.';
    return { summary, cited: [], closest: [], purchaseLinks: [], model: 'none' };
  }
  return plan.kind === 'catchup' ? answerCatchUp(loaded, { plan, ...opts }) : answerLookup(loaded, { plan, ...opts });
}

/** Shown under an answer only when the question was reworded, e.g. a follow-up filled in from the thread. */
function reworded(asked: string, question: string): string | undefined {
  const plain = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '');
  return plain(asked) === plain(question) ? undefined : question;
}

function startBackgroundReindex(options: { channelId?: string; threadTs?: string; triggerLabel: string }) {
  if (reindexInProgress) return false;

  reindexInProgress = true;
  logger.info(`[PERBot] Starting background reindex (${options.triggerLabel})...`);

  const child = spawn(
    'node',
    [`--max-old-space-size=${config.app.indexerHeapMb}`, '--enable-source-maps', 'dist/indexer.js'],
    { stdio: 'inherit', env: process.env, shell: process.platform === 'win32' }
  );

  const notify = async (text: string) => {
    if (!options.channelId) return;
    try {
      await app.client.chat.postMessage({ channel: options.channelId, thread_ts: options.threadTs, text });
    } catch (postError) {
      logger.error('Failed to post reindex message.', postError);
    }
  };

  child.on('error', async (error) => {
    reindexInProgress = false;
    logger.error('Background reindex failed to start.', error);
    await notify(':x: PERBot failed to start the reindex job. Check the Render logs.');
  });

  child.on('exit', async (code, signal) => {
    reindexInProgress = false;
    if (code === 0) {
      logger.info('[PERBot] Background reindex finished successfully; reloading.');
      try {
        await loadIndex();
        await notify(':white_check_mark: PERBot finished reindexing and is using the new index.');
      } catch (err) {
        logger.error('Reindex finished but the new index failed to load.', err);
        await notify(':x: Reindex finished but the new index could not be loaded. Check Render logs.');
      }
    } else {
      logger.error(`[PERBot] Background reindex exited with code=${code ?? 'null'} signal=${signal ?? 'null'}`);
      await notify(':x: PERBot reindexing failed. Run `/indexstatus` and check Render logs for details.');
    }
  });

  return true;
}

app.command('/dt', async ({ ack, command, client }) => {
  const query = command.text.trim();

  if (!query) {
    await ack({
      response_type: 'ephemeral',
      text:
        'Usage: `/dt your question here`\nExamples: `/dt how does the PCM box connect to the PDU` · `/dt rev:11 accumulator cooling` · `/dt subsystem:aero layup schedule`',
    });
    return;
  }

  await ack({ response_type: 'ephemeral', text: `PERBot is searching the docs for: ${query}` });

  try {
    const parent = await client.chat.postMessage({
      channel: command.channel_id,
      text: `PERBot search: ${query}`,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `:mag: *PERBot search started*\n*Query:* \`${query}\`` } },
      ],
    });

    // /dt always searches; the plan picks where besides the docs, and adds better searches and dates.
    const live = liveReply(client, command.channel_id, parent.ts!);
    const started = Date.now();
    live.status('Working out where to look…');
    try {
      const { name, teamOnly } = await channelInfo(client, command.channel_id);
      const plan = await planMention({ mention: { full: query, request: query }, inThread: false, channel: name });
      const sources = [...new Set(['docs' as const, ...plan.sources])];
      const kind = plan.kind === 'catchup' ? ('catchup' as const) : ('lookup' as const);
      const answer = await answerQuery({ ...plan, kind, sources }, { allowPrivate: teamOnly, progress: live });
      await finishAnswer(live, answer, { plan: { ...plan, kind }, channel: command.channel_id, lookedUp: reworded(query, plan.question), started });
    } catch (error) {
      logger.error('Slash command failed.', error);
      await live.finish('Something broke while I was answering that. Try again in a minute.');
    }
  } catch (error) {
    logger.error('Slash command failed.', error);
    await client.chat.postMessage({
      channel: command.channel_id,
      text: `PERBot hit an error while searching for: ${query}`,
    });
  }
});

app.command('/anon', async ({ ack, command, client, respond }) => {
  const allowedChannels = config.slack.anonAllowedChannels;
  if (!allowedChannels.includes(command.channel_name)) {
    await ack({
      response_type: 'ephemeral',
      text: `\`/anon\` can only be used in: ${allowedChannels.map((name) => `#${name}`).join(', ')}`,
    });
    return;
  }

  const text = command.text.trim();

  if (!text) {
    await ack({
      response_type: 'ephemeral',
      text: 'Usage: `/anon your message`\nPERBot will post your message in this channel without revealing who sent it.',
    });
    return;
  }

  await ack();

  try {
    await client.chat.postMessage({
      channel: command.channel_id,
      text: `:bust_in_silhouette: Anonymous: ${text}`,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: ':bust_in_silhouette: Sent anonymously via `/anon`' }] },
      ],
      unfurl_links: false,
      unfurl_media: false,
    });

    await respond({ response_type: 'ephemeral', text: ':white_check_mark: Your anonymous message was posted.' });
  } catch (error) {
    // Log only the error itself — never the sender or message text, so
    // anonymity holds even in server logs.
    logger.error('Anonymous message post failed.', error);
    await respond({
      response_type: 'ephemeral',
      text: ':x: PERBot could not post your anonymous message. If this is a private channel, invite @PERBot to it first and try again.',
    });
  }
});

app.command('/reindex', async ({ ack, command, client }) => {
  await ack({ response_type: 'ephemeral', text: 'PERBot received your reindex request.' });

  if (!userCanReindex(command.user_id)) {
    await client.chat.postEphemeral({
      channel: command.channel_id,
      user: command.user_id,
      text: 'You are not allowed to run `/reindex` for PERBot.',
    });
    return;
  }

  try {
    const parent = await client.chat.postMessage({
      channel: command.channel_id,
      text: 'PERBot reindex request',
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: ':arrows_counterclockwise: *PERBot reindex requested*\nStarting a background rebuild of the Notion index.',
          },
        },
      ],
    });

    const started = startBackgroundReindex({ channelId: command.channel_id, threadTs: parent.ts, triggerLabel: '/reindex' });

    await client.chat.postMessage({
      channel: command.channel_id,
      thread_ts: parent.ts,
      text: started
        ? ':hourglass_flowing_sand: Reindex started. PERBot will post here when it finishes.'
        : ':warning: A PERBot reindex is already in progress.',
    });
  } catch (error) {
    logger.error('Reindex command failed.', error);
    await client.chat.postMessage({ channel: command.channel_id, text: ':x: PERBot could not start the reindex job.' });
  }
});

app.command('/indexstatus', async ({ ack, command, client }) => {
  await ack();
  const status = await loadStatus();
  const extra = privateIndex()?.index;
  const count = (kind: string) => extra?.pages.filter((p) => p.source === kind).length ?? 0;
  const text = [
    formatStatus(status),
    `*Slack and code:* ${extra ? `${count('slack')} conversations, ${count('social')} social ones for banter, ${count('code')} files, generated ${extra.generatedAt}` : 'not indexed'}`,
    await usageSummary(),
  ].join('\n');
  await client.chat.postEphemeral({ channel: command.channel_id, user: command.user_id, text });
});

// ---------------------------------------------------------------------------------------------
// @PERBot mentions: assign → thread → chat → docs
// ---------------------------------------------------------------------------------------------

const userNameCache = new Map<string, string>();

async function displayName(client: any, userId: string): Promise<string> {
  const cached = userNameCache.get(userId);
  if (cached) return cached;
  let name = userId;
  try {
    const res = await client.users.info({ user: userId });
    name = res.user?.real_name || res.user?.profile?.display_name || res.user?.name || userId;
  } catch {
    // fall back to the id
  }
  userNameCache.set(userId, name);
  return name;
}

async function namesFor(client: any, ids: string[]): Promise<Map<string, string>> {
  return new Map(await Promise.all(ids.map(async (id) => [id, await displayName(client, id)] as const)));
}

async function fetchThread(client: any, channel: string, threadTs: string, botUserId?: string, beforeTs?: string): Promise<Array<ThreadMessage & { files: any[] }>> {
  const res = await client.conversations.replies({ channel, ts: threadTs, limit: 200 });
  const messages: Array<ThreadMessage & { files: any[] }> = [];
  for (const m of res.messages ?? []) {
    const files = (m.files ?? []).filter((f: any) => isImage(f) || isReadableFile(f));
    if ((!m.text && !files.length) || m.ts === beforeTs) continue;
    const isSelf = Boolean(botUserId && m.user === botUserId);
    if (isSelf && isProgressMessage(m.text ?? '')) continue;
    const name = isSelf ? 'PERBot' : m.user ? await displayName(client, m.user) : m.username || 'someone';
    const text = `${m.text ?? ''}${files.length ? ` [sent ${files.map((f: any) => (isImage(f) ? 'an image' : f.name)).join(', ')}]` : ''}`;
    const names = await namesFor(client, taggedUsers(text));
    messages.push({ name, text: text.replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (_: string, id: string) => `@${names.get(id) ?? id}`), isSelf, files });
  }
  return messages;
}

function liveReply(client: any, channel: string, threadTs: string): LiveReply {
  const common = { channel, unfurl_links: false, unfurl_media: false };
  return new LiveReply({
    post: (text, blocks) => client.chat.postMessage({ ...common, thread_ts: threadTs, text, ...(blocks ? { blocks } : {}) }),
    update: (ts, text, blocks) => client.chat.update({ ...common, ts, text, blocks: blocks ?? [] }),
  });
}

async function postPlots(client: any, channel: string, threadTs: string, answer: Answer): Promise<void> {
  for (const [i, plot] of (answer.plots ?? []).entries()) {
    try {
      await client.files.uploadV2({ channel_id: channel, thread_ts: threadTs, file: plot.data, filename: `perbot-plot-${i + 1}.png`, title: 'Plot' });
    } catch (err: any) {
      logger.warn('Could not post a plot.', err);
      const needsScope = err?.data?.error === 'missing_scope';
      await client.chat.postMessage({ channel, thread_ts: threadTs, text: needsScope ? "I made a plot but I'm not allowed to upload files here yet (a maintainer needs to add the `files:write` permission)." : "I made a plot but couldn't upload it." });
      return;
    }
  }
}

/** Posts an answer with feedback buttons and logs it. */
async function finishAnswer(live: LiveReply, answer: Answer, ctx: { plan: MentionPlan; channel: string; lookedUp?: string; started: number; attached?: boolean }): Promise<void> {
  const id = newAnswerId();
  const real = answer.model !== 'none';
  const ts = await live.finish(answer.summary.slice(0, 2900), [...buildAnswerBlocks(answer, ctx.lookedUp), ...(real ? [feedbackBlock(id)] : [])]);
  if (!real) return;
  await logAnswer({
    id, channel: ctx.channel, ts, kind: ctx.plan.kind, question: ctx.plan.question, answer: answer.summary,
    sources: [...answer.cited.map((c) => c.result.page.url), ...(answer.web ?? []).map((w) => w.url), ...(ctx.attached ? ['attachment'] : []), ...(answer.purchaseLinks.length ? ['purchasing'] : [])],
    model: answer.model, seconds: (Date.now() - ctx.started) / 1000,
  });
}

/** Slack history and code stay out of channels shared with another organization. Unsure counts as shared. */
async function channelInfo(client: any, channel: string): Promise<{ name?: string; teamOnly: boolean }> {
  try {
    const { channel: c } = await client.conversations.info({ channel });
    return { name: c.name, teamOnly: !c.is_ext_shared && !c.is_pending_ext_shared };
  } catch (err) {
    logger.warn('Could not check whether this channel is shared externally; leaving out Slack and code.', err);
    return { teamOnly: false };
  }
}

/** "what is this?" in a thread is about the image someone posted above. */
const POINTS_AT_IMAGE = /\b(?:this|that|these|those|it|image|photo|pic|pics|picture|screenshot|plot|graph|drawing|schematic|above)\b/i;

async function imagesFor(client: any, event: any, thread: Array<{ files: any[] }>, request: string): Promise<{ images: ImageInput[]; failed: boolean }> {
  const own = (event.files ?? []).filter(isImage);
  const files = own.length ? own : !request || POINTS_AT_IMAGE.test(request) ? [...thread].reverse().find((m) => m.files.some(isImage))?.files.filter(isImage) ?? [] : [];
  if (!files.length) return { images: [], failed: false };
  try {
    const images = await loadImages(client, files.slice(0, 3));
    return { images, failed: images.length === 0 };
  } catch (err) {
    logger.warn('Could not load the image.', err);
    return { images: [], failed: own.length > 0 };
  }
}

/** Attached documents and data, or the newest ones above when the question points at them. */
async function attachmentsFor(event: any, thread: Array<{ files: any[] }>, request: string) {
  const own = (event.files ?? []).filter(isReadableFile);
  const points = !request || POINTS_AT_IMAGE.test(request) || /\b(?:file|pdf|datasheet|data ?sheet|csv|spreadsheet|log|doc|document|attached|attachment)\b/i.test(request);
  const above = points ? [...thread].reverse().find((m) => m.files.some(isReadableFile))?.files.filter(isReadableFile) ?? [] : [];
  return loadAttachments(own.length ? own : above);
}

app.event('app_mention', async ({ event, client, context }) => {
  const rawText = 'text' in event ? event.text : '';
  const threadTs = event.thread_ts || event.ts;
  const inThread = Boolean(event.thread_ts);

  // "@PERBot assign @person <task> [by <date>]" — the in-thread way to assign (slash
  // commands can't run in threads). Strip only the bot's own mention so assignee
  // mentions survive.
  const botMention = context.botUserId ? new RegExp(`<@${context.botUserId}(?:\\|[^>]*)?>`, 'g') : null;
  const withoutBot = (botMention ? rawText.replace(botMention, ' ') : rawText).trim();
  if (/^assign\b/i.test(withoutBot)) {
    await assignFromMention(client, {
      text: withoutBot,
      userId: (event as any).user,
      channel: event.channel,
      threadTs,
    });
    return;
  }

  // In a #packages thread, "@PERBot <what's in the box>" corrects the package match, not a docs question.
  try {
    if (await handleArrivalsMention(client, event, context.botUserId)) return;
  } catch (error) {
    logger.error('Arrivals mention failed.', error);
    return;
  }

  const report = withoutBot.match(REPORT_REQUEST);
  if (report) {
    const text = await sendReport(client, (event as any).user, Number(report[1] ?? 30));
    await client.chat.postEphemeral({ channel: event.channel, user: (event as any).user, thread_ts: event.thread_ts, text });
    return;
  }

  if (CORRECTIONS_REQUEST.test(withoutBot)) {
    await client.chat.postEphemeral({ channel: event.channel, user: (event as any).user, thread_ts: event.thread_ts, ...(await listCorrections((event as any).user)) } as any);
    return;
  }

  // Two bots that tag each other would otherwise answer forever.
  const fromBot = Boolean((event as any).bot_id);
  if (fromBot && !botTurnAllowed(`${event.channel}:${threadTs}`)) {
    logger.warn(`Ignoring a bot mention in ${event.channel}: too many bot turns in this thread.`);
    return;
  }

  const userId: string | undefined = (event as any).user;
  const tagged = await namesFor(client, taggedUsers(rawText, context.botUserId));
  const mention = parseMention(rawText, context.botUserId, tagged);
  const started = Date.now();
  // Other bots react to a message once, so they get only the finished answer.
  const live = liveReply(client, event.channel, threadTs);
  const progress = fromBot ? undefined : live;
  const reply = (text: string, blocks?: any[]) => live.finish(text, blocks);

  const hasOwnImage = ((event as any).files ?? []).some((f: any) => isImage(f) || isReadableFile(f));
  if (!mention.full && !hasOwnImage && !inThread) {
    await reply('Ask me a PER docs question after mentioning me. Example: `@PERBot what changed in REV11 chassis?`');
    return;
  }

  try {
    const [{ name: channel, teamOnly }, askerName, thread] = await Promise.all([
      channelInfo(client, event.channel),
      userId ? displayName(client, userId) : undefined,
      inThread
        ? fetchThread(client, event.channel, event.thread_ts!, context.botUserId, event.ts).catch((err) => {
            logger.warn('Could not read the thread; answering without it.', err);
            return [];
          })
        : [],
    ]);
    const asker = askerName !== userId ? askerName : undefined;
    const { images, failed } = await imagesFor(client, event, thread, mention.request);
    if (failed) {
      await reply("I couldn't open that image. Try posting it again as a PNG or JPEG.");
      return;
    }
    const { attachments: files, problems } = await attachmentsFor(event, thread, mention.request);
    if (problems.length && !files.length && !images.length) {
      await reply(`${problems.join('. ')}.`);
      return;
    }
    if (!mention.full) {
      if (!images.length && !files.length && !thread.length) {
        await reply('What would you like to know?');
        return;
      }
      // Only a tag: the question is whatever was posted above, or the image itself.
      mention.full = mention.request = images.length || files.length ? 'What is this, and what should I know about it?' : 'Answer the last open question in this thread.';
    }
    const plan = await planMention({ mention, thread, inThread, asker, channel, images: imageContent(images), files: files.map((f) => f.name) });
    // A question about an attachment is a lookup even if the wording sounds like small talk.
    if (files.length && plan.kind === 'chat') Object.assign(plan, { kind: 'lookup', sources: ['docs'] });
    const { question } = plan;
    logger.info(
      `Mention intent=${plan.kind}${plan.sources.length ? `:${plan.sources.join('+')}` : ''} inThread=${inThread} question="${question.slice(0, 120)}"` +
        (plan.since || plan.until ? ` dates=${plan.since ?? ''}..${plan.until ?? ''}` : '')
    );

    if (plan.kind === 'serious') {
      await reply(await seriousReply(mention.request));
      return;
    }

    if (plan.kind === 'chat') {
      // Keep the other people in the message ("roast @sam") as names the reply can tag back.
      const people = [...tagged].map(([id, name]) => ({ id, name }));
      // Team history stays out of channels shared with people outside the team.
      // A short follow-up ("but is he?") only makes sense with the message before it.
      const before = mention.request.length < 50 ? (thread.at(-1)?.text.slice(0, 300) ?? '') : '';
      const background = teamOnly ? await chatBackground(`${before} ${mention.request}`.trim(), [...people.map((p) => p.name), ...(asker && /\b(?:i|me|my|im|i'm)\b/i.test(mention.request) ? [asker] : [])]) : '';
      await reply(
        await chatReply(mention.full, {
          asker: asker ? { id: userId!, name: asker } : undefined,
          people,
          images: imageContent(images),
          thread: threadContext(thread),
          background,
        })
      );
      return;
    }

    if (plan.kind === 'thread') {
      if (thread.every((m) => m.isSelf)) {
        await reply("I couldn't read this thread (I may not have history access in this channel).");
        return;
      }
      progress?.status('Reading this thread…');
      const summary = await summarizeThread(mention.request, thread);
      await reply(summary, [{ type: 'section', text: { type: 'mrkdwn', text: summary.slice(0, 2900) } }]);
      return;
    }

    if (plan.kind === 'order' || plan.kind === 'task' || plan.kind === 'page' || plan.kind === 'correction') {
      // Drafts and corrections come from teammates, in channels only the team can see.
      if (fromBot || !teamOnly || !userId) {
        await reply("I can only do that for a teammate, in a channel that isn't shared outside the team.");
        return;
      }
      const where = { channel: event.channel, threadTs };
      const said = threadContext(thread);
      if (plan.kind === 'order') {
        progress?.status('Filling out the purchase form…');
        const { items } = await draftOrder({ text: mention.full, thread: said, channel, images: imageContent(images), files });
        if (items.length) await postOrderDraft(live, where, items);
        else await reply('What should I order? Send a product link or a vendor and part number, how many, and which subsystem it is for.');
      } else if (plan.kind === 'task') {
        const task = taskWording(mention.request);
        await postTaskDraft(live, where, task.text, [...new Set([...(task.self ? [userId] : []), ...tagged.keys()])]);
      } else if (plan.kind === 'correction') {
        await reply(await correctionFromThread(client, { ...where, message: mention.request, thread: said, user: userId, name: asker ?? 'a teammate', ts: event.ts }));
      } else {
        progress?.status('Drafting the page…');
        const docs = await ensureIndexLoaded();
        const parts = [said && `Slack thread:\n${threadContext(thread, 20_000)}`, files.length && describeAttachments(files, question)].filter(Boolean);
        if (!parts.length && docs) parts.push((await answerLookup(docs, { plan: { ...plan, kind: 'lookup', sources: ['docs', 'slack', 'code'] }, asker, images, allowPrivate: true, progress })).summary);
        const link = await client.chat.getPermalink({ channel: event.channel, message_ts: threadTs }).then((x) => x.permalink, () => undefined);
        await postPageDraft(live, { ...where, link }, await draftPage(docs, mention.request, parts.join('\n\n')));
      }
      return;
    }

    if (plan.kind === 'lookup' && plan.sources.every((x) => x === 'purchasing') && !images.length && !files.length) {
      progress?.status('Checking orders…');
      const answer = await answerPurchasing(question, asker);
      if (answer.matched > 0) {
        const id = newAnswerId();
        const ts = await live.finish(answer.summary.slice(0, 2900), [...buildPurchasingBlocks(answer), feedbackBlock(id)]);
        await logAnswer({ id, channel: event.channel, ts, kind: 'lookup', question, answer: answer.summary, sources: ['purchasing'], model: config.openai.answerModel, seconds: (Date.now() - started) / 1000 });
        return;
      }
      // Not in the order database: someone may have mentioned it in a doc or a channel.
      plan.sources = ['purchasing', 'docs', 'slack'];
    }

    const answer = await answerQuery(plan, { asker, images, files, allowPrivate: teamOnly, progress });
    // The text is what notifications show and what a follow-up in this thread reads back.
    await finishAnswer(live, answer, { plan, channel: event.channel, lookedUp: reworded(mention.request, question), started, attached: files.length + images.length > 0 });
    await postPlots(client, event.channel, threadTs, answer);
  } catch (error) {
    logger.error('Mention handler failed.', error);
    await reply('Something broke while I was answering that. Try again in a minute; if it keeps happening, tell a PERBot maintainer.');
  }
});

registerFeedback(app, (vote) => correctionFromVote(app.client, vote));
registerActions(app);
registerNotifyActions(app);
registerSponsorCommands(app);
registerOpsTaskActions(app);
registerAssignCommand(app);
registerAssignShortcut(app);
registerSponsorActions(app);
registerBenbuysCommand(app);
registerArrivals(app);
registerRaceCommand(app);
registerMapCommand(app);
registerPriceCheckActions(app);
registerPriceCheckStats(app);

async function main(): Promise<void> {
  logger.info('[PERBot] Starting Slack Socket Mode...');
  await app.start();
  logger.info('⚡️ PERBot is running in Slack Socket Mode.');
  logger.info(`Index path: ${config.app.indexPath}`);

  onBudgetChange((mode, l) => {
    if (mode === 'full' || !config.notify.maintainerSlackId) return;
    const text = `PERBot switched to cheaper OpenAI models (${mode}): $${l.dayUsd.toFixed(2)} spent today, $${l.monthUsd.toFixed(2)} this month. It still answers questions.`;
    app.client.chat.postMessage({ channel: config.notify.maintainerSlackId, text }).catch((err) => logger.warn('Could not send the budget notice.', err));
  });

  await pruneLog().catch((err) => logger.warn('Could not prune the answer log.', err));
  const loaded = await ensureIndexLoaded();
  // After the docs index, so the two don't peak in memory together.
  await startPrivateIndex();
  // So the first order question doesn't wait for the whole table.
  formOptions().catch((err) => logger.warn('Could not preload the purchase form choices.', err));
  loadPurchaseRecords().catch((err) => logger.warn('Could not preload purchasing; the first question will.', err));

  if (!loaded && config.app.autoBootstrapOnMissingIndex) {
    const status = await loadStatus();
    if (status?.state !== 'indexing') {
      startBackgroundReindex({ triggerLabel: 'auto-bootstrap' });
    }
  }

  if (config.app.indexRefreshMinutes > 0) {
    setInterval(() => {
      refreshIndexIfNewer().catch((err) => logger.warn('Index refresh check failed.', err));
    }, config.app.indexRefreshMinutes * 60_000).unref();
  }
}

main().catch((error) => {
  logger.error('Failed to start PERBot.', error);
  process.exitCode = 1;
});

import dotenv from 'dotenv';
import path from 'node:path';

dotenv.config();

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

/** Require at least one of several env var names (accepts either naming convention). */
function requireAny(names: string[]): string {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  throw new Error(`Missing required environment variable: one of ${names.join(' / ')}`);
}

function optionalNumber(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  const parsed = Number(value);
  if (Number.isNaN(parsed)) {
    throw new Error(`Environment variable ${name} must be a number.`);
  }
  return parsed;
}

function optionalString(name: string, fallback: string): string {
  return process.env[name]?.trim() || fallback;
}

function optionalList(name: string, fallback: string[] = []): string[] {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

export const config = {
  slack: {
    botToken: required('SLACK_BOT_TOKEN'),
    // Only Socket Mode (the main app) needs the app token; scheduled jobs that import
    // config don't. app.start() will surface a clear error if it's missing at runtime.
    appToken: process.env.SLACK_APP_TOKEN?.trim() || '',
    botUserId: process.env.SLACK_BOT_USER_ID?.trim() || '',
    reindexAllowedUserIds: optionalList('SLACK_REINDEX_ALLOWED_USER_IDS'),
    anonAllowedChannels: optionalList('ANON_ALLOWED_CHANNELS', [
      'mech_questions',
      'ele_questions',
      'operations',
      'sof_questions',
    ]),
  },
  notion: {
    // Accept either name — the main app used NOTION_TOKEN; PER's other jobs use NOTION_API_KEY.
    token: requireAny(['NOTION_TOKEN', 'NOTION_API_KEY']),
    apiVersion: optionalString('NOTION_API_VERSION', '2026-03-11'),
    allowedPageIds: optionalList('NOTION_ALLOWED_PAGE_IDS'),
    // Database rows are skipped by the doc indexer unless they carry a real write-up. Data
    // sources listed here are indexed as `record`s (title + property values) regardless.
    indexDataSourceIds: optionalList('NOTION_INDEX_DATA_SOURCE_IDS'),
    // ⚙️ PERBot Job Log — per-day run records so late/duplicate cron fires never re-send
    // (see utils/schedule.ts). Empty disables dedup (with a warning).
    jobLogDataSourceId: optionalString('NOTION_JOB_LOG_DS_ID', 'db0c6a0d-e10b-4edf-97fb-6f381d15a465'),
  },
  openai: {
    apiKey: process.env.OPENAI_API_KEY?.trim() || '',
    // Small structured tasks (arrivals order matching) — gpt-5.4-mini is plenty and ~10x cheaper/faster.
    responseModel: optionalString('OPENAI_RESPONSE_MODEL', 'gpt-5.4-mini'),
    // Writes the search answers and thread summaries teammates actually read, so it gets the bigger model.
    answerModel: optionalString('OPENAI_ANSWER_MODEL', 'gpt-6.2-sol'),
    embeddingModel: optionalString('OPENAI_EMBEDDING_MODEL', 'text-embedding-3-small'),
    // text-embedding-3 models can be shortened; 768 dims halves the vector memory for a negligible
    // ranking loss (the bot holds every vector in RAM on a 512 MB worker).
    embeddingDims: optionalNumber('OPENAI_EMBEDDING_DIMS', 1536),
  },
  groq: {
    apiKey: process.env.GROQ_API_KEY?.trim() || '',
    // llama-3.3-70b-versatile is decommissioned by Groq Aug 16 2026 → openai/gpt-oss-120b
    // (a reasoning model; call sites run it at reasoning_effort: 'low' for these bounded tasks).
    model: optionalString('GROQ_MODEL', 'openai/gpt-oss-120b'),
  },
  answers: {
    // LLM rerank of the top search hits, interleaved with search's own order (see searchIndex):
    // 'openai' (default), 'groq', or 'off'. Groq's free tier caps at 8k tokens/min (~3
    // questions) and then the SDK's 429 retries added 10–20s per answer, so OpenAI is the default.
    rerankProvider: optionalString('RERANK_PROVIDER', 'openai'),
    rerankModel: optionalString('RERANK_MODEL', 'gpt-6-luna'),
    // Planning a question, purchase filters, and answers once the month's budget is spent.
    smallModel: optionalString('SMALL_MODEL', 'gpt-6-luna'),
    // Extra rounds of lookups the answer model may ask for before it has to answer.
    maxLookupRounds: optionalNumber('ANSWER_MAX_LOOKUP_ROUNDS', 3),
    // OpenAI's web search (1 cent each) and code_interpreter (3 cents a session), when a question needs them.
    webSearch: optionalString('ANSWER_WEB_SEARCH', 'on').toLowerCase() !== 'off',
    codeInterpreter: optionalString('ANSWER_CODE_INTERPRETER', 'on').toLowerCase() !== 'off',
    // How much of each hit the answer model reads: the top hit gets more room than the rest.
    topSourceChars: optionalNumber('ANSWER_TOP_SOURCE_CHARS', 6000),
    otherSourceChars: optionalNumber('ANSWER_OTHER_SOURCE_CHARS', 3000),
    reasoningEffort: optionalString('ANSWER_REASONING_EFFORT', 'medium'),
  },
  budget: {
    // Spend on answering questions (USD). See services/usage.ts for what happens at each cap.
    monthlyUsd: optionalNumber('OPENAI_MONTHLY_BUDGET_USD', 20),
    dailyUsd: optionalNumber('OPENAI_DAILY_BUDGET_USD', 2),
    savingModel: optionalString('OPENAI_SAVING_MODEL', 'gpt-6.1-terra'),
    ledgerPath: path.resolve(optionalString('USAGE_LEDGER_PATH', './data/usage.json')),
  },
  actions: {
    draftsPath: path.resolve(optionalString('ACTION_DRAFTS_PATH', './data/private/drafts.json')),
    correctionsPath: path.resolve(optionalString('CORRECTIONS_PATH', './data/private/corrections.json')),
    // Slack ids who can approve "that's wrong, it's actually X". Empty = the maintainer.
    correctionApprovers: optionalList('CORRECTION_APPROVERS'),
  },
  feedback: {
    // Questions, answers and votes. Holds what people asked, so it stays on the server.
    logPath: path.resolve(optionalString('ANSWER_LOG_PATH', './data/private/answers.jsonl')),
    casesPath: path.resolve(optionalString('ANSWER_CASES_PATH', './data/private/eval-cases.json')),
  },
  private: {
    // Slack + code search (privateIndexer.ts). Both lists empty = off. Public channels only.
    slackChannels: optionalList('SLACK_SEARCH_CHANNELS'),
    // Random and joke channels, used only for banter: never cited in an answer or a catch-up.
    socialChannels: optionalList('SLACK_SOCIAL_CHANNELS'),
    slackDays: optionalNumber('SLACK_SEARCH_DAYS', 730),
    // "owner/repo" or "owner/repo@branch", comma-separated. Private ones need a read-only token that covers them.
    codeRepos: optionalList('CODE_SEARCH_REPOS'),
    codeToken: process.env.GITHUB_CODE_TOKEN?.trim() || '',
    refreshHours: optionalNumber('PRIVATE_INDEX_REFRESH_HOURS', 1),
    indexPath: path.resolve(optionalString('PRIVATE_INDEX_PATH', './data/private/index.json')),
    embeddingsPath: path.resolve(optionalString('PRIVATE_EMBEDDINGS_PATH', './data/private/embeddings.i8')),
    slackCachePath: path.resolve(optionalString('SLACK_CACHE_PATH', './data/private/slack-cache.json')),
  },
  hunter: {
    // Contact/email enrichment + verification. Free tier = 50 credits/mo.
    apiKey: process.env.HUNTER_API_KEY?.trim() || '',
  },
  notify: {
    // Reminder jobs stay off while today (ET) is before this YYYY-MM-DD date. Empty = not paused.
    pauseUntil: optionalString('PERBOT_PAUSE_UNTIL', ''),
    // Who gets PERBot's own problems and the quota audit. Empty = those DMs are skipped with a warning.
    maintainerSlackId: optionalString('MAINTAINER_SLACK_ID', ''),
    // Created by `npm run notify:setup`. Either one empty: messages still send, but nothing is
    // logged, so there's no weekly budget, duplicate check or scorecard.
    messageTypesDataSourceId: optionalString('NOTION_MESSAGE_TYPES_DS_ID', ''),
    messageLogDataSourceId: optionalString('NOTION_MESSAGE_LOG_DS_ID', ''),
    // Print every proactive message instead of sending it; no claims, stamps or log rows either.
    dryRun: optionalString('NOTIFY_DRY_RUN', '').toLowerCase() === 'true',
    // Reminder DMs one person can get in seven days.
    weeklyReminderBudget: optionalNumber('NOTIFY_WEEKLY_REMINDER_BUDGET', 2),
    // A reminder type is muted after two weeks running with this many sent and under this share acted on.
    autoMuteMinSent: optionalNumber('NOTIFY_AUTO_MUTE_MIN_SENT', 5),
    autoMuteActedShare: optionalNumber('NOTIFY_AUTO_MUTE_ACTED_SHARE', 0.3),
  },
  sponsorship: {
    // Notion data-source IDs for the Sponsorship CRM (see CLAUDE.md "Notion IDs").
    bankDataSourceId: optionalString('SPONSOR_BANK_DS_ID', 'fd42b16b-2833-42c3-b72d-f6322145ed4e'),
    pipelineDataSourceId: optionalString('SPONSOR_PIPELINE_DS_ID', '64bb332e-543c-4286-9e67-c3bda963cfdd'),
    // Won-deal win posts land here; also the semester goal for the running % line.
    winPostChannel: optionalString('SPONSOR_WIN_CHANNEL', 'operations'),
    semesterGoalUsd: optionalNumber('SPONSOR_SEMESTER_GOAL_USD', 100000),
    // The team's outreach template page ("Sponsorship Email Template" under REV12
    // Operations) — fetched live by /sponsor email so ops can edit it without a deploy.
    emailTemplatePageId: optionalString('SPONSOR_EMAIL_TEMPLATE_PAGE_ID', '393560bc-c039-8097-be19-fdc8876bef9b'),
    // Weekly quota audit (Saturday 10am ET): who's on the hook (👥 Ops Quota Roster), the
    // per-week record (📋 Weekly Quota Audit), and the bar. The summary is DMed to the maintainer.
    quotaRosterDataSourceId: optionalString('SPONSOR_QUOTA_ROSTER_DS_ID', '62729c68-535c-4dd0-a633-2feaf6e2b853'),
    quotaAuditDataSourceId: optionalString('SPONSOR_QUOTA_AUDIT_DS_ID', '784770f3-8276-4347-89e0-d677c53576a2'),
    quotaAuditUrl: optionalString('SPONSOR_QUOTA_AUDIT_URL', 'https://www.notion.so/acc29c47cfd44d02b5e5835d5ed6a090'),
    weeklyQuota: optionalNumber('SPONSOR_WEEKLY_QUOTA', 3),
  },
  opsTasks: {
    // Ops Tasks database under REV12 Operations (see CLAUDE.md "Notion IDs"): one row per
    // action item a member types under their name on the Saturday meeting page.
    dataSourceId: optionalString('OPS_TASKS_DS_ID', 'a8afc6ec-29d6-4308-b779-ad4235b35e80'),
    // Ops Meetings database (one row per Saturday meeting page, Date property). Tasks link to a
    // row via the `Meeting` relation; each page's "This week" table filters on that relation.
    meetingsDataSourceId: optionalString('OPS_MEETINGS_DS_ID', 'f0e637cd-db29-4a8d-883f-c8c5603db02f'),
    // The database's "My open" view (Owner = me, Status != Done) — linked from the digest DM.
    myOpenViewUrl: optionalString(
      'OPS_TASKS_MY_OPEN_URL',
      'https://www.notion.so/20cbf9381bcb45f99125e1468de321a3?v=3d8560bcc0398150b213000c6479f533'
    ),
  },
  benbuys: {
    // BenBuys ordering helper (/benbuys prep|done). Source of truth = Purchasing (PEFS) DB.
    purchasingDataSourceId: optionalString('BENBUYS_PURCHASING_DS_ID', '39e560bc-c039-83db-9f16-076cb18f7d7b'),
    season: optionalString('BENBUYS_SEASON', 'REV12'),
    // Shared across vendors: the sending mailbox, the constant CC pair, and the BEN approval bar.
    from: optionalString('BENBUYS_FROM', 'electric@engineering.upenn.edu'),
    cc: optionalList('BENBUYS_CC', ['oat@engineering.upenn.edu', 'arjunsh@sas.upenn.edu']),
    approvalThreshold: optionalNumber('BENBUYS_APPROVAL_THRESHOLD', 500),
    // DigiKey's customer-reference field is length-capped (spec assumes 35; confirm on the first real run).
    referenceMaxChars: optionalNumber('BENBUYS_REFERENCE_MAX_CHARS', 35),
    mail: {
      // gmail (OAuth2 refresh token on the electric@ mailbox) | webhook (POST JSON to a URL)
      transport: optionalString('BENBUYS_MAIL_TRANSPORT', 'gmail'),
      gmailClientId: process.env.BENBUYS_GMAIL_CLIENT_ID?.trim() || '',
      gmailClientSecret: process.env.BENBUYS_GMAIL_CLIENT_SECRET?.trim() || '',
      gmailRefreshToken: process.env.BENBUYS_GMAIL_REFRESH_TOKEN?.trim() || '',
      webhookUrl: process.env.BENBUYS_MAIL_WEBHOOK_URL?.trim() || '',
    },
    digikey: {
      to: optionalList('BENBUYS_DIGIKEY_TO', ['purchasing@engineering.upenn.edu']),
      description: optionalString('BENBUYS_DIGIKEY_DESCRIPTION', 'PER electrical purchase'),
      justification: optionalString('BENBUYS_DIGIKEY_JUSTIFICATION', "This is a purchase for PER's electrical subteam."),
      // Slack user ids allowed to run `done` (Katherine Shen).
      operators: optionalList('BENBUYS_DIGIKEY_OPERATORS', ['U09GD5JKSBW']),
      signatureName: optionalString('BENBUYS_DIGIKEY_SIGNATURE', 'Katherine Shen'),
    },
  },
  race: {
    // /race: the REV12 members' time trial leaderboard (Supabase). The service_role key is a server secret;
    // unset ⇒ /race just links to the game.
    supabaseUrl: optionalString('RACE_SUPABASE_URL', ''),
    serviceKey: process.env.RACE_SUPABASE_SERVICE_KEY?.trim() || '',
    siteUrl: optionalString('RACE_SITE_URL', 'https://race.pennelectricracing.com'),
  },
  depMap: {
    // REV12 Master Timeline (under REV12 Operations): the one source the dependency map is drawn from.
    timelineDataSourceId: optionalString('DEP_MAP_TIMELINE_DS_ID', 'b831cb35-db95-4ef2-9106-ff2452616110'),
    timelineUrl: optionalString('DEP_MAP_TIMELINE_URL', 'https://www.notion.so/dc40c0b99851409ab29641a6c7d1dd2a'),
    // The Notion page PERBot redraws. PERBot owns it outright: each run replaces everything on it.
    pageId: optionalString('DEP_MAP_PAGE_ID', '430560bcc03981508057d18736d5c642'),
    // The interactive version (click to trace a chain, what-if slips). Empty hides the link.
    interactiveUrl: optionalString('DEP_MAP_INTERACTIVE_URL', 'https://claude.ai/artifact/5wJjYECNKSgDA6W1CB37QR'),
  },
  priceCheck: {
    // 💸 Price Check Savings (under Purchasing — PEFS): one row per price-listener alert, updated
    // when someone taps Use / Keep / Undo; /pricecheck stats reads it. Empty disables the ledger.
    ledgerDataSourceId: optionalString('PRICE_CHECK_LEDGER_DS_ID', 'dd1818e3-82cd-461b-8071-12af3b0f1341'),
    ledgerUrl: optionalString('PRICE_CHECK_LEDGER_URL', 'https://www.notion.so/9269079476304d29be9dcb3dedac7e15'),
  },
  arrivals: {
    // Packing-slip photos posted here are matched to open Purchasing rows (same DB + season as
    // BenBuys). Channel name or id; empty disables the listener.
    channel: optionalString('ARRIVALS_CHANNEL', ''),
    // Must accept images — Groq's gpt-oss-120b doesn't, so this is an OpenAI model.
    visionModel: optionalString('ARRIVALS_VISION_MODEL', 'gpt-5.4-mini'),
  },
  gdrive: {
    // Google Shared Drive source for /dt (Phase 5). A service account key, as raw JSON or base64
    // (secret `GDRIVE_SERVICE_ACCOUNT_JSON`) or a file path. Unset ⇒ the Drive source is skipped.
    serviceAccountJson: process.env.GDRIVE_SERVICE_ACCOUNT_JSON?.trim() || '',
    serviceAccountFile: process.env.GDRIVE_SERVICE_ACCOUNT_FILE?.trim() || '',
    // Empty = every Shared Drive the service account has been added to.
    driveIds: optionalList('GDRIVE_DRIVE_IDS'),
    // Extra folders (any drive) shared with the service account, walked recursively.
    folderIds: optionalList('GDRIVE_FOLDER_IDS'),
    // Subtrees under a folder with one of these names are skipped (case-insensitive).
    // Media, raw telemetry logs, and the textbook/other-team dumps under Common Resources: none of
    // it is PER documentation, and together it was 60% of the Drive chunks on the first full run.
    excludeFolderNames: optionalList('GDRIVE_EXCLUDE_FOLDERS', [
      'Photos', 'Pictures', 'Media', 'Videos', 'Archive', 'logs',
      'D_TEXTBOOKS', 'Springer Books', 'y_RESOURCES-TEAMS', 'y_RESOURCES-OTHER',
    ]),
    // Chunk caps per Drive document (Notion uses MAX_CHUNKS_PER_DOC). Datasheets are matched by a
    // folder named like "datasheet"; records are spreadsheets.
    maxChunksPerDoc: optionalNumber('GDRIVE_MAX_CHUNKS_PER_DOC', 20),
    // Documents edited in the last nine months get more room (see documentLimits in sources/drive.ts).
    currentChunksPerDoc: optionalNumber('GDRIVE_CURRENT_CHUNKS_PER_DOC', 60),
    currentDocChars: optionalNumber('GDRIVE_CURRENT_DOC_CHARS', 200_000),
    datasheetMaxChunks: optionalNumber('GDRIVE_DATASHEET_MAX_CHUNKS', 8),
    recordMaxChunks: optionalNumber('GDRIVE_RECORD_MAX_CHUNKS', 4),
    maxFileBytes: optionalNumber('GDRIVE_MAX_FILE_MB', 20) * 1_000_000,
    maxFiles: optionalNumber('GDRIVE_MAX_FILES', 20000),
    // Parallel downloads/exports. Drive's per-user quota is generous; 6 keeps well under it.
    concurrency: optionalNumber('GDRIVE_CONCURRENCY', 6),
    // Folders named "REVn" with n below this are skipped (default: two seasons before CURRENT_REV).
    // The FSAE drive holds ~66k files under REV7/REV8 alone; last two seasons + shared folders is the
    // useful slice, and anything older is "historical" for ranking anyway.
    minRev: optionalNumber('GDRIVE_MIN_REV', (Number(optionalString('CURRENT_REV', 'REV12').replace(/\D/g, '')) || 12) - 2),
    // Characters kept per file (Docs export / PDF text). Long datasheets are cut, not skipped.
    maxDocChars: optionalNumber('GDRIVE_MAX_DOC_CHARS', 60_000),
  },
  github: {
    token: process.env.GITHUB_TOKEN?.trim() || '',
    repo: optionalString('GITHUB_REPO', 'Penn-Electric-Racing/PERBot'),
    // Shared by the nightly build (Actions secret) and the bot (.env).
    indexEncryptionKey: process.env.INDEX_ENCRYPTION_KEY?.trim() || '',
    indexReleaseTag: optionalString('GITHUB_INDEX_RELEASE_TAG', 'notion-index-latest'),
  },
  app: {
    currentRev: optionalString('CURRENT_REV', 'REV12'),
    topKResults: optionalNumber('TOP_K_RESULTS', 6),
    // Two-file index: lean JSON (pages + chunk text) next to one raw Float32Array of embeddings.
    // The old single-file format grew past Node's max string length and could not be loaded.
    indexPath: path.resolve(optionalString('INDEX_PATH', './data/index.json')),
    embeddingsPath: path.resolve(optionalString('EMBEDDINGS_PATH', './data/embeddings.i8')),
    buildCachePath: path.resolve(optionalString('INDEX_BUILD_CACHE_PATH', './data/build-cache.json')),
    statusPath: path.resolve(optionalString('INDEX_STATUS_PATH', './data/index-status.json')),
    chunkTargetChars: optionalNumber('CHUNK_TARGET_CHARS', 900),
    chunkMaxChars: optionalNumber('CHUNK_MAX_CHARS', 1400),
    chunkMinChars: optionalNumber('CHUNK_MIN_CHARS', 250),
    maxChunksPerDoc: optionalNumber('MAX_CHUNKS_PER_DOC', 60),
    // Database rows need at least this much cleaned body text to be indexed as a doc.
    minRecordBodyChars: optionalNumber('MIN_RECORD_BODY_CHARS', 300),
    // Any page needs at least this much cleaned text to be worth a chunk.
    minPageChars: optionalNumber('MIN_PAGE_CHARS', 80),
    maxResultsToSummarize: optionalNumber('MAX_RESULTS_TO_SUMMARIZE', 6),
    // Score multiplier for pages older than last season when the query doesn't ask for history.
    // Swept on the golden set 2026-09-25: 0.7–0.8 best (hit@1 93%), 0.6 hurts.
    historicalPenalty: optionalNumber('SEARCH_HISTORICAL_PENALTY', 0.7),
    // Reuse the previous release's page markdown + embeddings for unchanged content.
    indexIncremental: optionalString('INDEX_INCREMENTAL', 'true') === 'true',
    // How often the running bot checks the release for a fresher index (0 disables).
    indexRefreshMinutes: optionalNumber('INDEX_REFRESH_MINUTES', 60),
    indexRateLimitMs: optionalNumber('INDEX_RATE_LIMIT_MS', 375),
    indexerHeapMb: optionalNumber('INDEXER_HEAP_MB', 1536),
    autoBootstrapOnMissingIndex: optionalString('AUTO_BOOTSTRAP_ON_MISSING_INDEX', 'true') === 'true',
    saveCheckpointEveryBatches: optionalNumber('SAVE_CHECKPOINT_EVERY_BATCHES', 10),
  },
};

export function hasOpenAI(): boolean {
  return Boolean(config.openai.apiKey);
}

export function hasGroq(): boolean {
  return Boolean(config.groq.apiKey);
}

export function hasDrive(): boolean {
  return Boolean(config.gdrive.serviceAccountJson || config.gdrive.serviceAccountFile);
}

export function hasHunter(): boolean {
  return Boolean(config.hunter.apiKey);
}

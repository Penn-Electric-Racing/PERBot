# PERBot

PERBot is a Slack + Notion documentation bot for Penn Electric Racing.

It does three things:
1. listens for `/dt ...` slash commands in Slack,
2. listens for `@PERBot ...` mentions in Slack,
3. searches a local index of your shared Notion pages and returns the top 3 matches, plus a short synthesized answer.

## What this MVP does well
- searches across the Notion pages shared with your internal integration,
- returns the top 3 results,
- labels likely historical results,
- supports lightweight filters like `season:REV11` and `subsystem:chassis`,
- works in Slack Socket Mode,
- optionally uses OpenAI for embeddings + answer synthesis.

## Project structure

```text
perbot/
  .env.example                # copy to .env and paste your real tokens here
  package.json                # dependencies + npm scripts
  tsconfig.json               # TypeScript config
  README.md                   # setup guide
  data/
    notion-index.json         # generated after indexing
  src/
    app.ts                    # Slack bot entrypoint
    config.ts                 # environment variable loading
    indexer.ts                # Notion crawler + local index builder
    types.ts                  # shared TypeScript types
    services/
      index-store.ts          # reads/writes the local JSON index
      llm.ts                  # OpenAI embeddings + summary logic
      notion.ts               # Notion API crawler / markdown fetcher
      search.ts               # ranking and filter logic
      slack-format.ts         # Slack block formatting
    utils/
      chunk.ts                # chunking + sleep helpers
      logger.ts               # logging helper
      text.ts                 # text cleanup helpers
```

## Exactly where to paste your tokens

Create a file called `.env` in the project root by copying `.env.example`.

```bash
cp .env.example .env
```

Then open `.env` and paste the real secrets here:

```env
SLACK_BOT_TOKEN=xoxb-your-real-bot-token
SLACK_APP_TOKEN=xapp-your-real-app-token
NOTION_TOKEN=secret_your_real_notion_token
OPENAI_API_KEY=sk-your-real-openai-api-key
```

### Which token goes where?
- `SLACK_BOT_TOKEN` = your Slack bot token from the Slack app OAuth page
- `SLACK_APP_TOKEN` = your Slack app-level token for Socket Mode
- `NOTION_TOKEN` = your Notion internal integration secret
- `OPENAI_API_KEY` = your OpenAI API key

### Optional values in `.env`
- `CURRENT_REV=REV11` controls the historical-doc heuristic
- `TOP_K_RESULTS=3` keeps output to 3 results
- `NOTION_ALLOWED_PAGE_IDS=` lets you restrict indexing if you ever want to

## OpenAI setup (for best-answer summaries and semantic search)

OpenAI is **separate from your ChatGPT subscription/billing**. To use PERBot's LLM summary and embeddings features, create an API key in the OpenAI developer platform, then paste it into `.env` as `OPENAI_API_KEY`. If you skip this, PERBot still works, but it falls back to keyword-only search plus raw result snippets.

### Exact steps
1. Go to the OpenAI developer platform and create an API key.
2. If prompted, add API billing there; ChatGPT billing does not automatically carry over.
3. Open your local `.env` file.
4. Paste the key on this line:

```env
OPENAI_API_KEY=sk-your-real-openai-api-key
```

### OpenAI-related `.env` values
```env
OPENAI_API_KEY=sk-your-real-openai-api-key
OPENAI_ANSWER_MODEL=gpt-6.2-sol
OPENAI_RESPONSE_MODEL=gpt-5.4-mini
OPENAI_EMBEDDING_MODEL=text-embedding-3-small
```

### What each one does
- `OPENAI_API_KEY` = lets PERBot call OpenAI
- `OPENAI_ANSWER_MODEL` = model that writes search answers and thread summaries
- `OPENAI_RESPONSE_MODEL` = smaller model for structured side tasks (arrivals order matching)
- `OPENAI_EMBEDDING_MODEL` = model used for semantic search embeddings


## Cloud deployment (recommended: Render background worker)

Because PERBot uses Slack **Socket Mode**, it does **not** need a public Slack request URL. The cleanest cloud deployment is a **background worker** that maintains the outbound WebSocket connection to Slack. Render background workers are a good fit for this pattern. Slack’s Socket Mode docs explain that Socket Mode uses a WebSocket connection instead of a public HTTP Request URL, and Render’s worker docs describe long-running processes that do not receive inbound traffic.

### Included deployment files
- `render.yaml` — one-click-ish Render worker blueprint
- `scripts-run-cloud.mjs` — startup script that can build the Notion index, then start the Slack app

### How to deploy on Render
1. Push this project to a GitHub repo.
2. In Render, create a new service from that repo.
3. Render should detect `render.yaml`; if not, choose **Background Worker** manually.
4. Add these environment variables in Render:
   - `SLACK_BOT_TOKEN`
   - `SLACK_APP_TOKEN`
   - `NOTION_TOKEN`
   - `OPENAI_API_KEY` (recommended)
5. Keep `ALWAYS_REINDEX_ON_START=true` for the first deploy so the worker builds the Notion index before connecting to Slack.
6. Deploy.

### Important cloud behavior
- `npm run start:cloud` will build the Notion index at startup **if** there is no index yet, or whenever `ALWAYS_REINDEX_ON_START=true`.
- This is fine for an MVP with hundreds of pages, but it means cold starts and deploys may take longer.
- Later, you will probably want a separate scheduled reindex job instead of rebuilding on every start.

### If you later add Notion webhooks
Socket Mode removes the need for a public Slack endpoint, but **Notion webhooks still require a public HTTP endpoint**. For the current MVP, the included worker setup skips webhooks and relies on startup/manual reindexing instead.

## Install

```bash
npm install
```

If your machine has a private npm registry configured and install fails, run:

```bash
npm install --registry=https://registry.npmjs.org/
```

## Run the Notion indexer first

Before PERBot can answer anything, build the local index:

```bash
npm run index
```

This does the following:
- finds every Notion page shared with your integration,
- downloads page markdown,
- chunks each page,
- optionally creates embeddings,
- saves everything to `data/notion-index.json`.

## Start the Slack bot

For development:

```bash
npm run dev
```

For a production build:

```bash
npm run build
npm start
```

## How to use PERBot in Slack

### Slash command
```text
/dt REV11 chassis packaging
```

### Mention
```text
@PERBot what do we have on accumulator shutdown logic?
```

How a mention is answered (`src/services/plan.ts`):
1. A small model plans it: what is being asked (resolving "it" and "they" from the thread), whether to
   look in the docs, the purchasing database or both, extra searches in the docs' own words, and dates
   for questions like "last week".
2. The lookups run. Thread messages only help understand the question; they are never used as evidence.
3. The answer model writes the reply from the results.

While it works, the reply shows what is being checked and then the answer as it is written
(`src/utils/liveReply.ts`). One-fact questions skip most of the follow-up searching, so they finish sooner.

`@PERBot catch me up on accumulator since Dec 10` (`src/services/catchup.ts`) reads every conversation in
the topic's channels for the period, plus dated docs and orders. The default period is two weeks and the
longest is 70 days. With no topic it covers the channel it is asked in; inside a thread, the thread.

Banter and "what do you think of…" get a direct, honest opinion (`chatInstructions` in `src/services/llm.ts`).
PERBot sees the thread and, in team-only channels, reads the work and social channels first (never docs), so opinions and
inside jokes rest on things that happened. When it has little to go on it guesses and says so.
It won't guess religion, race, sexuality or health, mock looks, or spread dating rumors. Internet debates get both sides.

Messages suggesting someone is hurt or in danger get a plain reply with emergency numbers, never a joke.
Other bots get at most 6 replies per thread in 10 minutes. After changing the planner prompt, run
`npm run plan:eval`; after changing search, run `npm run search:eval`.

### Files, calculations and the web

Attach a PDF, Word file, CSV, spreadsheet or text file and ask about it. PERBot reads the pages that matter, runs Python for real calculations and plots, and searches the web for outside facts such as datasheets and rules. Web sources are listed separately from team records. Posting plots needs the Slack `files:write` scope. Turn these off with `ANSWER_WEB_SEARCH=off` or `ANSWER_CODE_INTERPRETER=off`; both count toward the budget.

### Drafts that wait for a person

- **Purchase requests:** `@PERBot order 2 packs of <link> for suspension` fills out the PEFS form from the message, past orders and the product page. Nothing is filed until someone opens the form, checks it and submits. It never picks PCard, and leaves Order Batch, Sync Key and the export fields to Ops.
- **Tasks and pages:** `@PERBot make a task for ...`, `@PERBot turn this thread into a Notion page`.
- **Corrections:** `@PERBot that's wrong, we switched to X`. Someone in `CORRECTION_APPROVERS` (default: the maintainer) approves it before PERBot uses it. `@PERBot corrections` lists them.

### Feedback

Answers have Helpful / Not right buttons. Questions, answers and votes are kept for 180 days in `data/private/answers.jsonl` on the server, without the asker's name. The maintainer can say `@PERBot answer report last 7 days` to get a summary by DM. `npm run answers:eval` re-asks corrected, liked and hand-checked questions (`data/private/eval-cases.json`) and checks the answers.

### Purchasing questions
Mentions about the team's own orders are answered from the Purchasing (PEFS) Notion database
(`src/purchasing/`), read live with a 3-minute cache. They cover whether something was ordered,
arrival status, spending totals and breakdowns:
```text
@PERBot have the accumulator cells been ordered?
@PERBot did the SSR relays arrive?
@PERBot what has drivetrain ordered that is still not here
@PERBot how much has accumulator spent this season by vendor
```
A small model turns the question into a filter. The code then does the matching, counting and
summing, and the answer model writes the reply from those rows only.

### Slack and code search

Besides Notion and Drive, PERBot can search public Slack channels and the team's GitHub code:

```env
SLACK_SEARCH_CHANNELS=ele_daq,mechanical        # public channels PERBot is a member of
SLACK_SOCIAL_CHANNELS=random                    # random/joke channels: used for banter only, never in answers
CODE_SEARCH_REPOS=owner/repo,owner/firmware@dev # add @branch when work happens off the default branch
GITHUB_CODE_TOKEN=                              # read-only (Contents: read), only for private repos
PRIVATE_INDEX_REFRESH_HOURS=1
```

The bot builds this index itself (`npm run index:private` runs it by hand) and keeps it in
`data/private/` on its own disk. It is never uploaded to a release or built in Actions, because this repo
is public. DMs, private channels and channels shared with another organization are never read, and answers
in a channel shared with another organization don't use Slack or code. Deleted messages drop out at the
next refresh. Passwords and tokens are hidden from the model and from answers (`src/utils/redact.ts`).

### Answers and spending

The question is planned first (`src/services/plan.ts`), then `src/services/answerer.ts` searches and lets
the answer model look further for up to `ANSWER_MAX_LOOKUP_ROUNDS` (3) rounds. Images on the message, or
earlier in the thread when the question points at one, go to both steps.

| Setting | Default | Used for |
|---|---|---|
| `OPENAI_ANSWER_MODEL` | `gpt-6.2-sol` | answers |
| `OPENAI_SAVING_MODEL` | `gpt-6.1-terra` | jokes, and answers past the daily cap or 70% of the monthly one |
| `SMALL_MODEL`, `RERANK_MODEL` | `gpt-6-luna` | planning and ranking, and answers past the monthly cap |
| `OPENAI_DAILY_BUDGET_USD` | `2` | |
| `OPENAI_MONTHLY_BUDGET_USD` | `20` | |

PERBot keeps answering past a cap, on the cheaper model, and messages the maintainer when it switches.
`/indexstatus` shows the spend. These caps cover questions only, not package photos or indexing, so set
a hard limit in the OpenAI dashboard as well. When adding a model, add its price to `src/services/usage.ts`.

### Filter examples
```text
/dt season:REV11 subsystem:chassis cooling layout
/dt historical:true REV10 suspension
@PERBot season:REV11 inverter packaging notes
```

## Important setup notes

### Index encryption
This repo is public, and the nightly index holds the text of the team's Notion and Drive. The build
encrypts it before attaching it to the release. `INDEX_ENCRYPTION_KEY` (`openssl rand -hex 32`) must be
the same in the repo's Actions secrets and the bot's `.env`. Never upload an unencrypted index.

### Slack
Make sure your Slack app has:
- Socket Mode enabled
- `/dt` slash command configured
- `app_mention` event subscription enabled
- OAuth scopes:
  - `commands`
  - `chat:write`
  - `app_mentions:read`

### Notion
Make sure your Notion integration:
- is an **internal integration**,
- has **Read content** enabled,
- has been explicitly shared onto the root pages / databases you want indexed.

If a page was not shared to the integration, PERBot cannot read it.

## Current limitations
- slash commands do not truly attach to a pre-existing user message, so PERBot creates a small search-parent message and then replies in a thread under it,
- the historical tag is heuristic-based,
- this MVP uses a local JSON index rather than Postgres / a vector DB,
- Notion webhooks are not wired in yet, so re-run `npm run index` whenever you want fresh content.

## Recommended next upgrades
- add scheduled reindexing,
- add Notion webhooks,
- add reranking by subsystem and doc type,
- add admin-only `/dt reindex`,
- add better breadcrumb reconstruction from parent pages/databases.


## Set-it-and-forget-it core

This version keeps the Slack bot responsive and makes indexing durable.

What it adds:
- automatic bootstrap indexing if no index exists
- `/reindex` to manually rebuild in Slack
- `/indexstatus` to check build progress in Slack
- persistent `index-status.json`
- lexical index is saved before embeddings finish
- embedding checkpoints are saved every few batches
- Node heap cap for the indexer

Recommended Render env vars:

```env
ALWAYS_REINDEX_ON_START=false
AUTO_BOOTSTRAP_ON_MISSING_INDEX=true
INDEX_PATH=/YOUR-DISK-MOUNT-PATH/notion-index.json
INDEX_STATUS_PATH=/YOUR-DISK-MOUNT-PATH/index-status.json
INDEXER_HEAP_MB=1536
SAVE_CHECKPOINT_EVERY_BATCHES=10
SLACK_REINDEX_ALLOWED_USER_IDS=U12345678
```

Recommended Slack slash commands:
- `/dt`
- `/reindex`
- `/indexstatus`
- `/race`: the REV12 members' time trial leaderboard (`/race`, `/race all`, `/race share`). Needs `RACE_SUPABASE_URL` and `RACE_SUPABASE_SERVICE_KEY` (the Supabase project behind race.pennelectricracing.com; the service_role key stays on the server). Without them `/race` just links to the game.

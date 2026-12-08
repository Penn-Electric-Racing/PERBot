# Dependency map

Draws the REV12 dependency map from the **REV12 Master Timeline** in Notion, so nobody
edits a diagram by hand. Change a date, a status or a "Blocked by" link in the timeline
and the map follows.

## What it does

| Piece | What happens |
| --- | --- |
| Daily job (`npm run job:dep-map`) | Reads the timeline and redraws the Notion page **REV12 Dependency Map (auto)**: what changed in the last 14 days, the chain that sets the finish, and one diagram per subsystem. |
| `/map` | Replies (only to you) with the links, the chain that sets the finish, and what changed in the last 7 days. |
| `/map refresh` | Redraws the Notion page now. |
| Wednesday meeting notes | Gain a short "Master Timeline changes since last Wednesday" list under General Updates. Left out when nothing changed. |

It sends no Slack message of its own. The Sunday Ops DMs are untouched.

## How it stays idempotent

The job keeps its last read in a state block at the bottom of the page it draws
("PERBot state (do not edit)"). On each run it compares what it would draw with what it
drew last time:

- nothing changed → it writes nothing, so extra or late cron fires are harmless;
- something changed → the change is logged once, with the date it was first seen;
- a read that returns no rows, or fewer than half the rows of the last run, stops the job
  before it touches the page.

It writes the new content before removing the old, so a run that dies halfway leaves two
copies for a day rather than an empty page.

## One-time setup

**1. Give PERBot access in Notion.** Open *REV12 Operations* → `•••` (top right) →
*Connections* → add **PERBot**. That covers the Master Timeline and the auto page, which
both live under it.

**2. Add the slash command.** [api.slack.com/apps](https://api.slack.com/apps) → **PERBot**
→ *Slash Commands* → *Create New Command* → Command `/map`, Short description
`REV12 dependency map`, Usage hint `[refresh | help]` → *Save* → reinstall the app if
Slack asks. (Socket Mode: no request URL.)

**3. First run.** GitHub → *Actions* → **Dependency Map — Daily Redraw** → *Run workflow*
with **dry_run** ticked. The log should say how many rows it read. Then run it again with
**force** ticked and dry_run off, and open the auto page to check the diagrams.

No new secrets: it uses `SLACK_BOT_TOKEN` and `NOTION_API_KEY`.

## Settings (all optional)

| Variable | Default |
| --- | --- |
| `DEP_MAP_TIMELINE_DS_ID` | the REV12 Master Timeline data source |
| `DEP_MAP_PAGE_ID` | the "REV12 Dependency Map (auto)" page |
| `DEP_MAP_INTERACTIVE_URL` | the interactive map; empty hides the link |
| `FORCE_DEP_MAP=true` | run before 6am ET |
| `DEP_MAP_DRY_RUN=true` | read and log, write nothing |

## Notion properties it reads

`Name`, `Status`, `Type`, `Subteam`, `Subsystem`, `Dates`, `Critical path`, `Blocked by`.
Renaming one of these in Notion means updating `timeline.ts`.

## Tests

```bash
npm test          # src/depMap/__tests__/depMap.test.ts covers the diagrams, the diff, the state and /map
npm run check
```

# Meeting Notes Automation

Creates the weekly Mechanical Meeting Notes page in Notion for leads to fill in.

## How it works

Every Wednesday from 11am ET, PERBot creates a "MM/DD Mechanical Meeting" page under REV12
Mechanical Meeting Notes, with empty sections for each subsystem. Leads write their updates
straight into the page. GitHub cron often fires hours late, so any run later that Wednesday, or
before noon on Thursday, still creates it (dated Wednesday); once the page exists, later runs do nothing.

No page is created while `PERBOT_PAUSE_UNTIL` (a GitHub Actions repository variable, `YYYY-MM-DD`)
is in the future. A manual run ignores the pause and the day check.

### Monday update threads (retired)

PERBot used to post a "Weekly Update Thread" in each subsystem channel on Monday and summarize the
replies into the Wednesday page. Nobody replied any more, so the schedule was removed in December
2026. To post them by hand: repo → Actions → "Meeting Notes — Monday Kickoff" → "Run workflow". It
posts once per channel per 24 hours. If threads exist that week, the Wednesday page still picks up
their replies.

## Channel → Subsystem mapping

| Slack channel | Notion section |
| --- | --- |
| `#accumulator` | Accumulator |
| `#drivetrain` | Drivetrain |
| `#suspension` | Suspension ඞ |
| `#driver_interface` | Driver Interface |
| `#aero_composites` | Aerodynamics |
| `#vehicledynamics` | Vehicle Dynamics |

(The channel was `#chassis` until July 2026 — renamed to match the subsystem.)

## Setup (one-time)

### 1. Dependencies

From `PERBot/`:

```bash
npm install @slack/web-api @notionhq/client @google/generative-ai
npm install --save-dev tsx @types/node
```

### 2. GitHub Secrets

Repo → Settings → Secrets and variables → Actions → New repository secret.
Add all three:

- `SLACK_BOT_TOKEN` — starts with `xoxb-`
- `NOTION_API_KEY` — starts with `secret_` or `ntn_`
- `GEMINI_API_KEY` — starts with `AIza` ([get one free](https://aistudio.google.com/apikey))

### 3. Slack bot scopes

The bot needs these scopes in the Slack app config (api.slack.com/apps):

- `chat:write` — post kickoff messages
- `channels:read` — find channels by name
- `channels:history` — read thread replies in public channels
- `groups:history` — same, for any private subsystem channels
- `users:read` — resolve user IDs to display names

After adding scopes, reinstall the app to the workspace and **invite the bot to all 6 subsystem channels** (`/invite @PERBot`).

### 4. Notion integration

The Notion API key must belong to an integration that has been **explicitly shared with the REV12 Mechanical Meeting Notes page** (and the parent REV12 page if relevant).

In Notion: open the page → top right `•••` menu → Connections → add the PERBot integration.

## Testing

Manual run from the GitHub Actions tab:

1. Go to repo → Actions → "Meeting Notes — Monday Kickoff" → "Run workflow"
2. Wait, verify kickoff posts appear in all 6 channels
3. Post a few replies in one of the threads
4. Go to Actions → "Meeting Notes — Wednesday Generate" → "Run workflow"
5. Check Notion for the new "MM/DD Mechanical Meeting" page

Manual runs skip the day and time checks.

## Customizing

| Want to change | Edit |
| --- | --- |
| Channel list / subsystem names | `config.ts` → `SUBSYSTEMS` |
| Parent Notion page (e.g. REV13) | `config.ts` → `NOTION_PARENT_PAGE_ID` |
| Kickoff message wording | `config.ts` → `KICKOFF_MESSAGE` |
| Run time | `.github/workflows/meeting-notes-wednesday.yml` cron + `notesGate.ts` |
| What sections appear in Notion | `notionWriter.ts` → `buildPageBlocks` |
| How Gemini buckets content | `parseUpdates.ts` → the prompt |

## Known v1 limitations

- **Images** in the Slack threads are linked back to (not embedded). The Notion page shows
  `📷 N image(s) posted in thread — view in Slack` with a clickable link.
- **No DST handling beyond Eastern Time.** If PER ever needs this in a non-ET timezone, update
  both the cron expressions and the timezone string in `generateNotes.ts` and `timeCheck.ts`.
- **Run failures aren't reported to Slack.** Check the Actions tab if a Wednesday meeting starts
  without a notes page. The job log will show what broke.

## Replicating for Electrical / other subteams

Most efficient path: duplicate this whole `meetingNotes/` folder as `meetingNotesElectrical/`,
edit the config, and add two more workflow files. Both copies can share the same Slack/Notion/Gemini
credentials in GitHub Secrets — no need to duplicate those.

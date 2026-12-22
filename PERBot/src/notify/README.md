# Notify

Anything PERBot sends that isn't a direct reply to someone goes through `notify.send()`, which decides whether it goes out and logs it in Notion.

Checks, in order; the first that applies decides:

1. **Paused** (`PERBOT_PAUSE_UNTIL`): reminders are dropped.
2. **Muted** in PERBot Message Types: dropped.
3. **Shadow**: sent to the maintainer instead, marked "Would send to <name>" with *Useful* and *Not useful* buttons. The recipient gets nothing. The scorecard reports the share rated useful.
4. **Duplicate**: same type, subject and recipient inside the type's cooldown. Dropped.
5. **Quiet hours** (9pm–9am ET): DMs are held.
6. **Budget**: two reminder DMs per person in seven days. Held, and listed in their next Sunday Ops digest.

A job that claims a run or clears a flag must ask `notify.canSend()` first.

This repo is public, and so are its Actions logs. Dry runs print message text, so run them locally.

## Setup (once)

1. Give PERBot's Notion integration access to the parent page.
2. `npm run notify:setup -- <parent page id>` creates and seeds both databases and prints two IDs.
3. Set `NOTION_MESSAGE_TYPES_DS_ID` and `NOTION_MESSAGE_LOG_DS_ID` as GitHub Actions variables and in the server's `.env`. Until both are set, messages still send but nothing is logged or budgeted.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `NOTIFY_DRY_RUN` | `false` | Print messages instead of sending them |
| `NOTIFY_WEEKLY_REMINDER_BUDGET` | `2` | Reminder DMs per person in seven days |
| `NOTIFY_AUTO_MUTE_MIN_SENT` | `5` | Sent per week before a type can be muted |
| `NOTIFY_AUTO_MUTE_ACTED_SHARE` | `0.3` | Muted when under this share acted on, two weeks running |

The scorecard (`npm run job:scorecard`, Mondays 9am ET) reports last week and does the muting. To undo a mute, set the type's Status back to Live in Notion.

import type { App } from '@slack/bolt';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { escapeSlack } from '../utils/text.js';
import { logVote, readLog, type LoggedAnswer } from './log.js';

/** 👍 / 👎 under an answer, the short form behind 👎, and the maintainer's report. */
const UP = 'answer_up';
const DOWN = 'answer_down';
const FORM = 'answer_down_form';

export function feedbackBlock(answerId: string): any {
  const button = (action_id: string, text: string) => ({ type: 'button', action_id, value: answerId, text: { type: 'plain_text', text, emoji: true } });
  return { type: 'actions', block_id: `feedback:${answerId}`, elements: [button(UP, ':+1: Helpful'), button(DOWN, ':-1: Not right')] };
}

const REASONS = ['Wrong', 'Out of date', 'Missed the point', 'Couldn\'t find it', 'Too long or unclear'];

function form(answerId: string, channel: string, ts: string) {
  const option = (text: string) => ({ text: { type: 'plain_text', text }, value: text });
  return {
    type: 'modal' as const,
    callback_id: FORM,
    private_metadata: JSON.stringify({ id: answerId, channel, ts }),
    title: { type: 'plain_text' as const, text: 'What went wrong?' },
    submit: { type: 'plain_text' as const, text: 'Send' },
    close: { type: 'plain_text' as const, text: 'Skip' },
    blocks: [
      { type: 'input', block_id: 'reason', optional: true, label: { type: 'plain_text', text: 'The answer was' }, element: { type: 'radio_buttons', action_id: 'v', options: REASONS.map(option) } },
      {
        type: 'input', block_id: 'correct', optional: true,
        label: { type: 'plain_text', text: "What's the right answer?" },
        hint: { type: 'plain_text', text: 'PERBot is tested against this later. Leave it blank if you don\'t know.' },
        element: { type: 'plain_text_input', action_id: 'v', multiline: true, max_length: 1500 },
      },
    ] as any[],
  };
}

export interface DownVote {
  answerId: string;
  user: string;
  correct?: string;
  channel: string;
  ts: string;
}

export function registerFeedback(app: App, onCorrection?: (vote: DownVote) => Promise<void>): void {
  app.action(UP, async ({ ack, body, action, client }) => {
    await ack();
    const b = body as any;
    await logVote({ id: (action as any).value, user: b.user.id, vote: 'up' });
    await client.chat.postEphemeral({ channel: b.channel.id, user: b.user.id, thread_ts: b.message?.thread_ts, text: 'Thanks, noted.' }).catch(() => undefined);
  });

  app.action(DOWN, async ({ ack, body, action, client }) => {
    await ack();
    const b = body as any;
    const id = (action as any).value as string;
    // Open first: the trigger expires in 3 seconds. The vote counts even if they skip the form.
    await client.views.open({ trigger_id: b.trigger_id, view: form(id, b.channel?.id ?? '', b.message?.ts ?? '') }).catch((err) => logger.warn('Could not open the feedback form.', err));
    await logVote({ id, user: b.user.id, vote: 'down' });
  });

  app.view(FORM, async ({ ack, body, view }) => {
    await ack();
    const { id, channel, ts } = JSON.parse(view.private_metadata) as { id: string; channel: string; ts: string };
    const values = view.state.values as any;
    const reason: string | undefined = values.reason?.v?.selected_option?.value;
    const correct: string | undefined = values.correct?.v?.value?.trim() || undefined;
    await logVote({ id, user: body.user.id, vote: 'down', reason, correct });
    if (correct) await onCorrection?.({ answerId: id, user: body.user.id, correct, channel, ts }).catch((err) => logger.error('Could not propose the correction.', err));
  });
}

const median = (n: number[]): number => [...n].sort((a, b) => a - b)[Math.floor(n.length / 2)] ?? 0;

export function buildReport(entries: LoggedAnswer[], days: number, linkFor: (e: LoggedAnswer) => string | undefined, now = Date.now()): string {
  const recent = entries.filter((e) => now - Date.parse(e.at) < days * 86_400_000);
  if (!recent.length) return `No questions logged in the last ${days} days.`;
  const count = (f: (e: LoggedAnswer) => boolean) => recent.filter(f).length;
  const share = (n: number) => `${n} (${Math.round((100 * n) / recent.length)}%)`;
  const down = recent.filter((e) => e.votes.some((v) => v.vote === 'down'));
  const gaps = recent.filter((e) => e.outcome === 'not found' && !down.includes(e));
  const line = (e: LoggedAnswer) => {
    const link = linkFor(e);
    const vote = e.votes.find((v) => v.vote === 'down');
    const why = [vote?.reason, vote?.correct && `should be: ${vote.correct}`].filter(Boolean).join('; ');
    const q = escapeSlack(e.question.replace(/\s+/g, ' ').replace(/\|/g, '/').slice(0, 110));
    return `• ${link ? `<${link}|${q}>` : q}${why ? `: _${escapeSlack(why.slice(0, 160))}_` : ''}`;
  };
  const section = (title: string, list: LoggedAnswer[]) => (list.length ? [`\n*${title}*`, ...list.slice(-12).reverse().map(line), ...(list.length > 12 ? [`…and ${list.length - 12} more`] : [])] : []);
  return [
    `*PERBot answers, last ${days} days*`,
    `${recent.length} questions. Answered ${share(count((e) => e.outcome === 'answered'))}, partly ${share(count((e) => e.outcome === 'partly'))}, not found ${share(count((e) => e.outcome === 'not found'))}.`,
    `:+1: ${count((e) => e.votes.some((v) => v.vote === 'up'))}   :-1: ${down.length}   typical time ${Math.round(median(recent.map((e) => e.seconds)))}s`,
    ...section('Marked not right', down),
    ...section("Couldn't find an answer", gaps),
  ].join('\n');
}

export const REPORT_REQUEST = /^(?:answers?|feedback) report(?: (?:for )?(?:the )?(?:last )?(\d{1,3}) days?)?[.?!]?$/i;

/** "@PERBot answer report": sent as a DM, and only to the maintainer, because it quotes what people asked. */
export async function sendReport(client: any, user: string, days: number): Promise<string> {
  if (!config.notify.maintainerSlackId || user !== config.notify.maintainerSlackId) return 'Only the PERBot maintainer can see that report.';
  const entries = await readLog();
  const links = new Map<string, string>();
  for (const e of entries.filter((x) => x.ts && (x.outcome === 'not found' || x.votes.some((v) => v.vote === 'down'))).slice(-30)) {
    const res = await client.chat.getPermalink({ channel: e.channel, message_ts: e.ts }).catch(() => null);
    if (res?.permalink) links.set(e.id, res.permalink);
  }
  await client.chat.postMessage({ channel: user, text: buildReport(entries, days, (e) => links.get(e.id)).slice(0, 11_000), unfurl_links: false });
  return 'Sent it to you in a DM.';
}

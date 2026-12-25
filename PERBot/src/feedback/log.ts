import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { redactSecrets } from '../utils/redact.js';

/**
 * What people ask, how PERBot answered, and what they thought of it. An append-only file on the bot's
 * own disk: answers and votes are separate lines, joined when read. The asker is not recorded.
 */
export type Outcome = 'answered' | 'partly' | 'not found';

export interface AnswerEntry {
  t: 'answer';
  id: string;
  at: string;
  channel: string;
  ts?: string;
  kind: string;
  question: string;
  answer: string;
  outcome: Outcome;
  sources: string[];
  model: string;
  seconds: number;
}

export interface VoteEntry {
  t: 'vote';
  id: string;
  at: string;
  /** Slack id, so one person's second click replaces their first. */
  user: string;
  vote: 'up' | 'down';
  reason?: string;
  /** What the right answer is, in the voter's words. */
  correct?: string;
}

export interface LoggedAnswer extends AnswerEntry {
  votes: VoteEntry[];
}

const KEEP_DAYS = 180;
let writing: Promise<void> = Promise.resolve();

export const newAnswerId = (): string => randomBytes(6).toString('hex');

const GAP =
  /\b(?:could(?:n't| not)|can(?:'t|not)|did(?:n't| not)|does(?:n't| not)|do(?:n't| not)) (?:find|verify|confirm|see|say|cover|tell|show)\b|\b(?:records|docs|sources|notes) (?:are thin|don't|do not)\b|\bno (?:record|mention|evidence) of\b/i;

/** Read off the reply itself: an admission in the opening means the question wasn't really answered. */
export function outcomeOf(answer: string, sourceCount: number): Outcome {
  const text = answer.replace(/’/g, "'");
  const opening = text.slice(0, 220);
  if (GAP.test(opening)) return 'not found';
  return GAP.test(text) || sourceCount === 0 ? 'partly' : 'answered';
}

function append(entry: AnswerEntry | VoteEntry): Promise<void> {
  writing = writing
    .then(async () => {
      await fs.mkdir(path.dirname(config.feedback.logPath), { recursive: true, mode: 0o700 });
      await fs.appendFile(config.feedback.logPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    })
    .catch((err) => logger.warn('Could not write to the answer log.', err));
  return writing;
}

export function logAnswer(entry: Omit<AnswerEntry, 't' | 'at' | 'outcome'>): Promise<void> {
  return append({
    ...entry,
    t: 'answer',
    at: new Date().toISOString(),
    outcome: outcomeOf(entry.answer, entry.sources.length),
    question: redactSecrets(entry.question).slice(0, 600),
    answer: redactSecrets(entry.answer).slice(0, 3000),
  });
}

export function logVote(entry: Omit<VoteEntry, 't' | 'at'>): Promise<void> {
  const clean = (s?: string) => (s?.trim() ? redactSecrets(s.trim()).slice(0, 1500) : undefined);
  return append({ ...entry, t: 'vote', at: new Date().toISOString(), reason: clean(entry.reason), correct: clean(entry.correct) });
}

export function parseLog(raw: string): LoggedAnswer[] {
  const answers = new Map<string, LoggedAnswer>();
  const votes: VoteEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as AnswerEntry | VoteEntry;
      if (entry.t === 'answer') answers.set(entry.id, { ...entry, votes: [] });
      else if (entry.t === 'vote') votes.push(entry);
    } catch {
      // A line cut off by a crash loses one entry, not the log.
    }
  }
  for (const v of votes) {
    const answer = answers.get(v.id);
    if (answer) answer.votes = [...answer.votes.filter((x) => x.user !== v.user), v];
  }
  return [...answers.values()];
}

export async function readLog(): Promise<LoggedAnswer[]> {
  await writing;
  return parseLog(await fs.readFile(config.feedback.logPath, 'utf8').catch(() => ''));
}

/** Drops entries older than the retention period. Run at startup. */
export async function pruneLog(now = Date.now()): Promise<void> {
  const raw = await fs.readFile(config.feedback.logPath, 'utf8').catch(() => '');
  const lines = raw.split('\n').filter(Boolean);
  const kept = lines.filter((l) => {
    const at = l.match(/"at":"([^"]+)"/)?.[1];
    return !at || now - Date.parse(at) < KEEP_DAYS * 86_400_000;
  });
  if (kept.length === lines.length) return;
  writing = writing.then(async () => {
    await fs.writeFile(`${config.feedback.logPath}.tmp`, kept.map((l) => `${l}\n`).join(''), { mode: 0o600 });
    await fs.rename(`${config.feedback.logPath}.tmp`, config.feedback.logPath);
  });
  await writing;
}

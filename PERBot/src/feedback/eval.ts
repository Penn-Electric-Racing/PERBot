import fs from 'node:fs/promises';
import { config } from '../config.js';
import { answerLookup } from '../services/answerer.js';
import { loadIndex } from '../services/index-store.js';
import { getOpenAIClient } from '../services/llm.js';
import { planMention } from '../services/plan.js';
import { loadPrivateIndex } from '../services/privateIndex.js';
import { recordUsage } from '../services/usage.js';
import { readLog, type LoggedAnswer } from './log.js';

/**
 * Re-asks real questions and checks the answers: `npm run answers:eval` (on the server; it costs a few
 * cents a question). Cases are the hand-checked ones in `data/private/eval-cases.json`
 * ([{question, expect}]), plus logged answers someone corrected or marked helpful.
 */
export interface EvalCase {
  question: string;
  expect: string;
  from: 'checked' | 'corrected' | 'liked';
}

export function casesFromLog(entries: LoggedAnswer[]): EvalCase[] {
  const cases = new Map<string, EvalCase>();
  for (const e of entries) {
    if (e.kind !== 'lookup') continue;
    const corrected = [...e.votes].reverse().find((v) => v.vote === 'down' && v.correct)?.correct;
    const liked = e.outcome === 'answered' && e.votes.some((v) => v.vote === 'up') && !e.votes.some((v) => v.vote === 'down');
    const key = e.question.toLowerCase();
    if (corrected) cases.set(key, { question: e.question, expect: corrected, from: 'corrected' });
    else if (liked && !cases.has(key)) cases.set(key, { question: e.question, expect: e.answer, from: 'liked' });
  }
  return [...cases.values()];
}

async function judge(c: EvalCase, answer: string): Promise<{ pass: boolean; why: string }> {
  const response = await getOpenAIClient().responses.create({
    model: config.budget.savingModel,
    input: `Does ANSWER agree with EXPECTED on what QUESTION asks? Extra detail, different wording and newer status are fine. Fail it if it contradicts EXPECTED, or doesn't give the key fact.\n\nQUESTION: ${c.question}\n\nEXPECTED: ${c.expect.slice(0, 1500)}\n\nANSWER: ${answer}`,
    reasoning: { effort: 'low' },
    text: { format: { type: 'json_schema', name: 'verdict', strict: true, schema: { type: 'object', additionalProperties: false, required: ['pass', 'why'], properties: { pass: { type: 'boolean' }, why: { type: 'string' } } } } },
  });
  await recordUsage(config.budget.savingModel, response.usage);
  return JSON.parse(response.output_text);
}

async function main(): Promise<void> {
  const checked = JSON.parse(await fs.readFile(config.feedback.casesPath, 'utf8').catch(() => '[]')) as Array<{ question: string; expect: string }>;
  const limit = Number(process.argv[2] ?? 40);
  const cases = [...checked.map((c): EvalCase => ({ ...c, from: 'checked' })), ...casesFromLog(await readLog())].slice(0, limit);
  if (!cases.length) return console.log('No cases yet.');
  const docs = await loadIndex();
  if (!docs) throw new Error('No docs index.');
  await loadPrivateIndex();
  let passed = 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < cases.length) {
        const c = cases[next++]!;
        const started = Date.now();
        try {
          const plan = await planMention({ mention: { full: c.question, request: c.question }, inThread: false });
          const answer = await answerLookup(docs, { plan: { ...plan, kind: 'lookup', sources: plan.sources.length ? plan.sources : ['docs', 'slack'] }, allowPrivate: true });
          const v = await judge(c, answer.summary);
          if (v.pass) passed++;
          console.log(`${v.pass ? '✓' : '✗'} [${c.from}] ${c.question} (${((Date.now() - started) / 1000).toFixed(0)}s)${v.pass ? '' : `\n    ${v.why}\n    got: ${answer.summary.replace(/\s+/g, ' ').slice(0, 220)}`}`);
        } catch (err) {
          console.log(`✗ [${c.from}] ${c.question}\n    ${String(err)}`);
        }
      }
    })
  );
  console.log(`${passed}/${cases.length} answers agree`);
}

if (process.argv[1]?.match(/feedback[/\\]eval\.[jt]s$/)) {
  main().then(() => process.exit(0), (err) => {
    console.error(err);
    process.exit(1);
  });
}

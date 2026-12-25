import { config } from '../config.js';
import { embedQuery, getOpenAIClient, wellFormed } from '../services/llm.js';
import { recordUsage } from '../services/usage.js';
import { redactSecrets } from '../utils/redact.js';
import { JsonStore } from './store.js';

/**
 * "That's wrong, we switched to X": kept once a lead approves it, then offered as a source whenever a
 * related question comes up. Dated and attributed, so a newer doc can still win.
 */
export interface Correction {
  at: string;
  /** What someone would ask to get this. */
  about: string;
  fact: string;
  by: string;
  byId: string;
  link: string;
  channel: string;
  threadTs: string;
  status: 'waiting' | 'approved';
  approvedBy?: string;
  vector?: number[];
}

export const corrections = new JsonStore<Correction>(config.actions.correctionsPath);
export const approvers = (): string[] => (config.actions.correctionApprovers.length ? config.actions.correctionApprovers : [config.notify.maintainerSlackId]).filter(Boolean);

/** The claim as one standalone sentence, or null when there isn't one ("that's wrong"). */
export async function extractCorrection(message: string, thread: string): Promise<{ about: string; fact: string } | null> {
  const response = await getOpenAIClient().responses.create(
    {
      model: config.answers.smallModel,
      input: wellFormed(`Someone on Penn Electric Racing is correcting PERBot. Write down the corrected fact.\nfact: one or two standalone sentences stating what is true now, using the thread only to fill in what "it" or "that" means. Keep part numbers, values and names exactly. Add nothing they didn't say. Empty if they only say it's wrong without saying what's right, or if it is about a person's private life, an insult or a joke.\nabout: the question this answers.\n\nThread:\n${thread}\n\nTheir message: ${message}`),
      reasoning: { effort: 'low' },
      text: { format: { type: 'json_schema', name: 'correction', strict: true, schema: { type: 'object', additionalProperties: false, required: ['about', 'fact'], properties: { about: { type: 'string' }, fact: { type: 'string' } } } } },
    },
    { timeout: 20_000 }
  );
  await recordUsage(config.answers.smallModel, response.usage);
  const raw = JSON.parse(response.output_text) as { about: string; fact: string };
  return raw.fact.trim() ? { about: raw.about.trim().slice(0, 300), fact: redactSecrets(raw.fact.trim()).slice(0, 800) } : null;
}

export async function approve(id: string, approver: string): Promise<Correction | null> {
  const c = await corrections.get(id);
  if (!c || c.status === 'approved') return null;
  const vector = [...(await embedQuery(`${c.about}\n${c.fact}`))].map((x) => Math.round(x * 1e5) / 1e5);
  const next: Correction = { ...c, status: 'approved', approvedBy: approver, vector };
  await corrections.set(id, next);
  return next;
}

const cosine = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  let dot = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    x += a[i]! ** 2;
    y += b[i]! ** 2;
  }
  return dot / Math.sqrt(x * y || 1);
};

/** Approved corrections related to a question, closest first. */
export async function relevantCorrections(question: string): Promise<Correction[]> {
  const approved = (await corrections.all()).map(([, c]) => c).filter((c) => c.status === 'approved' && c.vector);
  if (!approved.length) return [];
  const q = await embedQuery(question);
  return approved.map((c) => ({ c, s: cosine(q, c.vector!) })).filter((x) => x.s >= 0.45).sort((a, b) => b.s - a.s).slice(0, 3).map((x) => x.c);
}

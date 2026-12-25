import fs from 'node:fs/promises';
import path from 'node:path';
import type OpenAI from 'openai';
import { config } from '../config.js';
import { teamToday } from '../utils/dates.js';
import { logger } from '../utils/logger.js';

/**
 * Tracks what question answering costs and steps down to cheaper models before the budget is gone:
 *   full      the answer model, with follow-up lookups
 *   saving    the fallback model, once today's cap or 70% of the month's is spent
 *   minimal   the small model and no follow-up lookups, once the month's cap is spent
 * PERBot keeps answering in every mode; `minimal` costs a fraction of a cent per question.
 */
export type BudgetMode = 'full' | 'saving' | 'minimal';

/** USD per 1M tokens: input, cached input, output (OpenAI's pricing page, 2026-12-24). */
const PRICES: Record<string, [number, number, number]> = {
  'gpt-6.3-astra': [8, 0.4, 40],
  'gpt-6.2-astra': [8, 0.4, 40],
  'gpt-6.2-sol': [2, 0.1, 10],
  'gpt-6.1-sol': [2, 0.1, 10],
  'gpt-6.1-terra': [1, 0.05, 5],
  'gpt-6-luna': [0.1, 0.01, 0.5],
  'gpt-5.4-mini': [0.75, 0.075, 4.5],
  'gpt-5.4-nano': [0.2, 0.02, 1.25],
};
/** An unlisted model is assumed to be expensive, so a typo can't quietly outrun the budget. */
const UNKNOWN_PRICE = PRICES['gpt-6.3-astra']!;

export function costOf(model: string, usage: { input: number; cached: number; output: number }): number {
  const [input, cached, output] = PRICES[model] ?? UNKNOWN_PRICE;
  return ((usage.input - usage.cached) * input + usage.cached * cached + usage.output * output) / 1_000_000;
}

interface Ledger {
  month: string;
  day: string;
  monthUsd: number;
  dayUsd: number;
  calls: number;
}

export function budgetMode(l: Pick<Ledger, 'monthUsd' | 'dayUsd'>, monthly: number, daily: number): BudgetMode {
  if (l.monthUsd >= monthly) return 'minimal';
  if (l.dayUsd >= daily || l.monthUsd >= monthly * 0.7) return 'saving';
  return 'full';
}

let ledger: Ledger | null = null;
let writing: Promise<void> = Promise.resolve();
let lastMode: BudgetMode = 'full';
let onChange: ((mode: BudgetMode, l: Ledger) => void) | null = null;

export function onBudgetChange(fn: (mode: BudgetMode, l: Ledger) => void): void {
  onChange = fn;
}

async function current(): Promise<Ledger> {
  const day = teamToday();
  const month = day.slice(0, 7);
  if (!ledger) {
    try {
      ledger = JSON.parse(await fs.readFile(config.budget.ledgerPath, 'utf8')) as Ledger;
      lastMode = budgetMode(ledger, config.budget.monthlyUsd, config.budget.dailyUsd);
    } catch {
      ledger = { month, day, monthUsd: 0, dayUsd: 0, calls: 0 };
    }
  }
  if (ledger.month !== month) Object.assign(ledger, { month, monthUsd: 0, calls: 0 });
  if (ledger.day !== day) Object.assign(ledger, { day, dayUsd: 0 });
  return ledger;
}

export async function currentMode(): Promise<BudgetMode> {
  return budgetMode(await current(), config.budget.monthlyUsd, config.budget.dailyUsd);
}

export async function answerModel(): Promise<string> {
  const mode = await currentMode();
  return mode === 'full' ? config.openai.answerModel : mode === 'saving' ? config.budget.savingModel : config.answers.smallModel;
}

export async function recordUsage(model: string, usage: OpenAI.Responses.ResponseUsage | undefined): Promise<void> {
  if (!usage) return;
  await add(costOf(model, {
    input: usage.input_tokens,
    cached: usage.input_tokens_details?.cached_tokens ?? 0,
    output: usage.output_tokens,
  }));
}

async function add(usd: number): Promise<void> {
  const l = await current();
  l.monthUsd += usd;
  l.dayUsd += usd;
  l.calls += 1;
  const mode = budgetMode(l, config.budget.monthlyUsd, config.budget.dailyUsd);
  if (mode !== lastMode) {
    logger.warn(`OpenAI budget mode ${lastMode} → ${mode}: $${l.dayUsd.toFixed(2)} today, $${l.monthUsd.toFixed(2)} this month.`);
    lastMode = mode;
    onChange?.(mode, { ...l });
  }
  const snapshot = JSON.stringify(l);
  writing = writing
    .then(async () => {
      await fs.mkdir(path.dirname(config.budget.ledgerPath), { recursive: true });
      await fs.writeFile(`${config.budget.ledgerPath}.tmp`, snapshot);
      await fs.rename(`${config.budget.ledgerPath}.tmp`, config.budget.ledgerPath);
    })
    .catch((err) => logger.warn('Could not save the usage ledger.', err));
}

/** OpenAI's own tools are billed per use on top of tokens. */
export const TOOL_USD = { web_search: 0.01, code_interpreter: 0.03 };

export async function recordToolCost(usd: number): Promise<void> {
  if (usd > 0) await add(usd);
}

export async function usageSummary(): Promise<string> {
  const l = await current();
  return `*OpenAI spend on questions:* $${l.dayUsd.toFixed(2)} today (cap $${config.budget.dailyUsd}), $${l.monthUsd.toFixed(2)} this month (cap $${config.budget.monthlyUsd}), mode ${await currentMode()}`;
}

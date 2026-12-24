/** Caps how often other bots can make PERBot reply in one thread. People are never limited. */
const MAX_TURNS = 6;
const WINDOW_MS = 10 * 60_000;
const turns = new Map<string, number[]>();

export function botTurnAllowed(key: string, now = Date.now()): boolean {
  for (const [k, times] of turns) if (now - times.at(-1)! > WINDOW_MS) turns.delete(k);
  const recent = (turns.get(key) ?? []).filter((t) => now - t <= WINDOW_MS);
  if (recent.length >= MAX_TURNS) return false;
  turns.set(key, [...recent, now]);
  return true;
}

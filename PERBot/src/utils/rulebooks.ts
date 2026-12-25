/** The official rulebook, not our notes about it: worth indexing to the last page. */
export function isRulebook(title: string): boolean {
  const t = title.replace(/[_-]+/g, ' ');
  return /\b(?:fsae|formula sae|fsg|formula student)\b.*\brules\b/i.test(t) && !/\b(?:review|breakdown|notes?|check|summary|award|cost)\b/i.test(t);
}

const yearOf = (text: string): number => Number(text.match(/(?<!\d)20[1-3]\d(?!\d)/)?.[0] ?? 0);
const ABOUT_RULES = /\b(?:rules?|rulebook|legal|illegal|allowed|compliant|compliance|tech inspection|scrutineering|require[ds]?|requirements?)\b|\b(?:EV|T|F|VE|IN|GR|AD|D|S)\.\d/i;

/**
 * Drive holds a rulebook per season, several of them in copies, and each is hundreds of passages long.
 * Keeps one: the season the question names, otherwise the newest. It ranks lower when the question isn't
 * about rules, so "which harness do we use" finds our own docs first. Expects best first; returns best first.
 */
export function oneRulebook<T extends { page: { title: string; source: string }; score: number }>(ranked: T[], query: string): T[] {
  const isBook = (r: T) => r.page.source === 'drive' && isRulebook(r.page.title);
  const books = ranked.filter(isBook);
  if (!books.length) return ranked;
  const asked = yearOf(query);
  const years = books.map((b) => yearOf(b.page.title));
  const year = years.includes(asked) ? asked : Math.max(...years);
  const keep = books.find((b) => yearOf(b.page.title) === year)!;
  // The kept season stands in for whichever one matched best: their wording is nearly the same.
  const score = books[0]!.score * (ABOUT_RULES.test(query) ? 1 : 0.6);
  return [...ranked.filter((r) => !isBook(r)), { ...keep, score }].sort((a, b) => b.score - a.score);
}

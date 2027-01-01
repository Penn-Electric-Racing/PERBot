import type { LoadedIndex } from './index-store.js';

/** "Sam Lee (2026-11-16): text" — how Slack conversations are stored in the private index. */
const LINE = /^(.{2,60}?) \((\d{4}-\d{2}-\d{2})\): (.+)$/;

interface Said {
  name: string;
  date: string;
  text: string;
}

function slackLines(loaded: LoadedIndex): Said[] {
  const slack = new Set(loaded.index.pages.filter((p) => p.source === 'slack' || p.source === 'social').map((p) => p.id));
  const seen = new Set<string>();
  const lines: Said[] = [];
  for (const chunk of loaded.index.chunks) {
    if (!slack.has(chunk.pageId)) continue;
    for (const line of chunk.text.split('\n')) {
      const m = LINE.exec(line);
      // Chunks overlap, so the same message can appear twice.
      if (!m || seen.has(line)) continue;
      seen.add(line);
      lines.push({ name: m[1]!, date: m[2]!, text: m[3]! });
    }
  }
  return lines.sort((a, b) => b.date.localeCompare(a.date));
}

const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}'-]+/gu) ?? [];

/** Teammates a message names: by full name, first or last name, or a nickname that starts one ("theo"). */
export function namedIn(text: string, roster: string[]): string[] {
  const said = words(text);
  const score = (name: string): number => {
    const parts = words(name);
    const exact = parts.filter((p) => p.length > 2 && said.includes(p)).length;
    return exact * 2 || (parts.some((p) => said.some((w) => w.length >= 4 && p.startsWith(w))) ? 1 : 0);
  };
  return roster.map((name) => ({ name, s: score(name) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).map((x) => x.name);
}

const clip = (s: string): string => (s.length > 240 ? `${s.slice(0, 240)}…` : s);

/** What the people named in a message have been saying in the work and social channels, and what was said to them. */
export function teammateHistory(loaded: LoadedIndex, text: string, maxPeople = 3): string {
  const lines = slackLines(loaded);
  return namedIn(text, [...new Set(lines.map((l) => l.name))])
    .slice(0, maxPeople)
    .map((name) => {
      const own = lines.filter((l) => l.name === name);
      const about = lines.filter((l) => l.name !== name && l.text.includes(`@${name}`));
      const show = (list: Said[], n: number) => list.filter((l) => l.text.length > 30).slice(0, n).map((l) => `- ${l.date} ${l.name}: ${clip(l.text)}`).join('\n');
      return `TEAMMATE ${name}: ${own.length} messages in the channels I read since ${own.at(-1)!.date}, last on ${own[0]!.date}. Tagged by others ${about.length} times.\nTheir recent messages:\n${show(own, 14)}${about.length ? `\nSaid to or about them:\n${show(about, 8)}` : ''}`;
    })
    .join('\n\n');
}

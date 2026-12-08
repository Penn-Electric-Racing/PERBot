import { byId, dateLabel, isOpen } from './graph.js';
import type { TimelineRow } from './timeline.js';

/**
 * Mermaid text for the Notion page. Pure: rows in, diagram source out, so the tests can
 * pin the exact output. Colors follow the PER style guide (black, white, grey, #ED2027).
 */

const CLASS_DEFS: Record<string, string> = {
  todo: 'fill:#ffffff,stroke:#1b1b1b,color:#111111',
  prog: 'fill:#1b1b1b,stroke:#1b1b1b,color:#ffffff',
  done: 'fill:#e6e6e3,stroke:#b5b5b0,color:#555555',
  ext: 'fill:#ffffff,stroke:#8a8a8a,color:#555555,stroke-dasharray:4 3',
  crit: 'stroke:#ED2027,stroke-width:3px',
};

/** Text safe inside a quoted Mermaid label. */
export function label(text: string, max = 48): string {
  const flat = text.replace(/[\r\n`]+/g, ' ').replace(/\s+/g, ' ').trim();
  const cut = flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
  return cut.replace(/&/g, '#amp;').replace(/"/g, '#quot;').replace(/</g, '#lt;').replace(/>/g, '#gt;');
}

const statusClass = (row: TimelineRow): string => (row.status === 'Done' ? 'done' : row.status === 'In progress' ? 'prog' : 'todo');

function render(nodes: { row: TimelineRow; external?: boolean }[], edges: [string, string][], direction: 'LR' | 'TB'): string {
  const names = new Map(nodes.map((n, i) => [n.row.id, `n${i}`]));
  const lines = [`flowchart ${direction}`];
  const used = new Set<string>();
  for (const { row, external } of nodes) {
    const extra = external && row.subsystem ? `<br/>${label(row.subsystem, 24)}` : '';
    const cls = external ? 'ext' : statusClass(row);
    used.add(cls);
    lines.push(`  ${names.get(row.id)}["${label(row.name)}<br/>${dateLabel(row)}${extra}"]:::${cls}`);
  }
  for (const [from, to] of edges) lines.push(`  ${names.get(from)} --> ${names.get(to)}`);
  const critical = nodes.filter((n) => n.row.critical && !n.external).map((n) => names.get(n.row.id));
  if (critical.length) used.add('crit');
  // only the styles this diagram uses, in a fixed order
  for (const [name, style] of Object.entries(CLASS_DEFS)) if (used.has(name)) lines.push(`  classDef ${name} ${style}`);
  if (critical.length) lines.push(`  class ${critical.join(',')} crit`);
  return lines.join('\n');
}

/** A straight chain, oldest first: A --> B --> C. */
export function chainDiagram(chain: TimelineRow[]): string | null {
  if (chain.length < 2) return null;
  const edges: [string, string][] = chain.slice(1).map((row, i) => [chain[i]!.id, row.id]);
  return render(chain.map((row) => ({ row })), edges, 'LR');
}

/**
 * One subsystem: its open rows, the open rows elsewhere that they wait on (dashed), and
 * the links between them. Null when there are no links to draw.
 */
export function subsystemDiagram(subsystem: string, rows: TimelineRow[]): string | null {
  const index = byId(rows);
  const own = rows.filter((r) => r.subsystem === subsystem && isOpen(r));
  const ownIds = new Set(own.map((r) => r.id));
  const external = new Map<string, TimelineRow>();
  const edges: [string, string][] = [];
  for (const row of own) {
    for (const id of row.blockedBy) {
      const blocker = index.get(id);
      if (!blocker || !isOpen(blocker)) continue;
      if (!ownIds.has(id)) external.set(id, blocker);
      edges.push([id, row.id]);
    }
  }
  if (!edges.length) return null;
  const order = (a: TimelineRow, b: TimelineRow): number => (a.start ?? '9999').localeCompare(b.start ?? '9999') || a.name.localeCompare(b.name);
  const nodes = [...[...external.values()].sort(order).map((row) => ({ row, external: true })), ...own.sort(order).map((row) => ({ row }))];
  return render(nodes, edges, 'LR');
}

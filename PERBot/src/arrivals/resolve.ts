import { matchSlip } from './match.js';
import { eligibleRows, groupOrders, isStale, orderKey, ordersForVendor, rankOrders } from './orders.js';
import { pickOrders, type Pick } from './pick.js';
import type { ArrivalRow, Extraction, OpenOrder, Resolution, Scan, SlipMatch } from './types.js';

/**
 * One scanned photo → Resolutions, strongest evidence first, per package:
 *   1. part numbers / requisition on a slip (deterministic `matchSlip`) — exact or strong wins outright;
 *   2. text evidence (item hints, slip descriptions) → the model picks among that vendor's open
 *      orders (or all open orders when the vendor is unknown), validated against what we offered —
 *      up to 3 orders, since one message often lists several items;
 *   3. a weak slip match, if that's all there is;
 *   4. vendor known → a pick-list of its most plausible open orders — never one older than STALE_DAYS,
 *      which on vendor alone is nearly always long delivered and simply never marked;
 *   5. nothing.
 * Only orders that went out before the photo are candidates (`eligibleRows`), rows claimed by an
 * earlier package in the same photo aren't offered again, and neither are orders someone already
 * called wrong in this thread (`exclude`, by `OpenOrder.key`).
 */

export type Picker = (pkg: Extraction, orders: OpenOrder[], messageText: string) => Promise<Pick[]>;

function pickToMatch(pick: Pick): SlipMatch {
  return {
    confidence: pick.confidence === 'high' ? 'strong' : 'weak',
    runId: pick.order.runId,
    orderRows: pick.order.rows,
    matchedRows: pick.rows,
    lines: [],
  };
}

/** Notion page ids (undashed) linked in a message: ".../12-2-Oshcut-order-<id>?source=…", or a row peeked over a view ("?p=<id>"). */
export function linkedPageIds(text: string): string[] {
  const ids = new Set<string>();
  for (const [raw] of text.matchAll(/https?:\/\/[^\s<>|]+/g)) {
    try {
      const url = new URL(raw.replace(/&amp;/g, '&'));
      if (!/(^|\.)notion\.(so|com|site)$/i.test(url.hostname)) continue;
      const id = (url.searchParams.get('p') ?? url.pathname).replace(/-/g, '').match(/[0-9a-f]{32}(?=\/?$)/i)?.[0];
      if (id) ids.add(id.toLowerCase());
    } catch {
      // not a URL after all
    }
  }
  return [...ids];
}

/** Someone pasted the order's Notion link: that's the answer, no photo reading or guessing needed. One card per order. */
export function resolveLinked(ids: string[], openRows: ArrivalRow[]): Resolution[] {
  const wanted = new Set(ids);
  return groupOrders(openRows).flatMap((o): Resolution[] => {
    const rows = o.rows.filter((r) => wanted.has(r.id.replace(/-/g, '').toLowerCase()));
    if (!rows.length) return [];
    const match: SlipMatch = { confidence: 'strong', runId: o.runId, orderRows: o.rows, matchedRows: rows, lines: [] };
    return [{ pkg: 0, kind: 'match', match, evidence: 'you linked it in Notion', key: o.key }];
  });
}

type Unindexed = Resolution extends infer R ? (R extends any ? Omit<R, 'pkg'> : never) : never;

export async function resolvePackage(
  pkg: Extraction,
  rows: ArrivalRow[],
  asOf: Date,
  messageText: string,
  picker: Picker = pickOrders
): Promise<Unindexed[]> {
  const orders = groupOrders(rows);
  const vendorOrders = ordersForVendor(orders, pkg.vendor);
  // The matched order's key, and the vendor's other open orders as a fallback list.
  const around = (match: SlipMatch) => {
    const ids = new Set(match.orderRows.map((r) => r.id));
    const home = orders.find((o) => o.rows.some((r) => ids.has(r.id)));
    const sameVendor = home ? ordersForVendor(orders, home.vendor) : vendorOrders;
    return { key: home?.key ?? null, alternatives: rankOrders(sameVendor.filter((o) => o !== home), pkg, asOf) };
  };

  let weak: SlipMatch | null = null;
  if (pkg.lines.length || pkg.orderNumbers.length) {
    const match = matchSlip(pkg, rows);
    if (match.confidence === 'exact' || match.confidence === 'strong') return [{ kind: 'match', match, evidence: null, ...around(match) }];
    if (match.confidence === 'weak') weak = match;
  }

  const hasEvidence = pkg.itemHints.length > 0 || pkg.lines.some((l) => l.description);
  // A vendor with no open orders is often a misread (the carrier, a fulfiller): let the evidence decide.
  const pool = vendorOrders.length ? vendorOrders : orders;
  if (hasEvidence && pool.length) {
    const picks = await picker(pkg, rankOrders(pool, pkg, asOf), messageText);
    if (picks.length) return picks.map((p) => ({ kind: 'match', match: pickToMatch(p), evidence: p.evidence, ...around(pickToMatch(p)) }));
  }

  if (weak) return [{ kind: 'match', match: weak, evidence: null, ...around(weak) }];
  const fresh = vendorOrders.filter((o) => !isStale(o, asOf));
  if (fresh.length) return [{ kind: 'choose', orders: rankOrders(fresh, pkg, asOf), vendor: pkg.vendor! }];
  return [{ kind: 'none' }];
}

export async function resolveScan(
  scan: Scan,
  openRows: ArrivalRow[],
  asOf: Date,
  messageText: string,
  picker?: Picker,
  exclude: ReadonlySet<string> = new Set()
): Promise<Resolution[]> {
  if (scan.scene === 'not_a_delivery') return [];
  // A pile photo with nothing said: any "hints" are the model describing boxes. Part numbers still count.
  // With a message, its items belong to the pile, not to whichever box the model filed them under
  // ("mouser parts and cooling fittings" → the fittings are likely the Amazon box): every package
  // sees them all. groundPicks still requires an item of the picked order to share a word, and rows
  // one package claims aren't offered to the next.
  const pile = scan.scene === 'several_packages';
  const pileHints = [...new Set(scan.packages.flatMap((p) => p.itemHints))];
  const packagesIn = !pile ? scan.packages : scan.packages.map((p) => ({ ...p, itemHints: messageText.trim() ? pileHints : [] }));
  let rows = eligibleRows(openRows, asOf).filter((r) => !exclude.has(orderKey(r)));
  const out: Resolution[] = [];
  for (const [i, pkg] of packagesIn.entries()) {
    for (const res of await resolvePackage(pkg, rows, asOf, messageText, picker)) {
      out.push({ ...res, pkg: i } as Resolution);
      if (res.kind === 'match') {
        const claimed = new Set(res.match.orderRows.concat(res.match.matchedRows).map((r) => r.id));
        rows = rows.filter((r) => !claimed.has(r.id));
      }
    }
  }
  return out;
}

import { Client } from '@notionhq/client';
import { linkVendorKey, vendorDisplay } from '../arrivals/match.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { VendorNames, vendorName } from './vendors.js';

/**
 * Read-only view of the Purchasing (PEFS) database for answering questions like "did we order
 * the AIRs?", "has the DigiKey order arrived?" or "how much has Accumulator spent this season?".
 *
 * Where an order is is spread over several columns; `stageOf` folds them into one stage:
 *   Arrived? = Yes                                     → arrived
 *   Arrived? = Ready for Pickup                        → ready for pickup
 *   Procurement Status = Submitted / Last Email Update → ordered (purchasing confirmed by email)
 *   Exported?                                          → sent to purchasing (not confirmed yet)
 *   otherwise                                          → not submitted
 * (The `Status` select is unused: every row is empty as of 2026-11-17.)
 */

export type OrderStage = 'not submitted' | 'sent to purchasing' | 'ordered' | 'ready for pickup' | 'arrived';
export const ORDER_STAGES: OrderStage[] = ['not submitted', 'sent to purchasing', 'ordered', 'ready for pickup', 'arrived'];

export interface PurchaseRecord {
  id: string;
  url: string;
  name: string;
  partNumber: string;
  /** `Vendor Relation`'s name, else the product link's domain ("oshcut"). */
  vendor: string;
  link: string;
  season: string;
  subsystems: string[];
  quantity: number | null;
  unitCost: number | null;
  totalCost: number | null;
  paymentMethod: string;
  orderBatch: string;
  pointOfContact: string[];
  urgency: string[];
  stage: OrderStage;
  /** Dates are ISO strings (date or datetime) or null. */
  createdAt: string | null;
  submittedAt: string | null;
  orderedAt: string | null;
  arrivedAt: string | null;
  receivedBy: string;
  notes: string;
  description: string;
}

const plain = (prop: any): string =>
  (prop?.title ?? prop?.rich_text ?? []).map((t: any) => t?.plain_text ?? '').join('').trim();
const num = (prop: any): number | null => (typeof prop?.number === 'number' ? prop.number : null);
const date = (prop: any): string | null => prop?.date?.start ?? null;
const names = (list: any[] | undefined): string[] => (list ?? []).map((o: any) => o?.name ?? '').filter(Boolean);
function formulaNumber(prop: any): number | null {
  const f = prop?.formula;
  return f?.type === 'number' && typeof f.number === 'number' ? f.number : null;
}

export function stageOf(row: { arrived: string; procurementSubmitted: boolean; emailUpdate: boolean; exported: boolean }): OrderStage {
  if (row.arrived === 'Yes') return 'arrived';
  if (row.arrived === 'Ready for Pickup') return 'ready for pickup';
  if (row.procurementSubmitted || row.emailUpdate) return 'ordered';
  if (row.exported) return 'sent to purchasing';
  return 'not submitted';
}

export function parsePurchaseRecord(page: any, vendors?: ReadonlyMap<string, string>): PurchaseRecord {
  const p = page?.properties ?? {};
  const link: string = p['Link to product webpage']?.url ?? '';
  const quantity = num(p['Quant.']);
  const unitCost = num(p['Unit cost']);
  const computed = quantity !== null && unitCost !== null ? quantity * unitCost : null;
  const orderedAt = date(p['Last Email Update']);
  return {
    id: page.id,
    url: page.url ?? '',
    name: plain(p['Name']),
    partNumber: plain(p['Cat. or model no.']),
    vendor: vendorName(page, vendors) || vendorDisplay(linkVendorKey(link)),
    link,
    season: p['Season']?.select?.name ?? '',
    subsystems: names(p['Subsystem']?.multi_select),
    quantity,
    unitCost,
    totalCost: formulaNumber(p['Total cost']) ?? computed,
    paymentMethod: p['Payment Method']?.select?.name ?? '',
    orderBatch: plain(p['Order Batch']),
    pointOfContact: names(p['Point of contact']?.people),
    urgency: names(p['Urgency']?.multi_select),
    stage: stageOf({
      arrived: p['Arrived?']?.status?.name ?? '',
      procurementSubmitted: p['Procurement Status']?.select?.name === 'Submitted',
      emailUpdate: Boolean(orderedAt),
      exported: Boolean(p['Exported?']?.checkbox),
    }),
    createdAt: page.created_time ?? null,
    submittedAt: date(p['Submitted at']),
    orderedAt,
    arrivedAt: date(p['Arrived at']),
    receivedBy: plain(p['Received by']),
    notes: plain(p['Notes (internal)']),
    description: plain(p['Vendor description and product selection notes']),
  };
}

/**
 * Reading the whole table takes about 20 seconds, so it happens at startup and every few hours in the
 * background (which also drops deleted rows). In between, a question fetches only rows edited since.
 */
const FRESH_MS = 30_000;
const FULL_MS = 6 * 3_600_000;
/** Notion rounds edit times down to the minute, and its index lags a little. */
const OVERLAP_MS = 3 * 60_000;
const vendorNames = new VendorNames();
let rows: { byId: Map<string, PurchaseRecord>; fullAt: number; at: number } | null = null;
let loadingAll: Promise<void> | null = null;
let updating: Promise<void> | null = null;

async function fetchRows(editedSince?: number): Promise<PurchaseRecord[]> {
  const client = new Client({ auth: config.notion.token, notionVersion: config.notion.apiVersion });
  const pages: any[] = [];
  let cursor: string | undefined;
  do {
    const response: any = await client.dataSources.query({
      data_source_id: config.benbuys.purchasingDataSourceId,
      page_size: 100,
      ...(editedSince ? { filter: { timestamp: 'last_edited_time', last_edited_time: { on_or_after: new Date(editedSince).toISOString() } } as any } : {}),
      start_cursor: cursor,
    });
    for (const page of response.results ?? []) {
      if (page?.object === 'page' && !page.in_trash && !page.archived) pages.push(page);
    }
    cursor = response.has_more ? response.next_cursor ?? undefined : undefined;
  } while (cursor);
  const vendors = await vendorNames.forPages(client, config.benbuys.purchasingDataSourceId, pages);
  return pages.map((p) => parsePurchaseRecord(p, vendors));
}

function loadAll(): Promise<void> {
  loadingAll ??= (async () => {
    const at = Date.now();
    const records = await fetchRows();
    rows = { byId: new Map(records.map((r) => [r.id, r])), fullAt: at, at };
    logger.info(`Purchasing: loaded ${records.length} rows from Notion.`);
  })().finally(() => (loadingAll = null));
  return loadingAll;
}

/** Changed rows laid over the ones already loaded. */
export function mergeRows(byId: Map<string, PurchaseRecord>, changed: PurchaseRecord[]): Map<string, PurchaseRecord> {
  const next = new Map(byId);
  for (const r of changed) next.set(r.id, r);
  return next;
}

function loadChanges(): Promise<void> {
  updating ??= (async () => {
    const at = Date.now();
    const changed = await fetchRows(rows!.at - OVERLAP_MS);
    rows = { byId: mergeRows(rows!.byId, changed), fullAt: rows!.fullAt, at };
  })().finally(() => (updating = null));
  return updating;
}

export async function loadPurchaseRecords(): Promise<PurchaseRecord[]> {
  if (!rows) await loadAll();
  else {
    if (Date.now() - rows.fullAt > FULL_MS) loadAll().catch((err) => logger.warn('Purchasing: full reload failed; keeping the rows already loaded.', err));
    if (Date.now() - rows.at > FRESH_MS) {
      const from = new Date(rows.at).toISOString();
      await loadChanges().catch((err) => logger.warn(`Purchasing: could not fetch changes; using rows as of ${from}.`, err));
    }
  }
  return [...rows!.byId.values()];
}

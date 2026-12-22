import type { Client } from '@notionhq/client';
import { logger } from '../utils/logger.js';

/**
 * Purchasing's vendor is a relation to the Vendor Database (`Vendor Relation`); the old `Vendor` text
 * column is blank on every current row. Notion returns only page ids for a relation, so names are
 * looked up here.
 */

const VENDOR_RELATION = 'Vendor Relation';

const text = (prop: any): string => (prop?.title ?? prop?.rich_text ?? []).map((t: any) => t?.plain_text ?? '').join('').trim();

function vendorIds(page: any): string[] {
  return (page?.properties?.[VENDOR_RELATION]?.relation ?? []).map((r: any) => r?.id).filter(Boolean);
}

/** A Purchasing page's vendor name; "" when unset. `vendors`: Vendor Database page id → name. */
export function vendorName(page: any, vendors: ReadonlyMap<string, string> = new Map()): string {
  return vendorIds(page).map((id) => vendors.get(id)).find(Boolean) ?? text(page?.properties?.['Vendor']);
}

export class VendorNames {
  private names: ReadonlyMap<string, string> = new Map();

  /** Names covering `pages`; the Vendor Database is re-read only when a row points at a vendor we haven't seen. */
  async forPages(client: Client, purchasingDataSourceId: string, pages: any[]): Promise<ReadonlyMap<string, string>> {
    if (pages.some((p) => vendorIds(p).some((id) => !this.names.has(id)))) {
      // Without names, the product link's domain still says who most vendors are.
      await this.load(client, purchasingDataSourceId).catch((err) => logger.warn('Purchasing: could not read the Vendor Database; using product links.', err));
    }
    return this.names;
  }

  private async load(client: Client, purchasingDataSourceId: string): Promise<void> {
    const ds: any = await client.dataSources.retrieve({ data_source_id: purchasingDataSourceId });
    const id = ds?.properties?.[VENDOR_RELATION]?.relation?.data_source_id;
    if (!id) return;
    const found = new Map<string, string>();
    let cursor: string | undefined;
    do {
      const response: any = await client.dataSources.query({ data_source_id: id, page_size: 100, start_cursor: cursor });
      for (const page of response.results ?? []) {
        const name = text(Object.values<any>(page?.properties ?? {}).find((p) => p?.type === 'title'));
        if (name) found.set(page.id, name);
      }
      cursor = response.has_more ? response.next_cursor ?? undefined : undefined;
    } while (cursor);
    this.names = found;
  }
}

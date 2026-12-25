import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../utils/logger.js';

/** A small JSON map on the bot's disk: drafts waiting for a click, and saved corrections. */
export class JsonStore<T extends { at: string }> {
  private items: Map<string, T> | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: string, private readonly keepDays?: number) {}

  static id(): string {
    return randomBytes(6).toString('hex');
  }

  private async load(): Promise<Map<string, T>> {
    if (!this.items) {
      const raw = await fs.readFile(this.file, 'utf8').catch(() => '{}');
      let parsed: Record<string, T> = {};
      try {
        parsed = JSON.parse(raw) as Record<string, T>;
      } catch (err) {
        logger.error(`${this.file} is unreadable; starting empty and keeping a copy.`, err);
        await fs.copyFile(this.file, `${this.file}.bad`).catch(() => undefined);
      }
      this.items ??= new Map(Object.entries(parsed));
    }
    return this.items;
  }

  async get(id: string): Promise<T | undefined> {
    return (await this.load()).get(id);
  }

  async all(): Promise<Array<[string, T]>> {
    return [...(await this.load())];
  }

  async set(id: string, value: T | null): Promise<void> {
    const items = await this.load();
    if (value) items.set(id, value);
    else items.delete(id);
    if (this.keepDays) for (const [k, v] of items) if (Date.now() - Date.parse(v.at) > this.keepDays * 86_400_000) items.delete(k);
    const snapshot = JSON.stringify(Object.fromEntries(items));
    this.writing = this.writing.catch(() => undefined).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      await fs.writeFile(`${this.file}.tmp`, snapshot, { mode: 0o600 });
      await fs.rename(`${this.file}.tmp`, this.file);
    });
    await this.writing;
  }
}

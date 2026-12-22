import type { LogRow, MessageLog } from '../log.js';
import { type MessageType, type Registry, SEED_TYPES } from '../registry.js';

export function logRow(o: Partial<LogRow> = {}): LogRow {
  return {
    id: 'r', key: '', type: 'sponsor.stale', recipient: 'U1', intendedRecipient: '', channel: '', ts: '', sentAt: null, outcome: 'Sent',
    holdReason: null, summary: '', actedAt: null, action: '', feedback: null, bundledAt: null, ...o,
  };
}

/** The Notion log's queries over an array. */
export class MemoryLog implements MessageLog {
  readonly enabled = true;
  constructor(public rows: LogRow[] = []) {}
  async create(row: Omit<LogRow, 'id'>) {
    const id = `row${this.rows.length + 1}`;
    this.rows.push({ ...row, id });
    return id;
  }
  async update(id: string, patch: Partial<LogRow>) {
    Object.assign(this.rows.find((r) => r.id === id)!, patch);
  }
  async get(id: string) {
    return this.rows.find((r) => r.id === id) ?? null;
  }
  private sent(since: Date) {
    return this.rows.filter((r) => r.outcome === 'Sent' && r.sentAt !== null && Date.parse(r.sentAt) >= since.getTime());
  }
  async sentByKey(prefix: string, since: Date) {
    return this.sent(since).filter((r) => r.key.startsWith(prefix));
  }
  async sentTo(recipient: string, since: Date) {
    return this.sent(since).filter((r) => r.recipient === recipient);
  }
  async heldUnbundled() {
    return this.rows.filter((r) => r.outcome === 'Held' && !r.bundledAt);
  }
  async createdBetween() {
    return this.rows;
  }
  async byMessage(channel: string, ts: string) {
    return this.rows.find((r) => r.channel === channel && r.ts === ts) ?? null;
  }
}

/** The seeded types, with overrides by key. */
export function fakeRegistry(over: Record<string, Partial<MessageType>> = {}): Registry {
  const types = SEED_TYPES.map((t) => ({ ...t, ...over[t.key] }));
  return { get: async (key) => types.find((t) => t.key === key)!, all: async () => types, mute: async () => undefined };
}

export function fakeSlack(opts: { fail?: boolean } = {}) {
  const posts: any[] = [];
  const client: any = {
    chat: {
      postMessage: async (m: any) => {
        if (opts.fail) throw new Error('slack down');
        posts.push(m);
        return { ts: `${posts.length}.0`, channel: `D_${m.channel}` };
      },
    },
    conversations: { info: async () => ({ channel: { name: 'operations' } }) },
    users: { info: async () => ({ user: { profile: { display_name: 'Priya' } } }) },
  };
  return { client, posts };
}

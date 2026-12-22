import { Client } from '@notionhq/client';
import { config } from '../config.js';
import { SEED_TYPES } from './registry.js';

/**
 * One-time: `npm run notify:setup -- <parent page id>` creates PERBot Message Types (seeded) and
 * PERBot Message Log under that page and prints the two IDs to set. The PERBot integration needs
 * access to the parent page; databases created under it inherit that access.
 */

const select = (...names: string[]) => ({ select: { options: names.map((name) => ({ name })) } });
const text = { rich_text: {} };
const date = { date: {} };

const TYPE_PROPS = {
  Type: { title: {} },
  Class: select('Event', 'Reminder'),
  Status: select('Live', 'Shadow', 'Muted'),
  'Cooldown hours': { number: {} },
  'Acted signal': select('Button', 'None'),
};

const LOG_PROPS = {
  Key: { title: {} },
  Type: text,
  Recipient: text,
  'Intended recipient': text,
  Channel: text,
  'Slack timestamp': text,
  'Sent at': date,
  Outcome: select('Sent', 'Held', 'Dropped', 'Failed'),
  'Hold reason': select('Quiet hours', 'Budget', 'Paused', 'Muted', 'Duplicate'),
  Summary: text,
  'Acted at': date,
  Action: text,
  Feedback: select('Useful', 'Not useful'),
  'Bundled at': date,
};

async function main(): Promise<void> {
  const parent = process.argv[2]?.trim();
  if (!parent) throw new Error('Usage: npm run notify:setup -- <parent page id>');
  if (config.notify.messageTypesDataSourceId || config.notify.messageLogDataSourceId) {
    throw new Error('NOTION_MESSAGE_TYPES_DS_ID or NOTION_MESSAGE_LOG_DS_ID is already set. Unset both to create a new pair.');
  }
  const client = new Client({ auth: config.notion.token, notionVersion: config.notion.apiVersion });
  const create = async (title: string, description: string, properties: any): Promise<string> => {
    const db: any = await client.databases.create({
      parent: { type: 'page_id', page_id: parent },
      title: [{ text: { content: title } }],
      description: [{ text: { content: description } }],
      initial_data_source: { properties },
    });
    const id = db.data_sources?.[0]?.id;
    if (!id) throw new Error(`Created "${title}" (${db.url}) but Notion returned no data source id.`);
    console.log(`Created ${title}: ${db.url}`);
    return id;
  };

  const typesId = await create(
    'PERBot Message Types',
    'What PERBot may send. Set Status to Muted to stop a type, or Shadow to send it to the maintainer instead. PERBot picks up changes within five minutes.',
    TYPE_PROPS
  );
  for (const t of SEED_TYPES) {
    await client.pages.create({
      parent: { type: 'data_source_id', data_source_id: typesId },
      properties: {
        Type: { title: [{ text: { content: t.key } }] },
        Class: { select: { name: t.class } },
        Status: { select: { name: t.status } },
        'Cooldown hours': { number: t.cooldownHours },
        'Acted signal': { select: { name: t.actedSignal } },
      } as any,
    });
  }
  console.log(`Seeded ${SEED_TYPES.length} types.`);
  const logId = await create('PERBot Message Log', 'Written by PERBot: one row per message it sent, held or dropped. The weekly scorecard reads it.', LOG_PROPS);
  console.log(`\nNOTION_MESSAGE_TYPES_DS_ID=${typesId}\nNOTION_MESSAGE_LOG_DS_ID=${logId}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});

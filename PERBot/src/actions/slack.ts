import type { App } from '@slack/bolt';
import { config } from '../config.js';

import type { DownVote } from '../feedback/slack.js';
import { readLog } from '../feedback/log.js';
import { openAssignForm, parseAssign } from '../opsTasks/assign.js';
import { resolveAssignees } from '../sponsorship/slack.js';
import { teamToday } from '../utils/dates.js';
import { logger } from '../utils/logger.js';
import { escapeSlack } from '../utils/text.js';
import { approve, approvers, corrections, extractCorrection, type Correction } from './corrections.js';
import { fileOrder, formOptions, missingFields, orderProperties, type FormOptions, type OrderItem } from './order.js';
import { createPage, notionPageId, type PageDraft } from './page.js';
import { JsonStore } from './store.js';

/** Cards, forms and buttons for things PERBot drafts. Every write happens in a handler a person triggered. */
type FiledItem = OrderItem & { state: 'draft' | 'filing' | 'filed' | 'dropped'; url?: string; by?: string };
interface Draft {
  at: string;
  channel: string;
  threadTs: string;
  cardTs?: string;
  link?: string;
  order?: FiledItem[];
  page?: PageDraft & { state: 'draft' | 'filing' | 'filed'; url?: string };
  task?: { text: string; users: string[] };
}
const drafts = new JsonStore<Draft>(config.actions.draftsPath, 14);

const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text: text.slice(0, 2900) } });
const context = (text: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text: text.slice(0, 2900) }] });
const button = (action_id: string, text: string, value: string, style?: 'primary' | 'danger') => ({ type: 'button', action_id, value, text: { type: 'plain_text', text: text.slice(0, 74) }, ...(style ? { style } : {}) });
const plain = (text: string) => ({ type: 'plain_text' as const, text });
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// --- Purchase requests --------------------------------------------------------------------------

const ELECTRICAL = new Set(['Accumulator', 'PCM', 'PDU', 'HV/Secondary', 'DAQDASH', 'Misc (elec)']);

export function orderCard(id: string, items: FiledItem[]): any[] {
  const many = items.length > 1;
  const blocks: any[] = [section(`:clipboard: *Purchase request draft${many ? `s (${items.length})` : ''}.* Nothing is filed until you check it and submit.`)];
  items.forEach((i, n) => {
    const title = `*${escapeSlack(i.name || i.partNumber || 'Item')}*`;
    if (i.state === 'filed') return void blocks.push(section(`:white_check_mark: ${title}: ${i.quantity} × ${usd(i.unitCost!)} = *${usd(i.quantity! * i.unitCost!)}*. <${i.url}|Filed in PEFS> by <@${i.by}>.`));
    if (i.state === 'dropped') return void blocks.push(context(`~${escapeSlack(i.name)}~ discarded`));
    const cost = i.quantity && i.unitCost ? `${i.quantity} × ${usd(i.unitCost)} = *${usd(i.quantity * i.unitCost)}*` : i.unitCost ? `${usd(i.unitCost)} each` : i.quantity ? `${i.quantity}×` : '';
    const missing = missingFields(i);
    const facts = [cost, i.vendor && escapeSlack(i.vendor), i.partNumber && `\`${escapeSlack(i.partNumber.replace(/`/g, ''))}\``, i.subsystems.join(', '), i.paymentMethod].filter(Boolean).join(', ');
    blocks.push(section([`${title}${i.link ? ` (<${i.link.replace(/[<>|]/g, encodeURIComponent)}|product page>)` : ''}`, facts, missing.length ? `:pencil2: Still needed: ${missing.join(', ')}` : '', i.checks.length ? `:eyes: Check: ${escapeSlack(i.checks.join('; '))}` : ''].filter(Boolean).join('\n')));
    blocks.push({ type: 'actions', elements: [button('order_review', i.state === 'filing' ? 'Filing…' : 'Review and submit', `${id}:${n}`, 'primary'), button('order_drop', 'Discard', `${id}:${n}`)] });
  });
  if (items.some((i) => i.state === 'draft' && i.subsystems.some((s) => ELECTRICAL.has(s)))) blocks.push(context('Electrical parts usually go in the ordering sheet so they ship as one batch. Use this for one-offs.'));
  return blocks;
}

export function orderForm(id: string, n: number, i: OrderItem, opts: FormOptions): any {
  const option = (name: string, value = name) => ({ text: plain(name.slice(0, 74)), value });
  const input = (block_id: string, label: string, element: any, extra: object = {}) => ({ type: 'input', block_id, label: plain(label), element: { action_id: 'v', ...element }, ...extra });
  const typed = (value: string, extra: object = {}) => ({ type: 'plain_text_input', ...(value ? { initial_value: value } : {}), ...extra });
  const vendor = opts.vendors.find((v) => v.name === i.vendor);
  const subs = i.subsystems.filter((s) => opts.subsystems.includes(s));
  return {
    type: 'modal', callback_id: 'order_form', private_metadata: JSON.stringify({ id, n }),
    title: plain('Purchase request'), submit: plain('File in PEFS'), close: plain('Cancel'),
    blocks: [
      ...(i.checks.length ? [context(`:eyes: Check: ${escapeSlack(i.checks.join('; '))}`)] : []),
      input('name', 'Item', typed(i.name, { max_length: 150 })),
      input('partNumber', 'Catalog or model number', typed(i.partNumber, { max_length: 100 })),
      input('link', 'Product link', { type: 'url_text_input', ...(i.link ? { initial_value: i.link } : {}) }),
      input('quantity', 'Quantity', { type: 'number_input', is_decimal_allowed: false, min_value: '1', ...(i.quantity ? { initial_value: String(i.quantity) } : {}) }),
      input('unitCost', 'Unit price (USD)', { type: 'number_input', is_decimal_allowed: true, min_value: '0.0001', ...(i.unitCost ? { initial_value: String(i.unitCost) } : {}) }),
      input('description', 'What it is and why this one', typed(i.description, { multiline: true, max_length: 500 })),
      input('subsystems', 'Subsystem', { type: 'multi_static_select', options: opts.subsystems.map((s) => option(s)), ...(subs.length ? { initial_options: subs.map((s) => option(s)) } : {}) }),
      input('vendor', 'Vendor', { type: 'static_select', options: opts.vendors.slice(0, 100).map((v) => option(v.name, v.id)), ...(vendor ? { initial_option: option(vendor.name, vendor.id) } : {}) }, { optional: true, hint: plain('Leave blank if the vendor is new; Ops can add it in Notion.') }),
      input('urgency', 'Urgency', { type: 'static_select', options: opts.urgencies.map((u) => option(u)), ...(opts.urgencies.includes(i.urgency) ? { initial_option: option(i.urgency) } : {}) }),
      input('payment', 'Payment method', { type: 'static_select', options: opts.payments.map((p) => option(p)), ...(opts.payments.includes(i.paymentMethod) ? { initial_option: option(i.paymentMethod) } : {}) }, { hint: plain('PCard is the club card: only if a lead told you to.') }),
      input('country', 'Where is it shipping from?', typed(i.country, { max_length: 60 }), { optional: true }),
      input('notes', 'Notes for purchasing', typed(i.notes, { max_length: 300 }), { optional: true }),
    ],
  };
}

export function readOrderForm(values: any, before: OrderItem, opts: FormOptions): { item: OrderItem; errors: Record<string, string> } {
  const v = (block: string) => values?.[block]?.v;
  const str = (block: string): string => String(v(block)?.value ?? '').trim();
  const item: OrderItem = {
    name: str('name'), partNumber: str('partNumber'), link: str('link'), quantity: Number(str('quantity')) || null, unitCost: Number(str('unitCost')) || null,
    description: str('description'), subsystems: (v('subsystems')?.selected_options ?? []).map((o: any) => o.value),
    vendor: opts.vendors.find((x) => x.id === v('vendor')?.selected_option?.value)?.name ?? '', urgency: v('urgency')?.selected_option?.value ?? '',
    paymentMethod: v('payment')?.selected_option?.value ?? '', country: str('country'), notes: str('notes'), checks: before.checks,
  };
  const errors: Record<string, string> = {};
  if (!/^https?:\/\/\S+\.\S+/i.test(item.link)) errors.link = 'Paste the full link, starting with https://';
  if (!item.quantity || !Number.isInteger(item.quantity) || item.quantity < 1) errors.quantity = 'Enter a whole number.';
  if (!item.unitCost || item.unitCost <= 0) errors.unitCost = 'Enter the price of one, like 13.84.';
  return { item, errors };
}

async function refreshCard(client: any, id: string): Promise<void> {
  const d = await drafts.get(id);
  if (!d?.cardTs || !d.order) return;
  await client.chat.update({ channel: d.channel, ts: d.cardTs, text: 'Purchase request draft', blocks: orderCard(id, d.order) }).catch((err: unknown) => logger.warn('Could not update the purchase card.', err));
}

export interface CardPoster {
  finish(text: string, blocks?: any[]): Promise<string | undefined>;
}
interface Where {
  channel: string;
  threadTs: string;
}

export async function postOrderDraft(live: CardPoster, where: Where, items: OrderItem[]): Promise<void> {
  const id = JsonStore.id();
  const order = items.map((i): FiledItem => ({ ...i, state: 'draft' }));
  const draft: Draft = { at: new Date().toISOString(), ...where, order };
  await drafts.set(id, draft);
  const cardTs = await live.finish(`Purchase request draft: ${items.map((i) => i.name).join(', ')}`.slice(0, 500), orderCard(id, order));
  await drafts.set(id, { ...draft, cardTs });
}

// --- Notion pages and tasks -----------------------------------------------------------------------

export async function postPageDraft(live: CardPoster, where: Where & { link?: string }, page: PageDraft): Promise<void> {
  const id = JsonStore.id();
  await drafts.set(id, { at: new Date().toISOString(), ...where, page: { ...page, state: 'draft' } });
  const preview = escapeSlack(page.body.replace(/^#+\s*(.*)$/gm, '*$1*').replace(/\*\*/g, '*')).slice(0, 2300);
  const cardTs = await live.finish(`Draft page: ${page.title}`, [
    section(`:page_facing_up: *Draft Notion page: ${escapeSlack(page.title)}*\nNothing is created until you check it.`),
    section(preview),
    { type: 'actions', elements: [button('page_review', 'Edit and create', id, 'primary')] },
  ]);
  await drafts.set(id, { ...(await drafts.get(id))!, cardTs });
}

/** "make a task for me to email the supplier by friday" → "email the supplier by friday", for whoever asked. */
export function taskWording(request: string): { text: string; self: boolean } {
  const rest = request.replace(/^(?:please\s+|(?:can|could|would) you\s+(?:please\s+)?)?(?:make|create|add|set up|open)\s+(?:me\s+)?(?:an?\s+)?(?:new\s+)?(?:ops\s+)?(?:task|to-?do)\b[\s:,-]*/i, '');
  const self = /^for me\b/i.test(rest);
  return { text: rest.replace(/^for me\b[\s:,]*/i, '').replace(/^(?:for\s+)?to\s+/i, '').trim() || request, self };
}

export async function postTaskDraft(live: CardPoster, where: Where, text: string, users: string[]): Promise<void> {
  const id = JsonStore.id();
  await drafts.set(id, { at: new Date().toISOString(), ...where, task: { text, users } });
  await live.finish('Task draft', [
    section(`:pushpin: *Task draft:* ${escapeSlack(parseAssign(text).task || text)}${users.length ? `\nFor ${users.map((u) => `<@${u}>`).join(', ')}` : ''}`),
    { type: 'actions', elements: [button('task_review', 'Check and assign', id, 'primary')] },
  ]);
}

// --- Corrections ------------------------------------------------------------------------------------

const mayApprove = (user: string): boolean => approvers().includes(user);

/** Saves it if the person can approve corrections; otherwise asks someone who can. */
export async function proposeCorrection(client: any, c: Omit<Correction, 'at' | 'status'>): Promise<string> {
  const id = JsonStore.id();
  await corrections.set(id, { ...c, at: new Date().toISOString(), status: 'waiting' });
  if (mayApprove(c.byId)) {
    await approve(id, c.byId);
    return `:brain: Saved. From now on I'll use this: _${escapeSlack(c.fact)}_`;
  }
  const to = approvers();
  if (!to.length) return "Thanks. Nobody is set up to approve corrections yet, so I can't save it.";
  for (const user of to) {
    await client.chat.postMessage({
      channel: user, text: 'A correction to approve', unfurl_links: false,
      blocks: [
        section(`:brain: <@${c.byId}> says PERBot had something wrong${c.link ? ` (<${c.link}|thread>)` : ''}:\n>${escapeSlack(c.fact)}\n_About: ${escapeSlack(c.about)}_\nIf you approve, PERBot uses this in future answers.`),
        { type: 'actions', elements: [button('correction_ok', 'Approve', id, 'primary'), button('correction_no', 'Reject', id)] },
      ],
    });
  }
  return `Thanks. I sent this to ${to.map((u) => `<@${u}>`).join(', ')} to approve before I start using it: _${escapeSlack(c.fact)}_`;
}

export async function correctionFromThread(client: any, ctx: Where & { message: string; thread: string; user: string; name: string; ts: string }): Promise<string> {
  const found = await extractCorrection(ctx.message, ctx.thread);
  if (!found) return "Sorry about that. What's the right answer? Tag me with it and I'll remember it.";
  const link = await client.chat.getPermalink({ channel: ctx.channel, message_ts: ctx.ts }).then((r: any) => r.permalink as string, () => '');
  return proposeCorrection(client, { ...found, by: ctx.name, byId: ctx.user, link, channel: ctx.channel, threadTs: ctx.threadTs });
}

/** From the 👎 form: the logged question gives the context. */
export async function correctionFromVote(client: any, vote: DownVote): Promise<void> {
  if (!vote.channel || !vote.correct) return;
  const entry = (await readLog()).find((e) => e.id === vote.answerId);
  const found = await extractCorrection(vote.correct, entry ? `Question: ${entry.question}\nPERBot: ${entry.answer.slice(0, 1500)}` : '');
  if (!found) return;
  const info = await client.users.info({ user: vote.user }).catch(() => null);
  const link = await client.chat.getPermalink({ channel: vote.channel, message_ts: vote.ts }).then((r: any) => r.permalink as string, () => '');
  await proposeCorrection(client, { ...found, by: info?.user?.real_name ?? 'a teammate', byId: vote.user, link, channel: vote.channel, threadTs: vote.ts });
}

export const CORRECTIONS_REQUEST = /^(?:list |show )?corrections[.?!]?$/i;

export async function listCorrections(user: string): Promise<{ text: string; blocks?: any[] }> {
  if (!mayApprove(user)) return { text: 'Only people who approve corrections can see that list.' };
  const saved = (await corrections.all()).filter(([, c]) => c.status === 'approved').slice(-20);
  if (!saved.length) return { text: 'No corrections saved yet.' };
  return {
    text: 'Saved corrections',
    blocks: saved.map(([id, c]) => ({ ...section(`${escapeSlack(c.fact)}\n_${escapeSlack(c.by)}, ${c.at.slice(0, 10)}_`), accessory: button('correction_forget', 'Forget', id, 'danger') })),
  };
}

// --- Handlers ----------------------------------------------------------------------------------------

export function registerActions(app: App): void {
  const tell = (client: any, channel: string, user: string, text: string, thread_ts?: string) => client.chat.postEphemeral({ channel, user, text, ...(thread_ts ? { thread_ts } : {}) }).catch(() => client.chat.postMessage({ channel: user, text })).catch((err: unknown) => logger.warn('Could not reach the person who clicked.', err));
  const pick = async (action: any) => {
    const [id = '', n = '0'] = String(action.value).split(':');
    const draft = await drafts.get(id);
    return { id, n: Number(n), draft, item: draft?.order?.[Number(n)] };
  };

  app.action('order_review', async ({ ack, body, action, client }) => {
    await ack();
    const b = body as any;
    const { id, n, item } = await pick(action);
    if (!item) return void (await tell(client, b.channel.id, b.user.id, 'That draft has expired. Ask me again and I\'ll make a new one.', b.message?.thread_ts));
    if (item.state !== 'draft') return void (await tell(client, b.channel.id, b.user.id, 'That one has already been filed or discarded.', b.message?.thread_ts));
    try {
      await client.views.open({ trigger_id: b.trigger_id, view: orderForm(id, n, item, await formOptions()) });
    } catch (err) {
      logger.error('Could not open the purchase form.', err);
      await tell(client, b.channel.id, b.user.id, "I couldn't open the form. Click again; if it keeps failing, use the PEFS form in Notion.", b.message?.thread_ts);
    }
  });

  app.action('order_drop', async ({ ack, action, client }) => {
    await ack();
    const { id, draft, item } = await pick(action);
    if (!draft || !item || item.state !== 'draft') return;
    item.state = 'dropped';
    await drafts.set(id, draft);
    await refreshCard(client, id);
  });

  app.view('order_form', async ({ ack, body, view, client }) => {
    const { id, n } = JSON.parse(view.private_metadata) as { id: string; n: number };
    const opts = await formOptions();
    const draft = await drafts.get(id);
    // Nothing is awaited between this read and the claim below, so two people submitting at once can't file it twice.
    const before = draft?.order?.[n];
    if (!draft || !before || before.state !== 'draft') return void (await ack({ response_action: 'errors', errors: { name: 'This request was already filed, discarded or has expired.' } }));
    const { item, errors } = readOrderForm(view.state.values, before, opts);
    if (Object.keys(errors).length) return void (await ack({ response_action: 'errors', errors }));
    draft.order![n] = { ...item, state: 'filing' };
    await ack();
    const user = body.user.id;
    let url: string;
    try {
      const { notionIds } = await resolveAssignees(client as any, [user], []).catch((err) => {
        logger.warn('Could not match the submitter to Notion.', err);
        return { notionIds: [] as string[] };
      });
      const name = await client.users.info({ user }).then((r: any) => r.user?.real_name as string, () => body.user.name);
      url = await fileOrder(orderProperties(item, { opts, contactIds: notionIds, submitter: name, today: teamToday() }));
      logger.info(`Purchase request filed from Slack: ${item.quantity} × ${item.partNumber}.`);
    } catch (err) {
      logger.error('Could not file the purchase request.', err);
      draft.order![n] = { ...item, state: 'draft' };
      await drafts.set(id, draft);
      await refreshCard(client, id);
      await tell(client, draft.channel, user, `I couldn't file *${escapeSlack(item.name)}* in Notion, so nothing was submitted. Your edits are saved; try again, or use the PEFS form.`, draft.threadTs);
      return;
    }
    draft.order![n] = { ...item, state: 'filed', url, by: user };
    await drafts.set(id, draft);
    await refreshCard(client, id);
  });

  app.action('page_review', async ({ ack, body, action, client }) => {
    await ack();
    const b = body as any;
    const { id, draft } = await pick(action);
    if (!draft?.page || draft.page.state !== 'draft') return void (await tell(client, b.channel.id, b.user.id, 'That draft was already created or has expired.', b.message?.thread_ts));
    const { title, body: text, parentUrl, parentTitle } = draft.page;
    await client.views.open({
      trigger_id: b.trigger_id,
      view: {
        type: 'modal', callback_id: 'page_form', private_metadata: id, title: plain('New Notion page'), submit: plain('Create page'), close: plain('Cancel'),
        blocks: [
          { type: 'input', block_id: 'title', label: plain('Title'), element: { type: 'plain_text_input', action_id: 'v', initial_value: title, max_length: 150 } },
          { type: 'input', block_id: 'body', label: plain('Content'), hint: plain('## heading, - bullet, 1. step, - [ ] to-do'), element: { type: 'plain_text_input', action_id: 'v', multiline: true, initial_value: text, max_length: 3000 } },
          { type: 'input', block_id: 'parent', label: plain('Put it under (Notion page link)'), ...(parentTitle ? { hint: plain(`Suggested: ${parentTitle}`.slice(0, 140)) } : {}), element: { type: 'url_text_input', action_id: 'v', ...(parentUrl ? { initial_value: parentUrl } : {}) } },
        ],
      } as any,
    }).catch((err) => logger.error('Could not open the page form.', err));
  });

  app.view('page_form', async ({ ack, body, view, client }) => {
    const id = view.private_metadata;
    const values = view.state.values as any;
    const parentId = notionPageId(String(values.parent?.v?.value ?? ''));
    const draft = await drafts.get(id);
    if (!parentId) return void (await ack({ response_action: 'errors', errors: { parent: 'Paste a link to a Notion page.' } }));
    if (!draft?.page || draft.page.state !== 'draft') return void (await ack({ response_action: 'errors', errors: { title: 'This page was already created or has expired.' } }));
    const page = draft.page;
    page.state = 'filing';
    await ack();
    page.title = values.title.v.value;
    page.body = values.body.v.value;
    try {
      const name = await client.users.info({ user: body.user.id }).then((r: any) => r.user?.real_name as string, () => body.user.name);
      page.url = await createPage({ title: page.title, body: page.body, parentId }, `Drafted by PERBot, checked and created by ${name}.${draft.link ? ` From Slack: ${draft.link}` : ''}`);
      page.state = 'filed';
      await drafts.set(id, draft);
      if (draft.cardTs) await client.chat.update({ channel: draft.channel, ts: draft.cardTs, text: 'Page created', blocks: [section(`:white_check_mark: <@${body.user.id}> created <${page.url}|${escapeSlack(page.title)}>.`)] });
    } catch (err) {
      logger.error('Could not create the Notion page.', err);
      if (page.state === 'filing') page.state = 'draft';
      await drafts.set(id, draft);
      if (page.state === 'draft') await tell(client, draft.channel, body.user.id, "I couldn't create that page. PERBot may not have access to the page you picked; your edits are saved, so try another location.", draft.threadTs);
    }
  });

  app.action('task_review', async ({ ack, body, action, client }) => {
    await ack();
    const b = body as any;
    const { draft } = await pick(action);
    if (!draft?.task) return void (await tell(client, b.channel.id, b.user.id, 'That draft has expired.', b.message?.thread_ts));
    const parsed = parseAssign(draft.task.text);
    await openAssignForm(client as any, b.trigger_id, { ch: draft.channel, a: b.user.id, ts: draft.threadTs }, { users: draft.task.users, task: (parsed.task || draft.task.text).slice(0, 200), dueIso: parsed.dueIso }).catch((err) => logger.error('Could not open the task form.', err));
  });

  const settle = (client: any, b: any, text: string) => client.chat.update({ channel: b.channel.id, ts: b.message.ts, text, blocks: [section(text)] }).catch((err: unknown) => logger.warn('Could not update the correction card.', err));
  app.action('correction_ok', async ({ ack, body, action, client }) => {
    await ack();
    const b = body as any;
    if (!mayApprove(b.user.id)) return;
    const c = await approve((action as any).value, b.user.id);
    if (!c) return void (await settle(client, b, 'Someone already handled this correction.'));
    await settle(client, b, `:white_check_mark: Approved: ${escapeSlack(c.fact)}`);
    await client.chat.postMessage({ channel: c.channel, thread_ts: c.threadTs, text: `:brain: Noted, thanks <@${c.byId}>. I'll use this from now on: _${escapeSlack(c.fact)}_` }).catch((err) => logger.warn('Could not confirm the correction in its thread.', err));
  });
  app.action('correction_no', async ({ ack, body, action, client }) => {
    await ack();
    const b = body as any;
    if (!mayApprove(b.user.id)) return;
    await corrections.set((action as any).value, null);
    await settle(client, b, 'Rejected. PERBot will not use it.');
  });
  app.action('correction_forget', async ({ ack, body, action, respond }) => {
    await ack();
    if (!mayApprove((body as any).user.id)) return;
    await corrections.set((action as any).value, null);
    await respond({ response_type: 'ephemeral', replace_original: false, text: 'Forgotten.' });
  });
}

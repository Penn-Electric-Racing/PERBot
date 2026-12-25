import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'test';
const { fillFromHistory, missingFields, orderProperties, toItem } = await import('../order.js');
const { orderCard, orderForm, readOrderForm, taskWording } = await import('../slack.js');
const { notionPageId, toBlocks } = await import('../page.js');

const opts = { subsystems: ['Suspension', 'DAQDASH'], urgencies: ['Low', 'Medium', 'High'], payments: ['PEFS', 'PCard', 'BenBuys'], vendors: [{ id: 'v1', name: 'McMaster-Carr' }, { id: 'v2', name: 'Mouser' }] };
const row = (o: object): any => ({ name: 'M5 screw', partNumber: '91290A115', vendor: 'McMaster-Carr', link: 'https://www.mcmaster.com/91290A115/', description: 'Socket head screw', unitCost: 9.5, quantity: 1, paymentMethod: 'BenBuys', stage: 'arrived', submittedAt: '2026-03-01', ...o });

test('blanks come from the last order of the same part', () => {
  const i = fillFromHistory(toItem({ partNumber: '91290a115', quantity: 2 }), [row({}), row({ submittedAt: '2025-01-01', unitCost: 7 })], opts, '2026-12-25');
  assert.equal(i.unitCost, 9.5);
  assert.equal(i.vendor, 'McMaster-Carr');
  assert.equal(i.paymentMethod, 'BenBuys');
  assert.match(i.checks.join(), /price is from the 2026-03-01 order/);
  assert.doesNotMatch(i.checks.join(), /duplicate/);
  assert.deepEqual(missingFields(i), ['subsystem']);
});

test('a recent open order is flagged as a possible duplicate; PCard is never preselected', () => {
  const i = fillFromHistory(toItem({ partNumber: '91290A115', quantity: 2, paymentMethod: 'PCard' }), [row({ stage: 'ordered', submittedAt: '2026-12-20' })], opts, '2026-12-25');
  assert.match(i.checks.join(), /possible duplicate: 1 already requested 2026-12-20/);
  assert.notEqual(i.paymentMethod, 'PCard');
});

test('stated values are kept and bad ones dropped', () => {
  const i = toItem({ name: 'X', quantity: -3, unitCost: 0, link: 'javascript:alert(1)' });
  assert.deepEqual([i.quantity, i.unitCost, i.link], [null, null, '']);
  assert.equal(fillFromHistory(toItem({ partNumber: '91290A115', unitCost: 12 }), [row({})], opts, '2026-12-25').unitCost, 12);
});

test('the Notion row leaves alone the fields Ops owns', () => {
  const item = { ...fillFromHistory(toItem({ partNumber: '91290A115', quantity: 2, subsystems: ['Suspension'] }), [row({})], opts, '2026-12-25') };
  const p = orderProperties(item, { opts, contactIds: ['n1'], submitter: 'Sam Lee', today: '2026-12-25' }) as any;
  for (const k of ['Order Batch', 'Sync Key', 'Exported?', 'Run ID', 'Arrived?']) assert.ok(!(k in p), k);
  assert.deepEqual(p['Vendor Relation'], { relation: [{ id: 'v1' }] });
  assert.equal(p['Quant.'].number, 2);
});

test('the form reads back what it was given and rejects bad numbers', () => {
  const item = fillFromHistory(toItem({ partNumber: '91290A115', quantity: 2, subsystems: ['Suspension'] }), [row({})], opts, '2026-12-25');
  const view = orderForm('d', 0, item, opts);
  const values: any = {};
  for (const b of view.blocks.filter((x: any) => x.type === 'input')) {
    const e = b.element;
    values[b.block_id] = { v: { value: e.initial_value, selected_option: e.initial_option, selected_options: e.initial_options } };
  }
  const back = readOrderForm(values, item, opts);
  assert.deepEqual(back, { item, errors: {} });
  values.quantity.v.value = '0';
  values.link.v.value = 'mcmaster';
  assert.deepEqual(Object.keys(readOrderForm(values, item, opts).errors).sort(), ['link', 'quantity']);
});

test('the card shows what is missing and escapes text', () => {
  const text = JSON.stringify(orderCard('d', [{ ...toItem({ name: '<!channel> bolt' }), state: 'draft' }]));
  assert.match(text, /Still needed: part number, link, quantity/);
  assert.ok(!text.includes('<!channel>'));
});

test('page drafts become Notion blocks', () => {
  assert.deepEqual(toBlocks('## Steps\n1. Do **this**\n- [ ] later\n\ntext').map((b) => b.type), ['heading_2', 'numbered_list_item', 'to_do', 'paragraph']);
  assert.equal(notionPageId('https://app.notion.com/p/REV10-Voltage-19d560bcc039817c9a77c81a39c16095?x=1'), '19d560bcc039817c9a77c81a39c16095');
  assert.equal(notionPageId('https://evil.example/19d560bcc039817c9a77c81a39c16095'), null);
});

test('task requests lose the preamble', () => {
  assert.deepEqual(taskWording('make a task for me to email the supplier by friday'), { text: 'email the supplier by friday', self: true });
  assert.deepEqual(taskWording('can you create a to-do: order brackets'), { text: 'order brackets', self: false });
  assert.equal(taskWording('add a task for Sam to weigh the car').text, 'for Sam to weigh the car');
});

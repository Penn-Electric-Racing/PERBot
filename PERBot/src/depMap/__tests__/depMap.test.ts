import { test } from 'node:test';
import assert from 'node:assert/strict';

// config.ts needs these at import time; the tests never call Slack or Notion.
process.env.SLACK_BOT_TOKEN ??= 'xoxb-test';
process.env.NOTION_API_KEY ??= 'secret_test';

const { dateLabel, daysBetween, drivingChain, shortDate } = await import('../graph.js');
const { chainDiagram, label, subsystemDiagram } = await import('../mermaid.js');
const { diffSnapshots, rowsOf, snapshotOf } = await import('../diff.js');
const { addToLog, contentHash, entriesSince, parseState, serializeState } = await import('../state.js');
const { buildBlocks, chunks, stateBlock, subsystemsOf } = await import('../page.js');
const { parseTimelineRow } = await import('../timeline.js');
const { digestFrom } = await import('../digest.js');
const { mapText, parseMap, refreshText } = await import('../slack.js');
type TimelineRow = import('../timeline.js').TimelineRow;

const id = (n: number): string => n.toString(16).padStart(32, '0');
const row = (n: number, name: string, over: Partial<TimelineRow> = {}): TimelineRow => ({
  id: id(n), name, status: 'Not started', type: 'Task', team: 'Mechanical', subsystem: 'Drivetrain',
  start: '2027-02-01', end: null, critical: false, blockedBy: [], ...over,
});

// order → delivery → box → bench → comp, plus a done row and a side branch that finishes earlier.
const rows: TimelineRow[] = [
  row(1, 'Inverters ordered', { status: 'In progress', start: '2026-07-04', end: '2026-07-11', critical: true }),
  row(2, 'Inverters delivered', { start: '2027-02-01', end: '2027-02-07', critical: true, blockedBy: [id(1)] }),
  row(3, 'Anodizing', { subsystem: 'Accumulator', start: '2027-01-10', end: '2027-01-22' }),
  row(4, 'Box assembly', { start: '2027-02-07', end: '2027-02-20', critical: true, blockedBy: [id(2), id(3)] }),
  row(5, 'Bench testing', { team: 'Electrical', subsystem: 'PCM', start: '2027-02-21', end: '2027-03-07', blockedBy: [id(4)] }),
  row(6, 'Competition', { team: 'Cross-team', subsystem: 'Program', type: 'Gate', start: '2027-06-01', end: '2027-06-05', blockedBy: [id(5), id(7)] }),
  row(7, 'ESF submitted', { team: 'Electrical', subsystem: 'ESF', status: 'Done', start: '2026-12-07' }),
  row(8, 'Unveiling', { team: 'Cross-team', subsystem: 'Program', type: 'Gate', start: '2027-03-26' }),
];

test('dates: short labels and day counts', () => {
  assert.equal(shortDate('2027-02-01'), '2/1');
  assert.equal(dateLabel(rows[1]!), '2/1–2/7');
  assert.equal(dateLabel(rows[7]!), '3/26');
  assert.equal(dateLabel(row(9, 'x', { start: null })), 'no date');
  assert.equal(daysBetween('2027-01-22', '2027-02-07'), 16);
});

test('drivingChain: from the last open row, back through the blocker that finishes last', () => {
  assert.deepEqual(drivingChain(rows).map((r) => r.name), ['Inverters ordered', 'Inverters delivered', 'Box assembly', 'Bench testing', 'Competition']);
  // a loop in Notion must not hang the walk
  const loop = [row(1, 'A', { blockedBy: [id(2)] }), row(2, 'B', { blockedBy: [id(1)] }), row(3, 'End', { start: '2027-05-01', blockedBy: [id(1)] })];
  assert.deepEqual(drivingChain(loop).map((r) => r.name), ['B', 'A', 'End']);
});

test('mermaid: labels are escaped and diagrams are deterministic', () => {
  assert.equal(label('Say "hi" <b> & go'), 'Say #quot;hi#quot; #lt;b#gt; #amp; go');
  assert.equal(label('x'.repeat(60)).length, 48);
  const chain = chainDiagram(drivingChain(rows))!;
  assert.match(chain, /^flowchart LR\n {2}n0\["Inverters ordered<br\/>7\/4–7\/11"\]:::prog\n/);
  assert.match(chain, /n0 --> n1\n {2}n1 --> n2/);
  assert.match(chain, /class n0,n1,n2 crit$/);
  assert.equal(chainDiagram(rows.slice(0, 1)), null);

  const drivetrain = subsystemDiagram('Drivetrain', rows)!;
  assert.match(drivetrain, /\["Anodizing<br\/>1\/10–1\/22<br\/>Accumulator"\]:::ext/); // blocker from another subsystem, dashed
  assert.equal((drivetrain.match(/-->/g) ?? []).length, 3);
  assert.equal(subsystemDiagram('Accumulator', rows), null); // nothing it waits on ⇒ no diagram
  assert.equal(subsystemDiagram('ESF', rows), null); // done rows are not drawn
});

test('diff: one line per changed row, nothing for an unchanged read', () => {
  const before = snapshotOf(rows);
  assert.deepEqual(diffSnapshots(before, snapshotOf(rows)), []);
  const after = rows.map((r) => ({ ...r }));
  after[1] = { ...after[1]!, start: '2027-02-08', end: '2027-02-14' };
  after[2] = { ...after[2]!, status: 'In progress' };
  after[4] = { ...after[4]!, blockedBy: [id(4), id(8)] };
  after.push(row(9, 'Harness testing', { team: 'Electrical', start: '2027-01-10', end: '2027-02-07' }));
  after.splice(6, 1);
  assert.deepEqual(diffSnapshots(before, snapshotOf(after)).map((c) => c.text), [
    'Added: Harness testing (1/10–2/7)',
    'Bench testing: now also waits on Unveiling',
    'Removed: ESF submitted',
    'Anodizing: Not started → In progress',
    'Inverters delivered: 2/1–2/7 → 2/8–2/14 (7 days later)',
  ]);
  assert.deepEqual(drivingChain(rowsOf(before)).map((r) => r.name), drivingChain(rows).map((r) => r.name));
});

test('state: round-trips through the page, logs once, prunes old entries', () => {
  const state = { v: 1 as const, at: '2026-12-08T12:00:00Z', hash: 'abc', rows: snapshotOf(rows), log: [{ d: '2026-10-01', team: 'Mechanical', text: 'old' }] };
  assert.deepEqual(parseState(serializeState(state)), state);
  assert.equal(parseState('not state'), null);
  assert.equal(parseState('PERBOT_DEP_MAP_STATE_V1\n{broken'), null);
  const log = addToLog(state.log, [{ id: id(2), team: 'Mechanical', text: 'moved' }], '2026-12-08');
  assert.deepEqual(log, [{ d: '2026-12-08', team: 'Mechanical', text: 'moved' }]);
  assert.deepEqual(entriesSince(log, '2026-12-09'), []);
  assert.equal(contentHash({ a: 1 }), contentHash({ a: 1 }));
});

test('page: same input ⇒ same blocks; long text is split; state rides in a toggle', () => {
  const log = [{ d: '2026-12-08', team: 'Mechanical', text: 'Inverters delivered: 1/22 → 2/1–2/7 (16 days later)' }];
  const blocks = buildBlocks(rows, log, '2026-12-08');
  assert.equal(contentHash(blocks), contentHash(buildBlocks(rows, log, '2026-12-08')));
  assert.equal(blocks[0].type, 'callout');
  assert.equal(blocks[2].bulleted_list_item.rich_text[0].text.content, '12/8 · Inverters delivered: 1/22 → 2/1–2/7 (16 days later)');
  assert.deepEqual(subsystemsOf(rows), ['Accumulator', 'Drivetrain', 'PCM', 'Program']);
  const toggles = blocks.filter((b) => b.type === 'toggle');
  assert.deepEqual(toggles.map((t) => t.toggle.rich_text[0].text.content), ['Accumulator · 1 open', 'Drivetrain · 3 open', 'PCM · 1 open', 'Program · 2 open']);
  assert.equal(toggles[0].toggle.children[0].type, 'bulleted_list_item'); // no links ⇒ a plain list
  assert.equal(toggles[1].toggle.children[0].code.language, 'mermaid');
  assert.match(buildBlocks(rows, [], '2026-12-08')[2].paragraph.rich_text[0].text.content, /^No date, status or link changes/);

  const parts = chunks('a'.repeat(4000) + '😀');
  assert.ok(parts.every((p) => p.text.content.length <= 1900));
  assert.equal(parts.map((p) => p.text.content).join(''), 'a'.repeat(4000) + '😀');
  const saved = stateBlock({ v: 1, at: 'now', hash: 'h', rows: snapshotOf(rows), log });
  assert.equal(saved.toggle.rich_text[0].text.content, 'PERBot state (do not edit)');
  assert.ok(parseState(saved.toggle.children[0].code.rich_text.map((t: any) => t.text.content).join('')));
});

test('parseTimelineRow: reads the Notion property shapes the timeline uses', () => {
  const page = {
    id: '3e5560bc-c039-8153-92c9-cb82e49d8530',
    properties: {
      Name: { title: [{ plain_text: 'DTI inverters ' }, { plain_text: 'delivered' }] },
      Status: { status: { name: 'In progress' } },
      Type: { select: { name: 'Long-lead item' } },
      Subteam: { select: { name: 'Mechanical' } },
      Subsystem: { select: { name: 'Drivetrain' } },
      Dates: { date: { start: '2027-02-01', end: '2027-02-07' } },
      'Critical path': { checkbox: true },
      'Blocked by': { relation: [{ id: '3e4560bc-c039-8190-b314-e04856d59fa2' }] },
    },
  };
  assert.deepEqual(parseTimelineRow(page), {
    id: '3e5560bcc039815392c9cb82e49d8530', name: 'DTI inverters delivered', status: 'In progress', type: 'Long-lead item', team: 'Mechanical',
    subsystem: 'Drivetrain', start: '2027-02-01', end: '2027-02-07', critical: true, blockedBy: ['3e4560bcc0398190b314e04856d59fa2'],
  });
  assert.equal(parseTimelineRow({ id: 'x', properties: { Name: { title: [] } } }), null);
  const bare = parseTimelineRow({ id: 'abc', properties: { Name: { title: [{ plain_text: 'Gate' }] }, Dates: { date: { start: '2027-03-26T09:00:00', end: '2027-03-26' } } } })!;
  assert.deepEqual([bare.status, bare.start, bare.end, bare.blockedBy], ['Not started', '2027-03-26', null, []]);
});

test('digest + /map: this week only, capped, and silent when nothing changed', () => {
  const log = Array.from({ length: 15 }, (_, i) => ({ d: '2026-12-07', team: 'Mechanical', text: `change ${String(i).padStart(2, '0')}` }));
  log.push({ d: '2026-11-20', team: 'Mechanical', text: 'too old' });
  const state = { v: 1 as const, at: '2026-12-08T12:00:00Z', hash: 'h', rows: snapshotOf(rows), log };
  const digest = digestFrom(state, '2026-12-09')!;
  assert.equal(digest.total, 15);
  assert.equal(digest.lines.length, 12);
  assert.equal(digest.lines[0], '12/7 · change 00');
  assert.equal(digestFrom({ ...state, log: [] }, '2026-12-09'), null);
  assert.equal(digestFrom(null, '2026-12-09'), null);

  assert.deepEqual(parseMap(''), { kind: 'show' });
  assert.deepEqual(parseMap(' Refresh now'), { kind: 'refresh' });
  assert.deepEqual(parseMap('help'), { kind: 'help' });
  const text = mapText(state, '2026-12-09');
  assert.match(text, /Inverters ordered \(7\/4–7\/11\) → Inverters delivered \(2\/1–2\/7\) → Box assembly/);
  assert.match(text, /\*Changed in the last 7 days \(15\)\*/);
  assert.match(text, /…and 5 more on the Notion page\./);
  assert.match(mapText(null, '2026-12-09'), /have not been drawn yet/);
  assert.match(refreshText({ rows: 121, changes: [], rewritten: false, firstRun: false, pageUrl: 'https://x' }), /Nothing has changed/);
  assert.match(refreshText({ rows: 121, changes: [{ id: id(1), team: 'Mechanical', text: 'A <b>: moved' }], rewritten: true, firstRun: false, pageUrl: 'https://x' }), /1 change\..*\n• A &lt;b&gt;: moved/);
});

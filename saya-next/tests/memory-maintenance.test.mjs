import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { MemoryMaintenance } from '../src/memory-maintenance.mjs';
import { TurnStore } from '../src/store.mjs';
import { collect, request, testLab } from './lab.mjs';

async function labWithMaintenance(t, overrides = {}) {
  const lab = await testLab('stub', 24, {
    SAYA_LAB_MEMORY_MAINTENANCE: '1', SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES: '1', ...overrides,
  });
  t.after(() => lab.close());
  return lab;
}

const open = async (base, project_id, temporary = false) =>
  (await request(base, '/api/sessions', { project_id, temporary })).body;
const pathFor = session => `/api/sessions/${session.id}/memory-maintenance`;
async function view(base, session, rescan = false) {
  const result = await request(base, pathFor(session), rescan ? {} : undefined);
  assert.equal(result.status, 200);
  return result.body;
}

async function say(base, session, content, commit_id = randomUUID()) {
  const { status, body } = await request(base, '/api/turns', { session_id: session.id, commit_id, content });
  assert.ok(status === 200 || status === 202);
  const events = await collect(base, body.turn_id);
  assert.equal(events.at(-1).type, 'turn.completed');
  return {
    id: body.turn_id, text: events.map(event => event.public_payload.delta ?? '').join(''),
    receipt: events.at(-1).public_payload.operation_receipt,
    refs: events.find(event => event.type === 'memory.sources')?.public_payload.source_refs ?? [],
    control: events.at(-1).public_payload.dialogue_control,
  };
}

function contents(lab) {
  const db = new DatabaseSync(join(lab.root, 'lab', 'state', 'knowledge_base', 'memory4.sqlite3'), { readOnly: true });
  try {
    return {
      rows: db.prepare('SELECT id, revision, canonical_text, valid_from, valid_to, lifecycle FROM memory_items ORDER BY id').all(),
      evidence: db.prepare('SELECT id, memory_id, content_hash FROM memory_evidence ORDER BY id').all(),
      tombstones: db.prepare('SELECT * from memory_tombstones ORDER BY id').all(),
    };
  } finally {
    db.close();
  }
}

test('startup and timed scans report scoped expiry, duplicates and conflict without changing V4', async t => {
  const lab = await labWithMaintenance(t, { SAYA_LAB_MEMORY_SCAN_MS: '350' });
  let base = await lab.start();
  const tea = await open(base, 'tea');
  const lamp = await open(base, 'lamp');
  const other = await open(base, 'other');
  const temporary = await open(base, 'tea', true);
  const before = contents(lab);
  const teaFirst = await view(base, tea);
  assert.deepEqual(teaFirst.counts, { conflict: 1, duplicate: 1 });
  assert.ok(teaFirst.scans.some(scan => scan.trigger === 'startup' && scan.status === 'complete'));
  const expiry = await view(base, lamp);
  assert.deepEqual(expiry.counts, { expired: 1 });
  assert.equal(expiry.findings[0].members[0].id, 'maintenance-fixture:expired-travel');
  assert.deepEqual((await view(base, other)).findings, []);
  assert.equal((await request(base, pathFor(temporary))).status, 404);
  assert.equal((await request(base, pathFor(temporary), {})).status, 404);
  await view(base, tea, true);
  let after;
  for (let attempt = 0; attempt < 20; attempt++) {
    after = await view(base, tea);
    if (after.scans.some(scan => scan.trigger === 'timer')) break;
    await delay(100);
  }
  assert.ok(after.scans.some(scan => scan.trigger === 'timer' && scan.status === 'complete'));
  assert.equal(after.audit.filter(entry => entry.action === 'detected').length, 2);
  assert.deepEqual(contents(lab), before);
  await lab.stop();
  base = await lab.start();
  const restored = await view(base, tea);
  assert.deepEqual(restored.findings.map(row => row.id).sort(), teaFirst.findings.map(row => row.id).sort());
  assert.equal(restored.audit.filter(entry => entry.action === 'detected').length, 2);
  assert.deepEqual(restored.findings.flatMap(row => row.members.map(member => member.id)).sort(), [
    'maintenance-fixture:summary-a', 'maintenance-fixture:summary-b',
    'maintenance-fixture:weekend-desktop', 'maintenance-fixture:weekend-inbox',
  ]);
  const beforeHistoricalReview = contents(lab);
  await say(base, lamp, '入场路线的默认方式是什么？');
  const historical = await say(base, lamp, '先把它当历史记录');
  assert.match(historical.text, /留作历史/u);
  assert.equal(historical.receipt, undefined);
  assert.equal((await view(base, lamp)).audit[0].action, 'deferred');
  assert.deepEqual(contents(lab), beforeHistoricalReview);
});

test('an audited conflict asks only when relevant and changes one record after V4 confirmation', async t => {
  const lab = await labWithMaintenance(t);
  const base = await lab.start();
  const tea = await open(base, 'tea');
  const other = await open(base, 'other');
  const before = contents(lab);
  const conflict = (await view(base, tea)).findings.find(finding => finding.kind === 'conflict');
  assert.equal((await say(base, tea, '早上好。')).control, undefined);
  assert.doesNotMatch((await say(base, other, '周末提醒的默认方式是什么？')).text, /两种说法/u);
  assert.match((await say(base, tea, '查看记忆维护')).text, /1 组重复和 1 组冲突/u);
  const question = await say(base, tea, '周末提醒的默认方式是什么？');
  assert.match(question.text, /两种说法.*桌面通知.*站内消息/u);
  assert.equal(question.refs.length, 2);
  assert.equal(question.receipt, undefined);
  const preview = await say(base, tea, '以后用站内消息');
  assert.match(preview.text, /改成.*站内消息.*改吧/u);
  assert.equal(preview.receipt, undefined);
  assert.deepEqual(contents(lab), before);
  const fixed = await say(base, tea, '改吧', 'maintenance-confirm-replay');
  assert.equal(fixed.receipt.action, 'memory.revised');
  assert.equal(fixed.receipt.memory_id, 'maintenance-fixture:weekend-desktop');
  const repeat = await say(base, tea, '改吧', 'maintenance-confirm-replay');
  assert.equal(fixed.id, repeat.id);
  let next;
  for (let attempt = 0; attempt < 20; attempt++) {
    next = await view(base, tea);
    if (!next.findings.find(finding => finding.id === conflict.id).active) break;
    await delay(100);
  }
  assert.equal(next.findings.find(finding => finding.id === conflict.id).active, false);
  assert.ok(next.scans.some(scan => scan.trigger === 'confirmation'));
  const history = next.audit.filter(entry => entry.finding_id === conflict.id).toReversed();
  assert.deepEqual(history.map(entry => entry.action), ['detected', 'asked', 'previewed', 'confirmed', 'not_detected']);
  assert.equal(history[3].revision, fixed.receipt.version);
  assert.equal(history[3].turn_id, fixed.id);
  assert.deepEqual(next.counts, { duplicate: 2 });
  const after = contents(lab);
  assert.deepEqual(after.tombstones, before.tombstones);
  assert.deepEqual(after.rows.map(row => row.id), before.rows.map(row => row.id));
  const changed = after.rows.filter((row, index) => JSON.stringify(row) !== JSON.stringify(before.rows[index]));
  assert.deepEqual(changed.map(row => row.id), [fixed.receipt.memory_id]);
  const oldEvidence = new Set(after.evidence.map(row => row.id));
  assert.ok(before.evidence.every(row => oldEvidence.has(row.id)));
});

test('an expired value stays out of recall and a new fact requires a separate confirmation', async t => {
  const lab = await labWithMaintenance(t);
  const base = await lab.start();
  const lamp = await open(base, 'lamp');
  const prior = contents(lab);
  const question = await say(base, lamp, '入场路线的默认方式是什么？');
  assert.match(question.text, /已经到期.*新的安排/u);
  assert.doesNotMatch(question.text, /东门/u);
  assert.deepEqual(question.refs, []);
  assert.equal((await say(base, lamp, '改吧')).receipt, undefined);
  assert.match((await say(base, lamp, '还有效')).text, /留作历史.*请记住/u);
  const fresh = await open(base, 'lamp');
  assert.doesNotMatch((await say(base, fresh, '入场路线的默认方式是什么？')).text, /[？?]|东门/u);
  assert.deepEqual(contents(lab), prior);
  assert.match((await say(base, lamp, '请记住，入场路线默认用东门。')).text, /已经到期的安排/u);
  assert.deepEqual(contents(lab), prior);
  const preview = await say(base, lamp, '请记住，入场路线默认用北门。');
  assert.match(preview.text, /记吧/u);
  assert.equal(preview.receipt, undefined);
  const saved = await say(base, lamp, '记吧');
  assert.equal(saved.receipt.action, 'memory.saved');
  assert.match((await say(base, fresh, '入场路线的默认方式是什么？')).text, /北门/u);
  const after = contents(lab);
  assert.equal(after.rows.length, prior.rows.length + 1);
  assert.deepEqual(after.rows.find(row => row.id === 'maintenance-fixture:expired-travel'),
    prior.rows.find(row => row.id === 'maintenance-fixture:expired-travel'));
  assert.deepEqual(after.tombstones, prior.tombstones);
  const trail = (await view(base, lamp)).audit;
  assert.deepEqual(trail.map(row => row.action), [
    'replacement_saved', 'replacement_previewed', 'preview_rejected', 'replacement_requested', 'asked', 'detected',
  ]);
  assert.equal(trail[0].turn_id, saved.id);
  assert.equal(trail[0].revision, saved.receipt.version);
});

test('partial and failed scans cannot clear previously detected findings', async t => {
  const turns = new TurnStore(':memory:');
  t.after(() => turns.close());
  const item = { id: 'synthetic', project_id: 'tea', kind: 'expired', members: [{ id: 'fixture', revision: 1 }] };
  const results = [
    { scanned: 1, eligible: 1, complete: true, findings: [item] },
    { scanned: 4096, eligible: 0, complete: false, findings: [] },
    new Error('synthetic scan error'),
    { scanned: 1, eligible: 1, complete: true, findings: [] },
  ];
  const audit = new MemoryMaintenance(turns, { async call() {
    const result = results.shift();
    if (result instanceof Error) throw result;
    return result;
  } });
  await audit.scan('startup');
  await audit.scan('timer');
  await assert.rejects(audit.scan('timer'), /synthetic scan/u);
  assert.equal(audit.view('tea').findings[0].active, true);
  assert.deepEqual(audit.view('tea').scans.map(row => row.status), ['failed', 'partial', 'complete']);
  await audit.scan('timer');
  assert.equal(audit.view('tea').findings[0].active, false);
  assert.deepEqual(audit.view('tea').audit.map(row => row.action), ['not_detected', 'detected']);
});

test('same meanings and separate times do not become conversational conflicts', async t => {
  const lab = await labWithMaintenance(t, { SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES: 'comparison' });
  const base = await lab.start();
  const lamp = await open(base, 'lamp');
  const result = await view(base, lamp);
  assert.deepEqual(result.counts, { expired: 1, duplicate: 1, review: 1 });
  const synonyms = result.findings.find(row => row.kind === 'duplicate');
  assert.deepEqual(synonyms.members.map(member => member.id), [
    'maintenance-fixture:comp-inbox', 'maintenance-fixture:comp-inbox-alias',
  ]);
  const weekend = await say(base, lamp, '周末提醒的默认方式是什么？');
  assert.equal(weekend.control, undefined);
  assert.match(weekend.text, /站内消息|站内信/u);
  assert.doesNotMatch(weekend.text, /桌面通知|两种说法/u);
  const weekday = await say(base, lamp, '工作日提醒的默认方式是什么？');
  assert.equal(weekday.control, undefined);
  assert.match(weekday.text, /桌面通知/u);
  assert.doesNotMatch(weekday.text, /站内消息|站内信|两种说法/u);
});

test('an explicit clarification is audited against the same versions without changing either memory', async t => {
  const lab = await labWithMaintenance(t, { SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES: 'comparison' });
  let base = await lab.start();
  const lamp = await open(base, 'lamp');
  const other = await open(base, 'other');
  const before = contents(lab);
  const meaningPrompt = '研究摘要格式的默认方式是什么？';
  const timePrompt = '周末提醒的默认方式是什么？';
  assert.match((await say(base, lamp, meaningPrompt)).text, /同一个偏好.*意思不同/u);
  assert.equal((await say(base, lamp, '改吧')).receipt, undefined);
  const equivalent = await say(base, lamp, '同一个意思');
  assert.match(equivalent.text, /意思相同.*分别保留/u);
  assert.equal(equivalent.receipt, undefined);
  assert.match((await say(base, other, timePrompt)).text, /不同的时间.*同一段时间/u);
  const timing = await say(base, other, '它们适用于不同的时间');
  assert.match(timing.text, /分别适用于不同时间.*分别保留/u);
  assert.equal(timing.receipt, undefined);
  assert.deepEqual(contents(lab), before);

  await lab.stop();
  const db = new DatabaseSync(join(lab.root, 'lab', 'state', 'turns.sqlite3'));
  try { db.exec('DELETE FROM memory_question_suppression'); } finally { db.close(); }
  base = await lab.start();
  const reviewed = await view(base, lamp);
  assert.equal(reviewed.unanswered_reviews, 0);
  const decision = reviewed.audit.find(row => row.action === 'clarified_equivalent' && row.turn_id === equivalent.id);
  assert.equal(JSON.parse(decision.revision).length, 2);
  assert.ok((await view(base, other)).audit.some(row =>
    row.action === 'clarified_separate_time' && row.turn_id === timing.id));
  assert.doesNotMatch((await say(base, lamp, meaningPrompt)).text, /[？?]/u);
  assert.doesNotMatch((await say(base, other, timePrompt)).text, /[？?]/u);
});

test('comparison audit records both directions of error and rejects a conflicting replay', t => {
  const turns = new TurnStore(':memory:');
  t.after(() => turns.close());
  const audit = new MemoryMaintenance(turns, null);
  const cases = [{ case: 'alias', expected: ['duplicate'], actual: ['conflict'] }];
  assert.deepEqual(audit.recordEvaluation('baseline', cases, 1), { cases: 1, false_positive: 1, false_negative: 1 });
  audit.recordEvaluation('baseline', cases, 2);
  assert.throws(() => audit.recordEvaluation('baseline', [{ ...cases[0], actual: ['duplicate'] }]), /comparison_batch_conflict/u);
  assert.deepEqual(audit.view('tea').evaluation_disagreements.map(row => ({ ...row })), [
    { batch: 'baseline', case_id: 'alias', at: 1, false_positive: ['conflict'], false_negative: ['duplicate'] },
  ]);
});

test('an old clarification cannot apply after a native time revision', async t => {
  const lab = await labWithMaintenance(t, { SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES: 'comparison' });
  const base = await lab.start();
  const other = await open(base, 'other');
  assert.match((await say(base, other, '周末提醒的默认方式是什么？')).text, /不同的时间/u);
  const db = new DatabaseSync(join(lab.root, 'lab', 'state', 'knowledge_base', 'memory4.sqlite3'));
  try {
    // Simulate a V4 writer changing the applicability without changing the legacy text.
    db.prepare('UPDATE memory_items SET valid_to=?, revision=revision+1 WHERE id=?')
      .run('2027-12-31', 'maintenance-fixture:comp-general-reminder');
  } finally {
    db.close();
  }
  const answer = await say(base, other, '不同时间');
  assert.match(answer.text, /已经变了/u);
  assert.equal(answer.receipt, undefined);
  const audit = (await view(base, other)).audit;
  assert.equal(audit[0].action, 'confirmation_rejected');
  assert.ok(!audit.some(row => row.action === 'clarified_separate_time'));
});

test('reading-background wording finds the matching project memories and asks about meaning', async t => {
  const lab = await labWithMaintenance(t, { SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES: 'context' });
  const base = await lab.start();
  const other = await open(base, 'other');
  const tea = await open(base, 'tea');
  const temporary = await open(base, 'other', true);
  const before = contents(lab);
  const query = '我之前读长文时喜欢什么底色？';
  for (const session of [tea, temporary]) {
    const answer = await say(base, session, query);
    assert.equal(answer.control, undefined);
    assert.ok(answer.refs.every(ref => !ref.memory_id.includes('context-reading')));
  }
  const prompt = await say(base, other, query);
  assert.match(prompt.text, /深色模式.*暗底.*同一个偏好/u);
  assert.equal(prompt.refs.length, 2);
  assert.equal((await say(base, other, '改吧')).receipt, undefined);
  const answer = await say(base, other, '意思不同');
  assert.match(answer.text, /意思不同.*原记录/u);
  assert.equal(answer.receipt, undefined);
  const { audit, unanswered_reviews: remaining } = await view(base, other, true);
  assert.equal(remaining, 0);
  assert.ok(audit.some(row => row.action === 'clarified_distinct' && row.turn_id === answer.id));
  assert.deepEqual(contents(lab), before);
});

test('a later event requires an unambiguous date or condition and leaves V4 intact', async t => {
  const lab = await labWithMaintenance(t, { SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES: 'context' });
  const base = await lab.start();
  const lamp = await open(base, 'lamp');
  const before = contents(lab);
  const unrelated = await say(base, lamp, '搬家后的工作日提醒用什么？');
  assert.doesNotMatch(unrelated.text, /从哪天起算|周末提醒默认用邮件/u);
  const prompt = await say(base, lamp, '搬家后的周末提醒用什么？');
  assert.match(prompt.text, /搬家后.*周末.*从哪天起算/u);
  assert.equal(prompt.refs.length, 2);
  for (const incomplete of ['从那天起算', '从12月1日开始', '从2026-02-30开始']) {
    const reply = await say(base, lamp, incomplete);
    assert.match(reply.text, /具体起点/u);
    assert.equal(reply.receipt, undefined);
  }
  const resolved = await say(base, lamp, '从2026年12月1日开始');
  assert.match(resolved.text, /2026-12-01.*记入审计/u);
  assert.equal(resolved.receipt, undefined);
  const result = await view(base, lamp, true);
  assert.equal(result.unanswered_reviews, 0);
  assert.equal(result.audit.filter(row => row.action === 'start_unresolved').length, 3);
  const decision = result.audit.find(row => row.action === 'clarified_start_date');
  assert.equal(decision.turn_id, resolved.id);
  const evidence = JSON.parse(decision.revision);
  assert.equal(evidence.members.length, 2);
  assert.deepEqual(evidence.anchors, [{
    id: 'maintenance-fixture:context-moving-reminder', phrase: '搬家后', date: '2026-12-01',
  }]);
  assert.deepEqual(contents(lab), before);
});

test('a fresh ambiguous statement asks for clarification without turning the chat into a memory write', async t => {
  const lab = await labWithMaintenance(t, { SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES: 'context' });
  const base = await lab.start();
  const tea = await open(base, 'tea');
  assert.match((await say(base, tea, '请记住，阅读界面主题默认用深色模式')).text, /记吧/u);
  assert.equal((await say(base, tea, '记吧')).receipt.action, 'memory.saved');
  const before = contents(lab);
  const prompt = await say(base, tea, '读长文时我更习惯用深色背景。');
  assert.match(prompt.text, /同一个偏好/u);
  assert.equal(prompt.refs.length, 1);
  const answer = await say(base, tea, '同一个意思');
  assert.match(answer.text, /这段对话.*意思相同/u);
  assert.doesNotMatch(answer.text, /审计/u);
  assert.equal(answer.receipt, undefined);
  assert.deepEqual(contents(lab), before);
});

test('moving completion can be recorded as an explicit condition without assigning a date', async t => {
  const lab = await labWithMaintenance(t, { SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES: 'context' });
  const base = await lab.start();
  const lamp = await open(base, 'lamp');
  const before = contents(lab);
  assert.match((await say(base, lamp, '周末提醒的默认方式是什么？')).text, /从哪天起算/u);
  const answer = await say(base, lamp, '等搬完家再算');
  assert.match(answer.text, /等搬完家再算.*记入审计/u);
  assert.equal(answer.receipt, undefined);
  const decision = (await view(base, lamp)).audit.find(row => row.action === 'clarified_start_event');
  assert.equal(decision.turn_id, answer.id);
  assert.deepEqual(JSON.parse(decision.revision).anchors, [{
    id: 'maintenance-fixture:context-moving-reminder', phrase: '搬家后', condition: '等搬完家再算',
  }]);
  assert.deepEqual(contents(lab), before);
});

test('two relative records require their own confirmed boundaries', async t => {
  const lab = await labWithMaintenance(t);
  const base = await lab.start();
  const chat = await open(base, 'other');
  for (const statement of ['搬家后的阅读界面主题默认用深色模式', '开学后的阅读界面主题默认用浅色模式']) {
    assert.match((await say(base, chat, `请记住，${statement}`)).text, /记吧/u);
    assert.equal((await say(base, chat, '记吧')).receipt.action, 'memory.saved');
  }
  const before = contents(lab);
  await view(base, chat, true);
  const question = await say(base, chat, '阅读界面主题的默认方式是什么？');
  assert.equal(question.refs.length, 2);
  const first = /「(搬家后|开学后)」从哪天起算/u.exec(question.text)?.[1];
  assert.ok(first, question.text);
  const second = first === '搬家后' ? '开学后' : '搬家后';
  const date = await say(base, chat, '从2026-12-01起');
  assert.ok(date.text.includes(`「${second}」从哪天起算`), date.text);
  assert.equal((await view(base, chat)).unanswered_reviews, 1);
  const condition = second === '开学后' ? '等开学再开始' : '等搬完家再算';
  const answer = await say(base, chat, condition);
  assert.match(answer.text, /记入审计/u);
  assert.equal(answer.receipt, undefined);
  const state = await view(base, chat);
  assert.equal(state.unanswered_reviews, 0);
  const decision = state.audit.find(row => row.action === 'clarified_start_boundaries');
  assert.deepEqual(JSON.parse(decision.revision).anchors.map(({ id, ...anchor }) => anchor),
    [{ phrase: first, date: '2026-12-01' }, { phrase: second, condition }]);
  assert.deepEqual(contents(lab), before);
});

test('a relative reading preference asks about both the boundary and the meaning', async t => {
  const lab = await labWithMaintenance(t);
  const base = await lab.start();
  const chat = await open(base, 'other');
  for (const statement of ['阅读界面主题默认用深色模式', '搬家后的阅读界面主题默认用暗底']) {
    assert.match((await say(base, chat, `请记住，${statement}`)).text, /记吧/u);
    assert.equal((await say(base, chat, '记吧')).receipt.action, 'memory.saved');
  }
  const before = contents(lab);
  await view(base, chat, true);
  const prompt = await say(base, chat, '我之前读长文时喜欢什么底色？');
  assert.equal(prompt.refs.length, 2);
  assert.match(prompt.text, /从哪天起算/u);
  assert.match((await say(base, chat, '从2026-12-01开始')).text, /同一个偏好.*意思不同/u);
  assert.equal((await view(base, chat)).unanswered_reviews, 1);
  const answer = await say(base, chat, '是不同的偏好');
  assert.match(answer.text, /确认的时间和「意思不同」记在这次审计里/u);
  const state = await view(base, chat);
  assert.equal(state.unanswered_reviews, 0);
  const audit = state.audit.find(row => row.action === 'clarified_meaning_and_start');
  assert.equal(audit.turn_id, answer.id);
  const decision = JSON.parse(audit.revision);
  assert.equal(decision.meaning, 'clarified_distinct');
  assert.equal(decision.anchors[0].date, '2026-12-01');
  assert.deepEqual(contents(lab), before);
});

const semanticDir = fileURLToPath(new URL('../../.saya-tools/bge-small-zh-v1.5-onnx/', import.meta.url));
test('local semantics finds same-project evidence and defers uncertain meaning and event conditions', {
  skip: !existsSync(join(semanticDir, 'model_quantized.onnx_data')) && 'Run prepare-semantic.sh to install local model assets',
}, async t => {
  const lab = await labWithMaintenance(t, {
    SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES: 'semantic', SAYA_LAB_SEMANTIC_DIR: semanticDir,
  });
  const base = await lab.start();
  const other = await open(base, 'other');
  const lamp = await open(base, 'lamp');
  const temporary = await open(base, 'other', true);
  const before = contents(lab);
  const themeQuery = '我翻文档的时候偏好什么颜色的页面？';
  assert.ok((await say(base, lamp, themeQuery)).refs.every(ref => !ref.memory_id.includes('context-reading')));
  assert.deepEqual((await say(base, temporary, themeQuery)).refs, []);
  const meaning = await say(base, other, themeQuery);
  assert.match(meaning.text, /墨色衬底.*同一个偏好/u);
  assert.deepEqual(meaning.refs.map(ref => ref.memory_id).sort(),
    ['maintenance-fixture:context-reading-mode', 'maintenance-fixture:context-reading-surface']);
  const judgment = await say(base, other, '意思不同');
  assert.equal(judgment.receipt, undefined);
  assert.ok((await view(base, other)).audit.some(row => row.action === 'clarified_distinct' && row.turn_id === judgment.id));

  const start = await say(base, lamp, '新居收拾妥当后的周末提醒用什么？');
  assert.match(start.text, /「新居收拾妥当后」从哪天起算/u);
  assert.equal(start.refs.length, 2);
  const vague = await say(base, lamp, '生效条件是新居收拾妥当');
  assert.match(vague.text, /没法确定具体起点/u);
  const confirmed = await say(base, lamp, '生效条件是家具全部拆箱并把钥匙交给房东');
  assert.match(confirmed.text, /记入审计/u);
  assert.equal(confirmed.receipt, undefined);
  const event = (await view(base, lamp)).audit.find(row => row.action === 'clarified_start_event');
  assert.equal(event.turn_id, confirmed.id);
  assert.deepEqual(JSON.parse(event.revision).anchors, [{
    id: 'maintenance-fixture:context-moving-reminder', phrase: '新居收拾妥当后',
    condition: '家具全部拆箱并把钥匙交给房东',
  }]);
  assert.deepEqual(contents(lab), before);
});

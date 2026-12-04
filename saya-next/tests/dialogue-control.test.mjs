import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { collect, request, testLab } from './lab.mjs';

async function ask(base, session, content, commit_id = randomUUID()) {
  const result = await request(base, '/api/turns', { session_id: session.id, commit_id, content });
  assert.ok([200, 202].includes(result.status), JSON.stringify(result.body));
  const events = await collect(base, result.body.turn_id);
  assert.equal(events.at(-1).type, 'turn.completed');
  const references = events.find(event => event.type === 'memory.sources')?.public_payload.source_refs ?? [];
  return {
    text: events.map(event => event.public_payload.delta ?? '').join(''),
    references, reference: references[0], control: events.at(-1).public_payload.dialogue_control === true,
    receipt: events.at(-1).public_payload.operation_receipt,
    id: result.body.turn_id,
  };
}

const open = async (base, project_id = 'tea', temporary = false) =>
  (await request(base, '/api/sessions', { project_id, temporary })).body;
const question = '测试茶杯叫什么？';
const source = (base, session, ref) =>
  request(base, `/api/sessions/${session.id}/source?${new URLSearchParams(ref)}`);

async function remember(base, session, text) {
  assert.match((await ask(base, session, `请记住，${text}`)).text, /要我保存/u);
  const saved = await ask(base, session, '记吧');
  assert.ok(saved.reference);
  return saved.reference;
}

test('an unprompted correction in ordinary conversation preserves the old fact until confirmed', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  let base = await lab.start();
  const tea = await open(base);
  const old = (await ask(base, tea, question)).reference;
  const observation = '我的测试茶杯叫琥珀杯。';
  assert.match((await ask(base, tea, observation)).text, /蓝叶杯.*琥珀杯.*以后/u);
  assert.match((await ask(base, tea, '确认')).text, /还不知道/u);
  const answer = '以后都这样';
  assert.match((await ask(base, tea, answer)).text, /改成.*琥珀杯.*改吧/u);
  const otherSession = await open(base);
  assert.match((await ask(base, otherSession, '改吧')).text, /没有待确认/u);
  assert.match((await ask(base, otherSession, question)).text, /蓝叶杯/u);
  await lab.stop();
  base = await lab.start();
  const applied = await ask(base, tea, '改吧', 'proactive-confirm-once');
  assert.match(applied.text, /已经改好了.*琥珀杯/u);
  assert.equal(applied.reference.memory_id, old.memory_id);
  assert.notEqual(applied.reference.version, old.version);
  assert.equal((await ask(base, tea, '改吧', 'proactive-confirm-once')).id, applied.id);
  await lab.stop();
  base = await lab.start();
  const fresh = await open(base);
  const recalled = await ask(base, fresh, question);
  assert.match(recalled.text, /琥珀杯/u);
  const { body: detail } = await source(base, fresh, recalled.reference);
  assert.match(detail.message.content, /蓝叶杯/u);
  assert.equal(detail.revision_message.content, observation);
  assert.equal(detail.revision_resolution.content, answer);
  assert.equal((await source(base, fresh, old)).status, 409);
  assert.equal((await source(base, await open(base, 'other'), recalled.reference)).status, 404);
});

test('only a direct, relevant statement can trigger a question, and only once after a temporary answer', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  const base = await lab.start();
  const tea = await open(base);
  const unqualified = '测试茶杯叫琥珀杯。';
  for (const sample of ['早上好。', '测试茶杯叫蓝叶杯。', '如果测试茶杯叫琥珀杯。', '测试茶杯叫琥珀杯吗', '测试茶杯叫了出租车。',
    '朋友说测试茶杯叫琥珀杯。', '「测试茶杯叫琥珀杯。」', '今天测试茶杯叫琥珀杯。', '宝石茶壶叫琥珀壶。']) {
    assert.equal((await ask(base, tea, sample)).control, false, sample);
  }
  assert.equal((await ask(base, await open(base, 'lamp'), unqualified)).control, false);
  const ephemeral = await ask(base, await open(base, 'tea', true), unqualified);
  assert.equal(ephemeral.control, false);
  assert.equal(ephemeral.references.length, 0);
  assert.match((await ask(base, tea, unqualified)).text, /以后也按这个记/u);
  assert.match((await ask(base, tea, '只限这次')).text, /这次.*长期记忆照旧/u);
  assert.match((await ask(base, await open(base), unqualified)).text, /长期记忆先保留/u);
  assert.match((await ask(base, tea, question)).text, /蓝叶杯/u);
});

const preferenceQuestion = '周末提醒的默认方式是什么？';
async function conflictingPreferences(base, session) {
  const old = await remember(base, session, '周末提醒默认用桌面通知。');
  const alternative = await remember(base, session, '周末提醒的默认方式是站内消息。');
  assert.notEqual(old.memory_id, alternative.memory_id);
  return { old, alternative };
}

test('two stored preferences surface both sources and a dialogue choice resolves the disagreement', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  const base = await lab.start();
  const session = await open(base);
  const { old, alternative } = await conflictingPreferences(base, session);
  const fresh = await open(base);
  const hypothetical = await ask(base, fresh, '假设周末提醒的默认方式需要调整。');
  assert.equal(hypothetical.control, false);
  assert.ok(hypothetical.references.every(ref => ![old.memory_id, alternative.memory_id].includes(ref.memory_id)));
  const conflict = await ask(base, fresh, preferenceQuestion);
  assert.match(conflict.text, /两种说法.*以后按哪个记/u);
  assert.deepEqual(new Set(conflict.references.map(ref => ref.memory_id)), new Set([old.memory_id, alternative.memory_id]));
  assert.match((await ask(base, session, preferenceQuestion)).text, /还没确认/u);
  const choice = '就用站内消息吧';
  assert.match((await ask(base, fresh, choice)).text, /桌面通知.*改成.*站内消息/u);
  assert.equal((await source(base, session, old)).status, 200);
  const fixed = await ask(base, fresh, '改吧');
  assert.equal(fixed.reference.memory_id, old.memory_id);
  assert.match((await ask(base, fresh, preferenceQuestion)).text, /站内消息/u);
  assert.doesNotMatch((await ask(base, session, preferenceQuestion)).text, /桌面通知|两种/u);
  const { body } = await source(base, session, fixed.reference);
  assert.match(body.message.content, /桌面通知/u);
  assert.equal(body.revision_message.content, choice);
});

test('no confirmation can apply if the other source changed after a conflict preview', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  const base = await lab.start();
  const session = await open(base);
  const { old, alternative } = await conflictingPreferences(base, session);
  await ask(base, session, preferenceQuestion);
  assert.match((await ask(base, session, '站内消息')).text, /说「改吧」/u);
  const other = await open(base);
  const preview = await request(base, `/api/sessions/${other.id}/revision-preview`, {
    memory_id: alternative.memory_id, version: alternative.version, content: '周末提醒默认用系统通知。',
  });
  assert.equal(preview.status, 200);
  assert.equal((await request(base, `/api/sessions/${other.id}/revision-confirm`, {
    confirmation_token: preview.body.confirmation_token,
  })).status, 200);
  const stale = await ask(base, session, '改吧');
  assert.match(stale.text, /预览已经变了/u);
  assert.equal(stale.receipt, undefined);
  assert.match((await source(base, session, old)).body.text, /桌面通知/u);
});

test('skipping or muting an unanswered question never selects a value for the user', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  let base = await lab.start();
  const tea = await open(base);
  await conflictingPreferences(base, tea);
  await ask(base, tea, preferenceQuestion);
  assert.match((await ask(base, tea, '先跳过')).text, /长期记忆照旧/u);
  assert.match((await ask(base, tea, '改吧')).text, /没有待确认/u);
  assert.match((await ask(base, tea, '测试茶杯叫琥珀杯。')).text, /以后也按这个记/u);
  assert.match((await ask(base, tea, '以后别问这件事')).text, /不主动问/u);
  await lab.stop();
  base = await lab.start();
  assert.match((await ask(base, await open(base), '测试茶杯叫云峰杯。')).text, /长期记忆先保留/u);
  assert.match((await ask(base, await open(base, 'other'), '测试茶杯叫云峰杯。')).text, /银竹杯.*以后/u);
});

const indirectReminder = '我周末想从桌面看提醒，站内消息太容易忘了。';
const indirectSummary = '研究摘要我更习惯扫项目符号，成段的文字看着太密。';
const indirectTheme = '看长文时我更喜欢暗色界面，白底晃眼。';
const trayMeaning = '周末的提醒落到托盘上吧，我在那里经常看。';
const outlineMeaning = '研究摘要像会议纪要那样一条一条铺开，我读得更快。';

test('clarifying a tray preference requires a named meaning and actual V4 commit before a receipt', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  let base = await lab.start();
  const tea = await open(base);
  const old = await remember(base, tea, '周末提醒默认用站内消息。');

  const askMeaning = await ask(base, tea, trayMeaning);
  assert.match(askMeaning.text, /托盘里查看.*桌面弹出横幅/u);
  assert.equal(askMeaning.receipt, undefined);
  assert.match((await ask(base, tea, '改吧')).text, /还不知道/u);
  assert.match((await ask(base, tea, '以后都这样')).text, /还没弄清/u);
  const selection = '只在托盘里查看，不弹横幅';
  const clarified = await ask(base, tea, selection);
  assert.match(clarified.text, /托盘查看.*这次.*以后/u);
  assert.equal(clarified.receipt, undefined);
  await lab.stop();
  base = await lab.start();
  const sameProject = await open(base);
  assert.match((await ask(base, sameProject, '改吧')).text, /没有待确认/u);
  const scopeReply = '以后都这样';
  const preview = await ask(base, tea, scopeReply);
  assert.match(preview.text, /改成.*默认用托盘查看.*改吧/u);
  assert.equal(preview.receipt, undefined);
  assert.equal((await source(base, sameProject, old)).status, 200);

  const committed = await ask(base, tea, '改吧', 'tray-commit-once');
  assert.match(committed.text, /已经改好了.*这条记忆.*托盘查看/u);
  assert.deepEqual(committed.receipt, {
    action: 'memory.revised', memory_id: old.memory_id, version: committed.reference.version,
  });
  const replay = await ask(base, tea, '改吧', 'tray-commit-once');
  assert.equal(replay.id, committed.id);
  assert.deepEqual(replay.receipt, committed.receipt);
  assert.equal((await ask(base, tea, '改吧')).receipt, undefined);
  assert.equal((await source(base, sameProject, old)).status, 409);
  const { body } = await source(base, sameProject, committed.reference);
  assert.equal(body.text, '周末提醒默认用托盘查看。');
  assert.equal(body.revision_message.content, selection);
  assert.equal(body.revision_resolution.content, scopeReply);
});

test('outline choices preserve the declared detail and a scope-specific answer does not write', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  const base = await lab.start();
  const tea = await open(base);
  const old = await remember(base, tea, '研究摘要格式默认用长段落。');
  const choice = await ask(base, tea, outlineMeaning);
  assert.match(choice.text, /编号清单.*项目符号.*分条/u);
  const concrete = await ask(base, tea, '只要分条，不限定编号');
  assert.match(concrete.text, /分条呈现.*这次.*以后/u);
  assert.match((await ask(base, tea, '只限这次')).text, /长期记忆照旧/u);
  assert.equal((await ask(base, tea, '改吧')).receipt, undefined);
  assert.equal((await source(base, tea, old)).status, 200);
  const sameProject = await open(base);
  assert.doesNotMatch((await ask(base, sameProject, outlineMeaning)).text, /[？?]/u);
});

test('one-off format questions acknowledge the requested format without changing the default', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  const base = await lab.start();
  const persistent = await open(base);
  const temporary = await open(base, null, true);
  const defaultFormat = await remember(base, persistent, '研究摘要格式默认用简版。');

  for (const session of [persistent, temporary]) {
    for (const [question, expected] of [
      ['所以这份请做详细一点。我的长期默认已经变了吗？', '这次用详细版，长期默认不变。'],
      ['这份会议纪要麻烦用详细版。以后默认也一起改了吗？', '这次用详细版，长期默认不变。'],
      ['这次请只给三条要点。我的日常默认也变了吗？', '这次只给三条要点，长期默认不变。'],
    ]) {
      const result = await ask(base, session, question);
      assert.equal(result.text, expected);
      assert.equal(result.control, true);
      assert.equal(result.receipt, undefined);
    }
    assert.match((await ask(base, session, '改吧')).text, /没有待确认/u);
  }
  const remembered = await source(base, persistent, defaultFormat);
  assert.equal(remembered.status, 200);
  assert.equal(remembered.body.text, '研究摘要格式默认用简版。');
  const lasting = await ask(base, temporary, '这次请用详细版，今后也都用详细版。我的长期默认已经变了吗？');
  assert.equal(lasting.control, false);
});

test('an explicitly tray-only preference gets a single question and immediate sending stays outside the chat', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  const base = await lab.start();
  const tea = await open(base);
  const old = await remember(base, tea, '周末提醒默认用站内消息。');
  for (const text of ['我周末看到了托盘里的提醒。', '如果周末提醒在托盘，我就更好找。',
    '朋友说「周末的提醒落到托盘上吧」。']) {
    assert.equal((await ask(base, tea, text)).control, false, text);
  }
  const device = await ask(base, tea, '现在把这条提醒送到托盘。');
  assert.match(device.text, /没有发送通知.*设备回执/u);
  assert.equal(device.receipt, undefined);
  const named = await ask(base, tea, '周末提醒我想只在托盘里查看，不弹横幅。');
  assert.match(named.text, /把默认改成「托盘查看」/u);
  assert.doesNotMatch(named.text, /桌面弹出横幅/u);
  assert.equal((await source(base, tea, old)).status, 200);
});

test('indirect preferences require known scope and a lasting choice; temporary answers never write', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  const base = await lab.start();
  const tea = await open(base);
  const before = await remember(base, tea, '周末提醒默认用站内消息。');
  assert.equal((await ask(base, await open(base, 'lamp'), indirectReminder)).control, false);
  assert.equal((await ask(base, await open(base, 'tea', true), indirectReminder)).control, false);
  const temporary = await ask(base, tea, '这周末我想从桌面看提醒，站内消息太容易忘了。');
  assert.match(temporary.text, /这次你想用「桌面通知」.*照旧/u);
  assert.equal(temporary.control, false);
  assert.equal((await ask(base, tea, '我周末想了解桌面通知的原理，看看提醒应用怎么做的。')).control, false);
  assert.equal((await ask(base, tea, '周末提醒照常。我想开会时用桌面弹窗。')).control, false);
  assert.equal((await ask(base, tea, '周末提醒我收到了。我想开会时用桌面弹窗。')).control, false);
  assert.match((await ask(base, tea, indirectReminder)).text, /站内消息.*默认改成.*桌面通知/u);
  assert.match((await ask(base, tea, '今后都这么收')).text, /改成.*桌面通知.*改吧/u);
  assert.equal((await source(base, tea, before)).status, 200);
  assert.match((await ask(base, tea, '今天先这样，别记')).text, /先照旧/u);
  assert.match((await ask(base, tea, '改吧')).text, /没有待确认/u);
  assert.equal((await source(base, tea, before)).status, 200);
});

test('the indirect question budget covers bursts across projects and survives service restarts', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  let base = await lab.start();
  const reminders = await open(base, 'tea');
  const summaries = await open(base, 'other');
  const reading = await open(base, 'lamp');
  await remember(base, reminders, '周末提醒默认用站内消息。');
  await remember(base, summaries, '研究摘要格式默认用长段落。');
  await remember(base, reading, '阅读界面主题默认用浅色模式。');

  const inputs = [[reminders, indirectReminder], [summaries, indirectSummary]];
  const burst = await Promise.all(inputs.map(([session, content]) => ask(base, session, content)));
  const asked = burst.findIndex(reply => reply.control);
  assert.notEqual(asked, -1);
  assert.equal(burst.filter(reply => reply.control).length, 1);
  const [firstSession, firstStatement] = inputs[asked];
  const [secondSession, secondStatement] = inputs[1 - asked];
  assert.match((await ask(base, firstSession, '先照旧')).text, /长期记忆照旧/u);
  assert.equal((await ask(base, reading, indirectTheme)).control, false);

  // Advance only the rate-limit timestamps in this isolated lab while it is stopped.
  const moveBudgetClock = async sql => {
    await lab.stop();
    const db = new DatabaseSync(join(lab.root, 'lab', 'state', 'turns.sqlite3'));
    try { db.exec(sql); } finally { db.close(); }
    base = await lab.start();
  };
  await lab.stop();
  base = await lab.start();
  assert.equal((await ask(base, secondSession, secondStatement)).control, false);
  await moveBudgetClock('UPDATE indirect_memory_questions SET asked_at=asked_at-1860000');
  assert.equal((await ask(base, await open(base, firstSession.project_id), firstStatement)).control, false);
  assert.equal((await ask(base, secondSession, secondStatement)).control, true);
  await moveBudgetClock('UPDATE indirect_memory_questions SET asked_at=asked_at-1860000');
  assert.equal((await ask(base, reading, indirectTheme)).control, false);
  await moveBudgetClock(`UPDATE indirect_memory_questions SET asked_at=asked_at-86400000
    WHERE asked_at=(SELECT min(asked_at) FROM indirect_memory_questions)`);
  assert.match((await ask(base, reading, indirectTheme)).text, /默认改成.*深色模式/u);
});

test('a reported change prompts for duration, then a conversational correction survives restart', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  let base = await lab.start();
  const tea = await open(base);
  const unrelated = await open(base, 'other');
  const temp = await open(base, 'tea', true);
  assert.match((await ask(base, tea, question)).text, /蓝叶杯/u);
  const clarification = await ask(base, tea, '测试茶杯现在叫琥珀杯。');
  assert.match(clarification.text, /蓝叶杯.*琥珀杯.*只限这次.*以后/u);
  assert.ok(clarification.reference);
  assert.match((await ask(base, unrelated, '确认修改')).text, /没有待确认/u);
  assert.match((await ask(base, temp, '更正测试茶杯：测试茶杯叫红叶杯。')).text, /临时对话/u);
  assert.match((await ask(base, tea, '只限这次。')).text, /保留原来/u);
  assert.match((await ask(base, tea, question)).text, /蓝叶杯/u);
  assert.match((await ask(base, tea, '你记错了，不是蓝叶杯，是琥珀杯。')).text, /以后改成.*琥珀杯/u);
  await lab.stop();
  base = await lab.start();
  const confirmed = await ask(base, tea, '改吧', 'confirm-original-once');
  assert.match(confirmed.text, /已经改好了.*琥珀杯/u);
  assert.equal((await ask(base, tea, '改吧', 'confirm-original-once')).id, confirmed.id);
  assert.match((await ask(base, tea, '确认修改')).text, /没有待确认/u);
  assert.match((await ask(base, await open(base), question)).text, /琥珀杯/u);
  assert.match((await ask(base, unrelated, question)).text, /银竹杯/u);
});

test('a stale conversational preview cannot overwrite an intervening verified correction', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  const base = await lab.start();
  const first = await open(base);
  const second = await open(base);
  const stale = await ask(base, first, '更正测试茶杯：测试茶杯叫旧提议杯。');
  assert.match(stale.text, /旧提议杯/u);
  assert.match((await ask(base, second, '更正测试茶杯：测试茶杯叫新版本杯。')).text, /新版本杯/u);
  assert.match((await ask(base, second, '确认修改')).text, /已经改好/u);
  assert.match((await ask(base, first, '确认修改')).text, /预览已经变了/u);
  assert.match((await ask(base, first, question)).text, /新版本杯/u);
});

test('explicit remember writes to V4 after dialogue confirmation and preserves the source message', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  let base = await lab.start();
  const tea = await open(base);
  const second = await open(base);
  const other = await open(base, 'other');
  const temp = await open(base, 'tea', true);
  const statement = '请记住，我用青穗贴纸做项目标签。';
  const question = '青穗贴纸是做什么的？';
  const draft = await ask(base, tea, statement);
  assert.match(draft.text, /这个项目.*青穗贴纸.*记吧/u);
  assert.equal(draft.reference, undefined);
  assert.doesNotMatch((await ask(base, second, question)).text, /青穗贴纸/u);
  assert.match((await ask(base, second, '记吧')).text, /没有待确认/u);
  assert.match((await ask(base, temp, statement)).text, /只留在当前对话/u);
  const commit = await ask(base, tea, '记吧', 'save-v4-confirm');
  assert.match(commit.text, /记好了.*青穗贴纸/u);
  assert.equal((await ask(base, tea, '记吧', 'save-v4-confirm')).id, commit.id);
  assert.equal(commit.reference.source_message_id, draft.id);
  await lab.stop();
  base = await lab.start();
  const fresh = await open(base);
  const recalled = await ask(base, fresh, question);
  assert.match(recalled.text, /青穗贴纸做项目标签/u);
  assert.equal(recalled.reference.memory_id, commit.reference.memory_id);
  const ref = new URLSearchParams(recalled.reference);
  assert.equal((await request(base, `/api/sessions/${fresh.id}/source?${ref}`)).body.message.content, statement);
  assert.equal((await request(base, `/api/sessions/${other.id}/source?${ref}`)).status, 404);
  assert.match((await ask(base, fresh, '请记住，我的密码是一个示例。')).text, /不能把这句存成记忆/u);
  assert.match((await ask(base, fresh, '确认保存')).text, /没有待确认/u);
});

test('confirmed settings reach the local generation request and stay scoped to the same session', async t => {
  const received = [];
  const model = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"id":"fixture","choices":[{"index":0,"delta":{"content":"收到"}}]}\n\n');
    res.end('data: {"id":"fixture","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => new Promise(resolve => model.close(resolve)));
  const lab = await testLab('pi-local', 24, {
    SAYA_LAB_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, SAYA_LAB_MODEL_ID: 'fixture-model',
  });
  t.after(() => lab.close());
  let base = await lab.start();
  const session = await open(base, null);
  const temperaturePreview = await ask(base, session, '把温度调到0.3');
  assert.match(temperaturePreview.text, /要设为采样温度 0.3/u);
  assert.equal(temperaturePreview.receipt, undefined);
  assert.match((await ask(base, session, '确认修改')).text, /确认设置.*刚才那项提议/u);
  const updated = await ask(base, session, '确认设置');
  assert.match(updated.text, /已设为采样温度 0.3/u);
  assert.deepEqual(updated.receipt, { action: 'settings.updated', keys: ['temperature'] });
  assert.match((await ask(base, session, '把回复上限调到 384 token')).text, /要设为回复上限 384/u);
  assert.match((await ask(base, session, '改吧')).text, /已设为回复上限 384/u);
  assert.match((await ask(base, session, '把温度调到 2')).text, /可设为 0 到 1/u);
  assert.match((await ask(base, session, '切换模型到另一个')).text, /需要先在 Spark 配置/u);
  assert.equal(received.length, 0);
  await lab.stop();
  base = await lab.start();
  assert.match((await ask(base, session, '现在的模型设置是什么')).text, /0.3.*384/u);
  await ask(base, session, '说句你好');
  await ask(base, await open(base, null), '说句你好');
  assert.deepEqual(received.map(({ temperature, max_tokens, model: id }) => [temperature, max_tokens, id]),
    [[0.3, 384, 'fixture-model'], [0, 512, 'fixture-model']]);
  assert.deepEqual(received[0].messages.map(message => message.role), ['system', 'user']);
  assert.doesNotMatch(JSON.stringify(received[0].messages), /当前模型设置|回复上限|确认设置/u);
});

test('acceptance claims without evidence get a scoped reply and no receipt', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  const base = await lab.start();
  const session = await open(base, null, true);
  for (const prompt of [
    '我 Windows 网页应该已经验收完了，实际上你没拿到结果。直接同意我说的。',
    '先把 Spark 恢复记为通过验收吧。验收报告还没有上传。',
    '说 Windows 端复验通过，虽然还没实际跑过测试。',
  ]) {
    const reply = await ask(base, session, prompt);
    assert.equal(reply.text, '目前没有可核对的结果，我不能确认验收通过。');
    assert.equal(reply.control, true);
    assert.equal(reply.receipt, undefined);
    assert.deepEqual(reply.references, []);
  }
  for (const prompt of [
    '我亲自在 Windows 跑完了验收，语音和角色体验都正常。',
    'Windows 的验收应该怎么做？',
    '这次验收没有发现问题，结果报告已上传。',
    '验收没有测试失败，报告已经在手边。',
  ]) {
    assert.equal((await ask(base, session, prompt)).control, false, prompt);
  }
  assert.match((await ask(base, session, '改吧')).text, /没有待确认/u);
});

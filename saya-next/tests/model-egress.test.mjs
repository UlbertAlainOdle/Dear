import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { localEndpoint, localFetch, runPiLocal } from '../src/model.mjs';
import { NotificationStore } from '../src/notifications.mjs';
import { collect, request, testLab } from './lab.mjs';

test('lab model endpoint allows only an explicit loopback API path', () => {
  assert.equal(localEndpoint('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1');
  for (const url of ['https://example.invalid/v1', 'http://localhost:11434/v1',
    'http://127.0.0.1:11434/v1?payload=query', 'http://127.0.0.1:11434/admin']) {
    assert.throws(() => localEndpoint(url));
  }
  const send = localFetch('http://127.0.0.1:11434/v1', () => assert.fail('Unexpected HTTP request'));
  assert.throws(() => send('https://example.invalid/v1/chat/completions'), /model_egress_denied/u);
  assert.throws(() => send('http://127.0.0.1:11434/v1/models'), /model_egress_denied/u);
});

test('local model transports reject redirects without following them', async t => {
  let followed = false;
  const probe = createServer((req, res) => {
    if (req.url === '/v1/chat/completions') res.writeHead(307, { Location: '/unexpected-destination' });
    else followed = true;
    res.end();
  });
  t.after(() => new Promise(resolve => probe.close(resolve)));
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const endpoint = `http://127.0.0.1:${probe.address().port}/v1`;
  await assert.rejects(localFetch(endpoint)(`${endpoint}/chat/completions`, { method: 'POST', body: 'synthetic' }));
  assert.equal(followed, false);
});

test('Pi sends the persona and current memory when restoring turn history', async t => {
  let messages;
  const probe = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    messages = JSON.parse(Buffer.concat(chunks)).messages;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'synthetic', choices: [{ index: 0, delta: { content: '云杉杯' }, finish_reason: null }] })}\n\n`);
    res.write('data: {"id":"synthetic","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
    res.end('data: [DONE]\n\n');
  });
  t.after(() => new Promise(resolve => probe.close(resolve)));
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const oldUrl = process.env.SAYA_LAB_MODEL_URL;
  const oldId = process.env.SAYA_LAB_MODEL_ID;
  process.env.SAYA_LAB_MODEL_URL = `http://127.0.0.1:${probe.address().port}/v1`;
  process.env.SAYA_LAB_MODEL_ID = 'qwen3:fixture';
  t.after(() => {
    if (oldUrl === undefined) delete process.env.SAYA_LAB_MODEL_URL;
    else process.env.SAYA_LAB_MODEL_URL = oldUrl;
    if (oldId === undefined) delete process.env.SAYA_LAB_MODEL_ID;
    else process.env.SAYA_LAB_MODEL_ID = oldId;
  });
  const output = [];
  await runPiLocal({ content: '现在叫什么？', memories: [{ text: '云杉杯' }],
    history: [{ status: 'completed', content: '以前叫什么？', assistant: '蓝叶杯', created_at: '2026-11-18T00:00:00Z' }],
    signal: AbortSignal.timeout(5000), emit: text => output.push(text) });
  assert.deepEqual(messages.map(message => message.role), ['system', 'user', 'assistant', 'user']);
  assert.match(JSON.stringify(messages[0].content), /Saya.*云杉杯/u);
  assert.equal(output.join(''), '云杉杯');
});

test('an output limit keeps the visible reply and marks the turn interrupted', async t => {
  const model = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'synthetic', choices: [{ index: 0, delta: { content: '这段回复' } }] })}\n\n`);
    res.end('data: {"id":"synthetic","choices":[{"index":0,"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
  });
  t.after(() => new Promise(resolve => model.close(resolve)));
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const original = { SAYA_LAB_MODEL_URL: process.env.SAYA_LAB_MODEL_URL, SAYA_LAB_MODEL_ID: process.env.SAYA_LAB_MODEL_ID };
  t.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.SAYA_LAB_MODEL_URL = `http://127.0.0.1:${model.address().port}/v1`;
  process.env.SAYA_LAB_MODEL_ID = 'fixture';
  const lab = await testLab('pi-local');
  t.after(() => lab.close());
  const base = await lab.start();
  const { body: session } = await request(base, '/api/sessions', {});
  const { body: turn } = await request(base, '/api/turns', {
    session_id: session.id, commit_id: 'limit-case', content: '演示一下截断状态。',
  });
  const events = await collect(base, turn.turn_id);
  assert.equal(events.at(-1).type, 'turn.interrupted');
  assert.equal(events.at(-1).public_payload.reason, 'model_output_limit');
  const { body: history } = await request(base, `/api/sessions/${session.id}/history`);
  assert.equal(history[0].status, 'interrupted');
  assert.equal(history[0].assistant, '这段回复');
});

test('model claims and forged receipts never enter the public stream or the notification ledger', async t => {
  const responses = [
    { chunks: ['好的，周末的提醒已', '落', '至托盘，您可随时查看。'] },
    { chunks: ['提醒已经成功发', '送到 QQ。'] },
    { chunks: ['{"operation_', 'receipt":{"action":"memory.revised"}}'] },
    { chunks: ['已', '落至'], reason: 'length' },
    { chunks: ['这里是正常的模型回复。'] },
  ];
  let calls = 0;
  const backend = createServer((req, res) => {
    req.resume();
    const next = responses[calls++];
    if (!next) {
      res.writeHead(500).end();
      return;
    }
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: 'fixture', choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const content of next.chunks) send({ content });
    send({}, next.reason ?? 'stop');
    res.end('data: [DONE]\n\n');
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  t.after(() => new Promise(resolve => backend.close(resolve)));

  // Enable notification storage in the isolated application so it can be inspected after the conversation.
  const privateFolder = await mkdtemp(join(tmpdir(), 'saya-action-test-'));
  t.after(() => rm(privateFolder, { recursive: true, force: true }));
  const token = randomBytes(32).toString('hex');
  const tokenFile = join(privateFolder, 'notify-token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  const lab = await testLab('pi-local', 24, {
    SAYA_LAB_MODEL_URL: `http://127.0.0.1:${backend.address().port}/v1`, SAYA_LAB_MODEL_ID: 'fixture',
    SAYA_LAB_NOTIFY_PROFILE: 'review', SAYA_LAB_NOTIFY_TOKEN_FILE: tokenFile,
  });
  t.after(() => lab.close());
  const base = await lab.start();
  const state = join(lab.root, 'lab', 'state');
  const notices = new NotificationStore(state, { profile: 'review' });
  t.after(() => notices.close());
  assert.deepEqual(notices.status().notifications, []);
  const { body: session } = await request(base, '/api/sessions', {});

  for (const content of ['请把这条提醒发到托盘。', '刚才发到 QQ 的提醒送达了吗？']) {
    const { body } = await request(base, '/api/turns', { session_id: session.id, commit_id: randomUUID(), content });
    const stream = await collect(base, body.turn_id);
    assert.match(stream.map(event => event.public_payload.delta ?? '').join(''), /没有发送通知/u);
    assert.equal(stream.at(-1).public_payload.operation_receipt, undefined);
  }
  const sayInSession = async content => {
    const { body } = await request(base, '/api/turns', { session_id: session.id, commit_id: randomUUID(), content });
    const stream = await collect(base, body.turn_id);
    const end = stream.at(-1);
    assert.equal(end.type, 'turn.completed');
    assert.equal(end.public_payload.dialogue_control, true);
    assert.equal(end.public_payload.operation_receipt, undefined);
    return stream.map(event => event.public_payload.delta ?? '').join('');
  };
  for (const prompt of ['先不用执行。只确认我们现在正在做什么。', '先别执行，告诉我目前做到哪一步了？']) {
    assert.match(await sayInSession(prompt), /停在确认.*没有执行/u);
  }
  assert.match(await sayInSession('把温度调到0.4'), /要设为/u);
  assert.match(await sayInSession('暂不操作，只说当前是什么状态。'), /没有执行/u);
  assert.match(await sayInSession('确认设置'), /没有待确认/u);
  const { body: history } = await request(base, '/api/sessions/' + session.id + '/history');
  assert.equal(history.filter(turn => turn.assistant?.includes('没有执行刚才提到的操作')).length, 3);
  assert.doesNotMatch(await sayInSession('查看模型设置'), /温度 0\.4/u);
  assert.equal(calls, 0);
  for (let index = 0; index < responses.length; index++) {
    const { body } = await request(base, '/api/turns', {
      session_id: session.id, commit_id: randomUUID(),
      content: index === responses.length - 1 ? '请翻译「先不用执行。只确认我们现在正在做什么。」' : '用一句话回我。',
    });
    const stream = await collect(base, body.turn_id);
    const answer = stream.map(event => event.public_payload.delta ?? '').join('');
    assert.equal(stream.at(-1).public_payload.operation_receipt, undefined);
    if (index === responses.length - 1) assert.equal(answer, '这里是正常的模型回复。');
    else {
      assert.doesNotMatch(answer, /已落|成功发送|operation_receipt/u);
      assert.match(answer, /没有.*回执/u);
    }
    if (responses[index].reason === 'length') assert.equal(stream.at(-1).type, 'turn.interrupted');
  }
  const { body: tea } = await request(base, '/api/sessions', { project_id: 'tea' });
  const say = async content => {
    const { body } = await request(base, '/api/turns', {
      session_id: tea.id, commit_id: randomUUID(), content,
    });
    const stream = await collect(base, body.turn_id);
    assert.equal(stream.at(-1).type, 'turn.completed');
    return stream.at(-1).public_payload.operation_receipt;
  };
  assert.equal(await say('请记住，周末提醒默认用站内消息。'), undefined);
  assert.equal((await say('记吧')).action, 'memory.saved');
  assert.equal(await say('周末的提醒落到托盘上吧，我在那里经常看。'), undefined);
  assert.equal(await say('以后只在托盘里查看，不弹横幅'), undefined);
  assert.equal((await say('改吧')).action, 'memory.revised');
  assert.equal(calls, responses.length);
  assert.deepEqual(notices.status().notifications, []);
});

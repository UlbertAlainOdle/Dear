import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Ajv from 'ajv';
import { collect, events, request, testLab } from './lab.mjs';

const question = '还记得测试茶杯叫什么吗？';
const ajv = new Ajv();
const schema = name => ajv.compile(JSON.parse(readFileSync(new URL(`../contracts/schemas/${name}.json`, import.meta.url))));
const validateEvent = schema('event');
const validateSource = schema('memory');
const submit = (base, session, commit, content = question) => request(base, '/api/turns', {
  session_id: session.id, commit_id: commit, content,
});
const textOf = stream => stream.filter(event => event.type === 'assistant.message.delta')
  .map(event => event.public_payload.delta).join('');
const sourceOf = stream => stream.find(event => event.type === 'memory.sources')?.public_payload.source_refs[0];

for (const adapter of ['stub', 'pi-faux']) {
  test(`${adapter}: streaming, cursor replay, idempotent submit and scoped source`, async t => {
    const lab = await testLab(adapter);
    t.after(() => lab.close());
    const base = await lab.start();
    const { body: session } = await request(base, '/api/sessions', { project_id: 'tea' });
    const [first, duplicate] = await Promise.all([submit(base, session, 'test-repeat'), submit(base, session, 'test-repeat')]);
    assert.deepEqual([first.status, duplicate.status].sort(), [200, 202]);
    const id = first.body.turn_id;
    assert.equal(duplicate.body.turn_id, id);
    assert.equal((await submit(base, session, 'test-repeat', '另一条不同的消息')).body.error, 'commit_conflict');
    assert.equal((await request(base, '/api/turns', {
      session_id: session.id, commit_id: 'test-repeat', content: question, project_id: 'other',
    })).body.error, 'session_scope_conflict');
    const prefix = [];
    for await (const event of events(base, id)) {
      prefix.push(event);
      if (event.type === 'assistant.message.delta') break;
    }
    const suffix = await collect(base, id, prefix.at(-1).sequence);
    const stream = [...prefix, ...suffix];
    assert.ok(stream.every(validateEvent));
    assert.deepEqual(stream, await collect(base, id));
    assert.deepEqual(stream.map(event => event.sequence), stream.map((_, i) => i));
    assert.equal(stream.at(-1).type, 'turn.completed');
    assert.ok(stream.filter(event => event.type === 'assistant.message.delta').length > 1);
    assert.match(textOf(stream), /蓝叶杯/u);
    assert.doesNotMatch(textOf(stream), /银竹杯/u);
    const ref = sourceOf(stream);
    assert.ok(validateSource(ref));
    const query = new URLSearchParams({ memory_id: ref.memory_id, version: ref.version });
    const source = await request(base, `/api/sessions/${session.id}/source?${query}`);
    assert.equal(source.status, 200);
    assert.match(source.body.message.content, /请记住.*蓝叶杯/u);
    const { body: other } = await request(base, '/api/sessions', { project_id: 'other' });
    assert.equal((await request(base, `/api/sessions/${other.id}/source?${query}`)).status, 404);
    const history = (await request(base, `/api/sessions/${session.id}/history`)).body;
    assert.equal(history.length, 1);
    assert.deepEqual(history[0].source_refs, [ref]);
  });
}

test('Pi: cancel seals one terminal event and keeps the recorded prefix', async t => {
  const lab = await testLab();
  t.after(() => lab.close());
  const base = await lab.start();
  const { body: session } = await request(base, '/api/sessions', { project_id: 'tea' });
  const { body: first } = await submit(base, session, 'test-cancel');
  let sawDelta = false;
  for await (const event of events(base, first.turn_id)) {
    if (event.type !== 'assistant.message.delta') continue;
    sawDelta = true;
    const cancelled = await request(base, `/api/turns/${first.turn_id}/cancel`, {});
    assert.equal(cancelled.body.status, 'cancelled');
    break;
  }
  assert.ok(sawDelta);
  const stream = await collect(base, first.turn_id);
  assert.equal(stream.at(-1).public_payload.reason, 'cancelled');
  assert.equal(stream.filter(event => /^turn\.(?:completed|failed|interrupted)$/u.test(event.type)).length, 1);
  assert.match(textOf(stream), /我/u);
});

test('restart: a killed Pi turn is interrupted and never replayed', async t => {
  const lab = await testLab();
  t.after(() => lab.close());
  let base = await lab.start();
  const { body: session } = await request(base, '/api/sessions', { project_id: 'tea' });
  const { body: turn } = await submit(base, session, 'test-sigkill');
  let cursor;
  for await (const event of events(base, turn.turn_id)) {
    if (event.type !== 'assistant.message.delta') continue;
    cursor = event.sequence;
    break;
  }
  assert.notEqual(cursor, undefined);
  await lab.stop('SIGKILL');
  base = await lab.start();
  const replay = await submit(base, session, 'test-sigkill');
  assert.equal(replay.status, 200);
  assert.equal(replay.body.status, 'interrupted');
  assert.equal(replay.body.turn_id, turn.turn_id);
  const recovered = await collect(base, turn.turn_id, cursor);
  assert.equal(recovered.at(-1).type, 'turn.interrupted');
  assert.equal(recovered.at(-1).public_payload.reason, 'process_restart');
  const history = (await request(base, `/api/sessions/${session.id}/history`)).body;
  assert.equal(history.length, 1);
  assert.equal(history[0].status, 'interrupted');
  assert.ok(history[0].assistant.length > 0);
});

test('V4: correction requires session-bound confirmation and changes the next Pi reply', async t => {
  const lab = await testLab();
  t.after(() => lab.close());
  const base = await lab.start();
  const { body: session } = await request(base, '/api/sessions', { project_id: 'tea' });
  const { body: other } = await request(base, '/api/sessions', { project_id: 'tea' });
  const { body: first } = await submit(base, session, 'test-old-name');
  const ref = sourceOf(await collect(base, first.turn_id));
  assert.ok(ref);
  const endpoint = `/api/sessions/${session.id}`;
  const preview = await request(base, `${endpoint}/revision-preview`, {
    memory_id: ref.memory_id, version: ref.version, content: '测试茶杯叫云杉杯。',
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const confirmation = { confirmation_token: preview.body.confirmation_token };
  const invalid = await request(base, `/api/sessions/${other.id}/revision-confirm`, confirmation);
  assert.equal(invalid.status, 409);
  assert.equal((await request(base, `${endpoint}/revision-confirm`, confirmation)).body.status, 'applied');
  assert.equal((await request(base, `${endpoint}/revision-confirm`, confirmation)).body.status, 'done');
  const { body: second } = await submit(base, session, 'test-new-name');
  const after = await collect(base, second.turn_id);
  assert.match(textOf(after), /云杉杯/u);
  assert.doesNotMatch(textOf(after), /蓝叶杯/u);
  assert.equal(sourceOf(after).memory_id, ref.memory_id);
  assert.notEqual(sourceOf(after).version, ref.version);
  assert.equal(sourceOf(after).source_message_id, ref.source_message_id);
});

test('temporary session skips recall and is absent after restart', async t => {
  const lab = await testLab();
  t.after(() => lab.close());
  let base = await lab.start();
  const { body: session } = await request(base, '/api/sessions', { project_id: 'tea', temporary: true });
  const { body: turn } = await submit(base, session, 'test-temporary');
  const stream = await collect(base, turn.turn_id);
  assert.equal(sourceOf(stream), undefined);
  assert.doesNotMatch(textOf(stream), /蓝叶杯/u);
  assert.deepEqual((await request(base, '/api/sessions')).body, []);
  await lab.stop();
  base = await lab.start();
  assert.equal((await request(base, `/api/turns/${turn.turn_id}`)).status, 404);
});

test('three acceptance projects have independently correctable source records', async t => {
  const lab = await testLab('stub');
  t.after(() => lab.close());
  const base = await lab.start();
  const fixtures = [
    { project: 'tea', question, before: '蓝叶杯', after: '测试茶杯叫云杉杯。' },
    { project: 'other', question, before: '银竹杯', after: '测试茶杯叫青竹杯。' },
    { project: 'lamp', question: '测试台灯叫什么？', before: '晨光灯', after: '测试台灯叫夜读灯。' },
  ];
  const records = new Set();
  for (const fixture of fixtures) {
    const { body: session } = await request(base, '/api/sessions', { project_id: fixture.project });
    const endpoint = `/api/sessions/${session.id}`;
    const { body: first } = await submit(base, session, 'before-acceptance', fixture.question);
    const stream = await collect(base, first.turn_id);
    assert.ok(textOf(stream).includes(fixture.before));
    const { memory_id, version } = sourceOf(stream);
    records.add(memory_id);
    const { body: preview } = await request(base, `${endpoint}/revision-preview`, {
      memory_id, version, content: fixture.after,
    });
    assert.equal((await request(base, `${endpoint}/revision-confirm`, {
      confirmation_token: preview.confirmation_token,
    })).body.status, 'applied');
    const { body: second } = await submit(base, session, 'after-acceptance', fixture.question);
    assert.ok(textOf(await collect(base, second.turn_id)).includes(fixture.after));
  }
  assert.equal(records.size, 3);
});

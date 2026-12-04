import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NotificationStore } from '../src/notifications.mjs';
import { testLab } from './lab.mjs';

async function scratch(t) {
  const state = await mkdtemp(join(tmpdir(), 'saya-notifications-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  return state;
}

const notice = id => ({ id, title: '研究待阅', path: '/research#fixture' });

test('desktop heartbeats, display requests and an idempotent click are distinct', async t => {
  const state = await scratch(t);
  let now = 100_000;
  const store = new NotificationStore(state, { profile: 'review', clock: () => now });
  t.after(() => store.close());
  assert.equal(store.status().online, false);
  assert.equal(store.heartbeat().expires_at, 120_000);
  assert.equal(store.enqueue(notice('study')), true);
  assert.equal(store.enqueue(notice('study')), false);
  store.tick();
  const { id, offer, path } = store.heartbeat().offer;
  assert.equal(path, '/research#fixture');
  assert.equal(store.receipt('ack', { id, offer: randomUUID() }), null);
  assert.equal(store.receipt('ack', { id: 'another', offer }), null);
  now += 1_000;
  assert.equal(store.receipt('shown', { id, offer }), 'desktop');
  assert.equal(store.status().notifications[0].acked_at, null);
  assert.equal(store.heartbeat().offer.shown_at, now);
  now += 1_000;
  assert.equal(store.receipt('ack', { id, offer }), 'acknowledged');
  const confirmed = store.status().notifications[0];
  now += 100_000;
  store.tick();
  assert.equal(store.receipt('ack', { id, offer }), 'acknowledged');
  assert.equal(store.heartbeat().offer, null);
  assert.deepEqual(store.status().notifications[0], confirmed);
  assert.equal(confirmed.qq_mock_at, null);
});

test('the Spark router persists once-only timeout and offline simulations across restart', async t => {
  const state = await scratch(t);
  let now = 100_000;
  const options = { profile: 'review', clock: () => now };
  let store = new NotificationStore(state, options);
  t.after(() => store.close());
  store.enqueue(notice('timeout'));
  const { id, offer } = store.heartbeat().offer;
  for (const pulse of [115_000, 130_000, 144_999]) {
    now = pulse;
    assert.equal(store.heartbeat().offer.id, id);
  }
  store.close();
  store = new NotificationStore(state, options);
  now = 145_000;
  assert.equal(store.receipt('ack', { id, offer }), 'expired');
  store.tick();
  assert.equal(store.receipt('ack', { id, offer }), 'qq_mock');
  store.enqueue(notice('dropped'));
  store.tick();
  assert.equal(store.status().notifications[0].stage, 'desktop');
  now = 164_999;
  assert.equal(store.status().online, false);
  store.tick();
  now += 1_000;
  store.enqueue(notice('offline'));
  store.tick();
  const records = store.status().notifications;
  assert.deepEqual(records.map(row => [row.id, row.qq_mock_reason]), [
    ['offline', 'windows_offline'], ['dropped', 'windows_offline'], ['timeout', 'click_timeout'],
  ]);
  now += 1_000;
  store.tick();
  assert.equal(store.heartbeat().offer, null);
  assert.deepEqual(store.status().notifications, records);
});

test('Beijing quiet hours defer dispatch and daily cap retains queued items until tomorrow', async t => {
  const state = await scratch(t);
  let now = Date.parse('2026-11-18T23:30:00+08:00');
  const store = new NotificationStore(state, { clock: () => now });
  t.after(() => store.close());
  for (const id of ['one', 'two', 'three', 'four']) store.enqueue(notice(id));
  store.tick();
  assert.ok(store.status().notifications.every(row => row.stage === 'queued'));
  now = Date.parse('2026-11-19T08:00:00+08:00');
  for (let attempt = 0; attempt < 5; attempt++) store.tick();
  assert.equal(store.status().notifications.filter(row => row.stage === 'qq_mock').length, 3);
  now = Date.parse('2026-11-20T08:00:00+08:00');
  store.tick();
  assert.equal(store.status().notifications.filter(row => row.stage === 'qq_mock').length, 4);
});

test('quiet hours preserve clicks on previously shown offers and suppress first display of older reservations', async t => {
  const state = await scratch(t);
  let now = Date.parse('2026-11-18T22:59:00+08:00');
  const store = new NotificationStore(state, { clock: () => now });
  t.after(() => store.close());
  store.heartbeat();
  store.enqueue(notice('shown-before-quiet'));
  const { id, offer } = store.heartbeat().offer;
  assert.equal(store.receipt('shown', { id, offer }), 'desktop');
  now += 60_000;
  assert.equal(store.heartbeat().offer.id, id);
  assert.equal(store.receipt('ack', { id, offer }), 'acknowledged');
  now = Date.parse('2026-11-19T22:59:00+08:00');
  store.heartbeat();
  store.enqueue(notice('reserved-before-quiet'));
  store.tick();
  now += 60_000;
  assert.equal(store.heartbeat().offer, null);
  now = Date.parse('2026-11-20T08:00:00+08:00');
  store.tick();
  assert.equal(store.status().notifications[0].qq_mock_reason, 'windows_offline');
});

test('the HTTP notification loop authenticates, binds a click to its offer, and preserves it after a crash', async t => {
  const root = await scratch(t);
  const token = randomBytes(32).toString('hex');
  const tokenFile = join(root, 'windows.token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  const lab = await testLab('pi-faux', 24, { SAYA_LAB_NOTIFY_TOKEN_FILE: tokenFile, SAYA_LAB_NOTIFY_PROFILE: 'review' });
  t.after(() => lab.close());
  const call = async (base, action, data = {}, credential = token) => {
    const response = await fetch(`${base}/api/notifications/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
      body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
    });
    return { code: response.status, data: await response.json() };
  };
  let base = await lab.start();
  const state = join(lab.root, 'lab', 'state');
  const store = new NotificationStore(state, { profile: 'review' });
  t.after(() => store.close());
  assert.equal((await call(base, 'heartbeat', {}, '0'.repeat(64))).code, 401);
  assert.equal((await call(base, 'heartbeat', { unexpected: true })).code, 400);
  assert.equal(store.status().online, false);
  await call(base, 'heartbeat');
  store.enqueue(notice('http'));
  const { data } = await call(base, 'heartbeat');
  assert.equal(data.offer.id, 'http');
  const receipt = { id: data.offer.id, offer: data.offer.offer };
  assert.equal((await call(base, 'ack', { ...receipt, id: 'other' })).code, 404);
  assert.equal((await call(base, 'shown', receipt)).data.stage, 'desktop');
  assert.equal((await call(base, 'ack', receipt)).data.stage, 'acknowledged');
  await lab.stop('SIGKILL');
  base = await lab.start();
  assert.equal((await call(base, 'ack', receipt)).data.stage, 'acknowledged');
  assert.equal((await call(base, 'heartbeat')).data.offer, null);
  assert.equal(store.status().notifications[0].qq_mock_at, null);
});

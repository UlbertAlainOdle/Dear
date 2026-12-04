import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { JobStore } from '../src/jobs.mjs';

const schedule = { id: 'fixture-study', nextAt: 10000, intervalMs: 10000, graceMs: 2000 };

test('missed slots coalesce, with stale slots materialized as skipped', () => {
  const store = new JobStore(':memory:');
  try {
    const hour = 3600000;
    store.addSchedule({ id: schedule.id, nextAt: hour, intervalMs: hour, graceMs: 2000 });
    const [first] = store.captureDue(6 * hour + 1500);
    assert.equal(first.scheduled_at, 6 * hour);
    assert.equal(first.status, 'queued');
    assert.equal(first.missed_slots, 5);
    assert.deepEqual(store.captureDue(6 * hour + 1500), []);
    const [stale] = store.captureDue(7 * hour + 5500);
    assert.equal(stale.scheduled_at, 7 * hour);
    assert.equal(stale.status, 'skipped');
    assert.equal(store.claim(7 * hour + 5600, 1000).id, first.id);
    assert.equal(store.claim(7 * hour + 5601, 1000), null);
  } finally { store.close(); }
});

test('existing schedules replay each unexpired day and keep their cursor across restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saya-job-migration-'));
  const file = join(dir, 'jobs.sqlite3');
  const day = 86400000;
  const legacy = new DatabaseSync(file);
  legacy.exec('CREATE TABLE schedules(id TEXT PRIMARY KEY, next_at INTEGER, interval_ms INTEGER, grace_ms INTEGER)');
  legacy.prepare('INSERT INTO schedules VALUES (?, ?, ?, ?)').run(schedule.id, day, day, 21600000);
  legacy.close();
  let store = new JobStore(file);
  try {
    store.addSchedule({ id: schedule.id, nextAt: 10 * day, intervalMs: day, graceMs: 7 * day, catchUp: true },
      { updatePolicy: true });
    const captured = store.captureDue(10 * day);
    assert.deepEqual(captured.map(({ scheduled_at, status, missed_slots }) => [scheduled_at / day, status, missed_slots]),
      [[3, 'skipped', 2], ...[4, 5, 6, 7, 8, 9, 10].map(value => [value, 'queued', 0])]);
    store.close();
    store = new JobStore(file);
    assert.deepEqual(store.captureDue(10 * day), []);
    const claimed = store.claim(10 * day + 10, 1000);
    assert.equal(claimed.id, captured[1].id);
    assert.equal(store.claim(11 * day, 1000).id, captured[2].id);
    assert.equal(store.getRun(claimed.id).status, 'skipped');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('restarted worker reclaims the same run and fences a stale result', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'saya-job-store-'));
  const path = join(tmp, 'jobs.sqlite3');
  let store = new JobStore(path);
  try {
    store.addSchedule(schedule);
    const [record] = store.captureDue(10001);
    const old = store.claim(10002, 1000);
    store.close();
    store = new JobStore(path);
    assert.equal(store.claim(10030, 1000), null);
    const next = store.claim(11002, 1000);
    assert.equal(next.id, record.id);
    assert.notEqual(next.lease_token, old.lease_token);
    assert.equal(store.commit(old, { status: 'obsolete' }, 11003), false);
    assert.equal(store.commit(next, { hypothesis: '两份模拟证据应分开核对', status: '待验证' }, 11003), true);
    assert.equal(store.commit(next, { status: 'replayed' }, 11004), false);
    assert.equal(store.getRun(record.id).result.status, '待验证');
    assert.equal(store.getReceipt(record.id).state, 'ready');
  } finally {
    store.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('unknown delivery cannot be sent a second time and can be reconciled with evidence', () => {
  const store = new JobStore(':memory:');
  try {
    store.addSchedule(schedule);
    store.captureDue(10000);
    const run = store.claim(10000, 1000);
    assert.equal(store.commit(run, { status: '待验证' }, 10001), true);
    const attempt = store.beginDelivery(run.id);
    assert.ok(attempt);
    assert.equal(store.sealUnknownDeliveries(), 1);
    assert.equal(store.getReceipt(run.id).state, 'unknown');
    assert.equal(store.beginDelivery(run.id), null);
    assert.equal(store.markDelivered(run.id, 'wrong-attempt', 'mock:reconciled'), false);
    assert.equal(store.markDelivered(run.id, attempt, 'mock:reconciled'), true);
    assert.equal(store.getReceipt(run.id).state, 'delivered');
    assert.equal(store.beginDelivery(run.id), null);
  } finally { store.close(); }
});

for (const phase of ['claimed', 'before_commit', 'after_commit']) {
  test(`headless worker killed at ${phase} has one durable result and one receipt`, async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'saya-job-worker-'));
    const database = join(temporary, 'jobs.sqlite3');
    const store = new JobStore(database);
    const expected = { hypothesis: '模拟证据待核对', status: '待验证' };
    let worker;
    try {
      store.addSchedule(schedule);
      const [queued] = store.captureDue(10000);
      const jobModule = new URL('../src/jobs.mjs', import.meta.url).href;
      const workerCode = `
        import { JobStore } from ${JSON.stringify(jobModule)};
        const store = new JobStore(${JSON.stringify(database)});
        const point = ${JSON.stringify(phase)};
        const run = store.claim(10001, 1000);
        const result = point === 'claimed' ? null : ${JSON.stringify(expected)};
        if (point === 'after_commit' && !store.commit(run, result, 10002)) process.exit(1);
        console.log(JSON.stringify({ id: run.id, point, computed: result !== null }));
        setInterval(() => {}, 1000);
      `;
      worker = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', workerCode]);
      const message = await Promise.race([
        once(worker.stdout, 'data'),
        once(worker, 'exit').then(() => { throw new Error('worker exited before barrier'); }),
      ]);
      assert.deepEqual(JSON.parse(message[0]), { id: queued.id, point: phase, computed: phase !== 'claimed' });
      assert.equal(store.claim(10003, 1000), null);
      const exit = once(worker, 'exit');
      worker.kill('SIGKILL');
      await exit;
      const again = store.claim(11002, 1000);
      if (phase === 'after_commit') {
        assert.equal(again, null);
      } else {
        assert.equal(again.id, queued.id);
        assert.equal(store.commit(again, expected, 11003), true);
        assert.equal(store.commit(again, expected, 11004), false);
      }
      assert.deepEqual(store.getRun(queued.id).result, expected);
      assert.equal(store.getReceipt(queued.id).state, 'ready');
      assert.equal(store.pendingReceipts().length, 1);
    } finally {
      if (worker && worker.exitCode === null && worker.signalCode === null) {
        const exit = once(worker, 'exit');
        worker.kill('SIGKILL');
        await exit;
      }
      store.close();
      await rm(temporary, { recursive: true, force: true });
    }
  });
}

test('a future one-shot stays queued across a restart until its own scheduled time', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'saya-job-future-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'jobs.sqlite3');
  const writer = new JobStore(file);
  try {
    writer.enqueueOnce({ jobId: 'future-once', scheduledAt: 5000, graceMs: 2000 });
    writer.enqueueOnce({ jobId: 'due-once', scheduledAt: 1000, graceMs: 2000 });
    assert.equal(writer.claim(1000, 100).job_id, 'due-once');
  } finally {
    writer.close();
  }
  const reader = new JobStore(file);
  try {
    assert.equal(reader.claim(3000, 100), null);
    assert.equal(reader.claim(4999, 100), null);
    const future = reader.claim(5000, 100);
    assert.equal(future.job_id, 'future-once');
    assert.equal(reader.commit(future, { status: 'pending' }, 5001), true);
    assert.equal(reader.claim(5001, 100), null);
    assert.deepEqual(reader.pendingReceipts().map(receipt => receipt.run_id), [future.id]);
  } finally {
    reader.close();
  }
});

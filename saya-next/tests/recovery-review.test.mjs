import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { NotificationStore, unreadResearch } from '../src/notifications.mjs';
import { readRecoveryReviews, runRecoveryReview } from '../src/recovery-review.mjs';

const week = 7 * 24 * 60 * 60 * 1000;
const slot = Date.parse('2026-11-30T07:30:00+08:00');
const modules = name => new URL('../src/' + name + '.mjs', import.meta.url).href;

async function interrupt(state, firstSlot, now, stage) {
  const source = `
    import { writeSync } from 'node:fs';
    import { JobStore } from ${JSON.stringify(modules('jobs'))};
    import { runRecoveryReview } from ${JSON.stringify(modules('recovery-review'))};
    const [state, first, now, stage] = process.argv.slice(1);
    const method = stage === 'after-inbox' ? 'markDelivered' : 'commit';
    const original = JobStore.prototype[method];
    JobStore.prototype[method] = function (...args) {
      if (stage === 'after-commit') original.apply(this, args);
      writeSync(1, stage);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
    runRecoveryReview(state, Number(first), () => Number(now));
  `;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module',
    '-e', source, state, String(firstSlot), String(now), stage], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  try {
    const reached = await Promise.race([once(child.stdout, 'data', { signal: AbortSignal.timeout(4000) }), exited.then(() => [])]);
    assert.equal(String(reached[0]), stage);
  } finally {
    child.kill('SIGKILL');
    assert.deepEqual(await exited, [null, 'SIGKILL']);
  }
}

function runRows(state) {
  const db = new DatabaseSync(join(state, 'recovery-review-jobs.sqlite3'), { readOnly: true });
  try {
    return db.prepare('SELECT id, scheduled_at, status FROM runs ORDER BY scheduled_at').all();
  } finally {
    db.close();
  }
}

async function storeReceipt(state, number, at, passed) {
  await writeFile(join(state, 'restore-receipts', `restore-${number}.json`), JSON.stringify({
    due_utc: new Date(at).toISOString(), started_utc: new Date(at + 1).toISOString(),
    finished_utc: new Date(at + 2).toISOString(), exit_code: passed ? 0 : 1,
    metrics: passed ? { business_restore: 'passed', restored_files: 28 } : {},
  }));
}

test('weekly restore review resumes and publishes once across three real worker interruptions', { timeout: 12000 }, async () => {
  const state = await mkdtemp(join(tmpdir(), 'saya-recovery-test-'));
  try {
    await mkdir(join(state, 'restore-receipts'));
    let now = slot + 10;
    const clock = () => now;
    assert.equal(runRecoveryReview(state, slot, clock).awaiting_receipt, 1);
    const [initial] = runRows(state);
    assert.equal(initial.status, 'running');
    assert.equal(unreadResearch(state).length, 0);

    await storeReceipt(state, 1, slot, true);
    now += 31_000;
    await interrupt(state, slot, now, 'before-commit');
    assert.equal(runRows(state)[0].id, initial.id);
    assert.deepEqual(runRecoveryReview(state, slot, clock),
      { completed: 0, awaiting_receipt: 1, expired_slots: 0 }); // Live lease still fenced.
    now += 31_000;
    await interrupt(state, slot, now, 'after-commit');
    let [record] = readRecoveryReviews(state);
    assert.equal(record.publication, 'ready');
    assert.equal(record.restored_files, 28);
    assert.equal(unreadResearch(state).length, 0);
    await interrupt(state, slot, now, 'after-inbox');
    [record] = readRecoveryReviews(state);
    assert.equal(record.publication, 'sending');
    const [notice] = unreadResearch(state);
    assert.equal(notice.id, 'recovery:' + slot);
    assert.equal(notice.path, '/research#recovery-reviews');

    const inbox = new NotificationStore(state, { clock, profile: 'review' });
    try {
      assert.equal(inbox.heartbeat().offer, null); // Never routed to desktop or QQ.
      assert.equal(inbox.markResearchRead(notice.id, 0), true);
    } finally {
      inbox.close();
    }
    // Publication recovery must not depend on rereading a committed input.
    await unlink(join(state, 'restore-receipts', 'restore-1.json'));
    assert.deepEqual(runRecoveryReview(state, slot, clock), { completed: 0, awaiting_receipt: 0, expired_slots: 0 });
    assert.equal(readRecoveryReviews(state)[0].publication, 'delivered');
    assert.equal(unreadResearch(state).length, 0);
    assert.equal(runRows(state).length, 1);
    assert.equal(runRows(state)[0].id, initial.id);

    now = slot + 3 * week + 5;
    await storeReceipt(state, 4, slot + 3 * week, false);
    assert.deepEqual(runRecoveryReview(state, slot, clock), { completed: 1, awaiting_receipt: 0, expired_slots: 2 });
    assert.equal(readRecoveryReviews(state)[0].passed, false);
    assert.deepEqual(unreadResearch(state).map(item => item.id), ['recovery:' + (slot + 3 * week)]);
    assert.throws(() => runRecoveryReview(state, slot + week, clock), /recovery_schedule_changed/);
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test('a finite drill campaign reads its own receipt directory and never schedules a phantom week', async () => {
  const root = await mkdtemp(join(tmpdir(), 'saya-recovery-campaign-'));
  try {
    const campaign = join(root, 'campaign');
    const state = join(root, 'workspace');
    await mkdir(join(campaign, 'restore-receipts'), { recursive: true });
    await mkdir(state);
    await storeReceipt(campaign, 1, slot, true);
    const source = { receiptDirectory: join(campaign, 'restore-receipts'), lastSlot: slot + week };
    assert.deepEqual(runRecoveryReview(state, slot, () => slot + 3, source),
      { completed: 1, awaiting_receipt: 0, expired_slots: 0 });
    assert.deepEqual(runRecoveryReview(state, slot, () => slot + 3 * week, source),
      { completed: 0, awaiting_receipt: 0, expired_slots: 1 });
    const runs = runRows(state);
    assert.deepEqual(runs.map(row => [row.scheduled_at, row.status]), [[slot, 'completed'], [slot + week, 'skipped']]);
    assert.deepEqual(unreadResearch(state).map(row => row.id), ['recovery:' + slot]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

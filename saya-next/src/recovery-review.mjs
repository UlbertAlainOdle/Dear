import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { JobStore, publishPendingInbox } from './jobs.mjs';
import { NotificationStore } from './notifications.mjs';
import { researchDatabase } from './research-ledger.mjs';

const week = 7 * 24 * 60 * 60 * 1000;
const leaseMs = 30_000;
const scheduleId = 'weekly-restore-review';
const filename = 'recovery-review-jobs.sqlite3';

function reviewReceipt(directory, scheduledAt, firstSlot, now) {
  const receiptPath = join(directory, `restore-${(scheduledAt - firstSlot) / week + 1}.json`);
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return null;
  const file = lstatSync(receiptPath, { throwIfNoEntry: false });
  if (!file?.isFile() || file.size > 64 * 1024) return null;
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ENOENT') return null;
    throw error;
  }
  const due = Date.parse(receipt?.due_utc);
  const started = Date.parse(receipt?.started_utc);
  const finished = Date.parse(receipt?.finished_utc);
  if (due !== scheduledAt || !Number.isSafeInteger(receipt?.exit_code) ||
      !Number.isFinite(started) || !Number.isFinite(finished) || started < due || finished < started || finished > now) return null;
  const metrics = receipt.metrics;
  return {
    started_at: started,
    finished_at: finished,
    passed: receipt.exit_code === 0 && metrics?.business_restore === 'passed',
    restored_files: Number.isSafeInteger(metrics?.restored_files) && metrics.restored_files >= 0 ? metrics.restored_files : null,
  };
}

export function runRecoveryReview(state, firstSlot, clock = Date.now, {
  receiptDirectory = join(state, 'restore-receipts'), lastSlot,
} = {}) {
  if (!Number.isSafeInteger(firstSlot) || !Number.isFinite(new Date(firstSlot).getTime()) || firstSlot < 0) {
    throw new TypeError('invalid_recovery_review_slot');
  }
  if (lastSlot !== undefined && (!Number.isSafeInteger(lastSlot) || lastSlot < firstSlot ||
      (lastSlot - firstSlot) % week !== 0)) throw new TypeError('invalid_recovery_review_end');
  const jobs = new JobStore(researchDatabase(state, filename));
  let inbox;
  try {
    // Include the receipt series' first slot in the stable schedule identity.
    // A changed first slot cannot reinterpret numbered input receipt files.
    const id = `${scheduleId}:${firstSlot}`;
    jobs.transaction(() => {
      const existing = jobs.db.prepare('SELECT id FROM schedules LIMIT 1').get();
      if (existing?.id === id) return;
      if (existing) throw new Error('recovery_schedule_changed');
      jobs.addSchedule({ id, nextAt: firstSlot, intervalMs: week, graceMs: week, catchUp: true });
    });
    const now = clock();
    // A finite campaign can wake late through a persistent timer. Capture
    // missed slots within it without creating a task for a nonexistent drill.
    const captured = jobs.captureDue(now, { through: lastSlot });
    inbox = new NotificationStore(state, { clock });
    const publish = () => publishPendingInbox(jobs, receipt => {
      inbox.enqueueRecoveryReview(receipt.scheduled_at, receipt.result.passed);
    });
    publish();
    const report = { completed: 0, awaiting_receipt: 0, expired_slots: 0 };
    report.expired_slots = captured.filter(run => run.status === 'skipped')
      .reduce((sum, run) => sum + run.missed_slots + 1, 0);
    for (let run = jobs.claim(clock(), leaseMs); run; run = jobs.claim(clock(), leaseMs)) {
      const index = (run.scheduled_at - firstSlot) / week;
      if (!Number.isSafeInteger(index) || index < 0) throw new Error('recovery_schedule_changed');
      const review = reviewReceipt(receiptDirectory, run.scheduled_at, firstSlot, clock());
      if (!review) continue;
      if (!jobs.commit(run, review, clock())) throw new Error('recovery_review_lease_lost');
      publish();
      report.completed++;
    }
    // A quick restart can find the previous lease still held. Preserve the
    // retry signal until the due run commits or its catch-up window expires.
    report.awaiting_receipt = jobs.db.prepare(`
      SELECT count(*) AS total FROM runs WHERE scheduled_at<=? AND status IN ('queued','running')
    `).get(clock()).total;
    return report;
  } finally {
    inbox?.close();
    jobs.close();
  }
}

export function readRecoveryReviews(state) {
  const file = researchDatabase(state, filename);
  if (!lstatSync(file, { throwIfNoEntry: false })) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000');
    return db.prepare(`SELECT scheduled_at, result, receipts.state AS publication FROM runs
      JOIN receipts ON runs.id=receipts.run_id WHERE status='completed'
      ORDER BY scheduled_at DESC LIMIT 24`).all()
      .map(({ result, ...row }) => ({ ...row, ...JSON.parse(result) }));
  } finally {
    db.close();
  }
}

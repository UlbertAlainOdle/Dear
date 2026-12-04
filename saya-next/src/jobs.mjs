import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const catchUpBatch = 32;
const oneShotCursor = Number.MAX_SAFE_INTEGER;

export function readPublicResearchRuns(filename, topics, now = Date.now()) {
  const db = new DatabaseSync(filename, { readOnly: true });
  const title = new Map(topics.map(topic => [topic.id, topic.title]));
  const ids = [...title.keys()];
  const parameters = ids.map(() => '?').join(', ');
  const label = ({ job_id, ...row }) => ({ topic: title.get(job_id), ...row });
  try {
    const schedule = db.prepare(`SELECT id AS job_id, next_at FROM schedules
      WHERE id IN (${parameters}) AND next_at < ? ORDER BY next_at, id`)
      .all(...ids, oneShotCursor).map(label);
    const runs = db.prepare(`SELECT job_id, scheduled_at,
        CASE WHEN status = 'running' AND lease_until <= ? THEN 'retry_pending' ELSE status END AS status,
        missed_slots, receipts.state AS publication
      FROM runs LEFT JOIN receipts ON receipts.run_id = runs.id
      WHERE job_id IN (${parameters}) ORDER BY scheduled_at DESC, job_id LIMIT 24`)
      .all(now, ...ids).map(label);
    return { schedule, runs };
  } finally {
    db.close();
  }
}

// Local publishers use idempotent destination keys, including after a crash
// between their durable write and the delivery receipt.
export function publishPendingInbox(jobs, publish) {
  for (const receipt of jobs.pendingReceipts()) {
    const attempt = receipt.state === 'ready' ? jobs.beginDelivery(receipt.run_id) : receipt.attempt;
    if (!attempt) continue;
    const evidence = 'local-inbox:' + receipt.run_id;
    publish(receipt);
    if (!jobs.markDelivered(receipt.run_id, attempt, evidence)) {
      const current = jobs.getReceipt(receipt.run_id);
      if (current?.state !== 'delivered' || current.evidence !== evidence) throw new Error('local_inbox_receipt_conflict');
    }
  }
}

export class JobStore {
  constructor(filename) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=2000;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY, next_at INTEGER NOT NULL, interval_ms INTEGER NOT NULL,
        grace_ms INTEGER NOT NULL, catch_up INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES schedules(id), scheduled_at INTEGER NOT NULL,
        status TEXT NOT NULL, missed_slots INTEGER NOT NULL, lease_token TEXT, lease_until INTEGER,
        result TEXT, UNIQUE(job_id, scheduled_at)
      );
      CREATE TABLE IF NOT EXISTS receipts (
        run_id TEXT PRIMARY KEY REFERENCES runs(id), state TEXT NOT NULL, attempt TEXT,
        evidence TEXT
      );
    `);
    this.transaction(() => {
      const columns = this.db.prepare('PRAGMA table_info(schedules)').all();
      if (!columns.some(column => column.name === 'catch_up')) {
        this.db.exec('ALTER TABLE schedules ADD COLUMN catch_up INTEGER NOT NULL DEFAULT 0');
      }
    });
  }

  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  addSchedule({ id, nextAt, intervalMs, graceMs, catchUp = false }, { updatePolicy = false } = {}) {
    if (!id || ![nextAt, intervalMs, graceMs].every(Number.isSafeInteger) || nextAt < 0 ||
        intervalMs <= 0 || graceMs < 0 || typeof catchUp !== 'boolean' || (catchUp && !graceMs)) {
      throw new TypeError('invalid_schedule');
    }
    const onConflict = updatePolicy ? `ON CONFLICT(id) DO UPDATE SET
      next_at=CASE WHEN schedules.next_at=${oneShotCursor} THEN excluded.next_at ELSE schedules.next_at END,
      interval_ms=excluded.interval_ms,
      grace_ms=excluded.grace_ms, catch_up=excluded.catch_up
      WHERE schedules.interval_ms<>excluded.interval_ms OR schedules.grace_ms<>excluded.grace_ms
        OR schedules.catch_up<>excluded.catch_up
        OR (schedules.next_at=${oneShotCursor} AND excluded.next_at<>${oneShotCursor})` : '';
    this.db.prepare(`INSERT INTO schedules(id, next_at, interval_ms, grace_ms, catch_up)
      VALUES (?, ?, ?, ?, ?) ${onConflict}`).run(id, nextAt, intervalMs, graceMs, Number(catchUp));
  }

  captureDue(now, { through = now } = {}) {
    const cutoff = Math.min(now, through);
    return this.transaction(() => {
      const schedules = this.db.prepare('SELECT * FROM schedules WHERE next_at<=? ORDER BY next_at, id').all(cutoff);
      const insert = this.db.prepare(`INSERT INTO runs VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL)
        ON CONFLICT(job_id, scheduled_at) DO NOTHING`);
      const recorded = this.db.prepare('SELECT scheduled_at FROM runs WHERE job_id=? AND scheduled_at BETWEEN ? AND ?');
      const advance = this.db.prepare('UPDATE schedules SET next_at=? WHERE id=?');
      const results = [];
      const record = (jobId, at, status, missedSlots) => {
        const id = randomUUID();
        if (insert.run(id, jobId, at, status, missedSlots).changes) {
          results.push({ id, scheduled_at: at, status, missed_slots: missedSlots });
        }
      };
      for (const { id, next_at: start, interval_ms: interval, grace_ms: grace, catch_up: catchUp } of schedules) {
        const due = Math.floor((cutoff - start) / interval) + 1;
        if (!catchUp) {
          const latest = start + (due - 1) * interval;
          record(id, latest, now - latest <= grace ? 'queued' : 'skipped', due - 1);
          advance.run(start + due * interval, id);
          continue;
        }
        const expired = Math.min(due, Math.max(0, Math.floor((now - grace - start) / interval) + 1));
        if (expired) {
          let latestExpired = start + (expired - 1) * interval;
          const existing = new Set(recorded.all(id, start, latestExpired).map(row => row.scheduled_at)
            .filter(at => (at - start) % interval === 0));
          if (existing.size < expired) {
            while (existing.has(latestExpired)) latestExpired -= interval;
            record(id, latestExpired, 'skipped', expired - existing.size - 1);
          }
        }
        const end = Math.min(due, expired + catchUpBatch);
        for (let slot = expired; slot < end; slot++) record(id, start + slot * interval, 'queued', 0);
        advance.run(start + end * interval, id);
      }
      return results;
    });
  }

  enqueueOnce({ jobId, scheduledAt, graceMs }) {
    if (!Number.isSafeInteger(graceMs) || graceMs <= 0) throw new TypeError('invalid_schedule');
    return this.transaction(() => {
      const schedule = this.db.prepare('SELECT next_at FROM schedules WHERE id=?').get(jobId);
      if (!schedule || schedule.next_at === oneShotCursor) {
        this.addSchedule({ id: jobId, nextAt: oneShotCursor, intervalMs: graceMs, graceMs, catchUp: true },
          { updatePolicy: true });
      }
      this.db.prepare(`INSERT INTO runs VALUES (?, ?, ?, 'queued', 0, NULL, NULL, NULL)
        ON CONFLICT(job_id, scheduled_at) DO NOTHING`).run(randomUUID(), jobId, scheduledAt);
    });
  }

  claim(now, leaseMs) {
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new TypeError('invalid_lease');
    return this.transaction(() => {
      this.db.prepare(`UPDATE runs SET status='skipped', lease_token=NULL, lease_until=NULL
        WHERE (status='queued' OR (status='running' AND lease_until<=?))
          AND EXISTS (SELECT 1 FROM schedules
            WHERE id=runs.job_id AND catch_up=1 AND runs.scheduled_at<=?-grace_ms)`).run(now, now);
      const row = this.db.prepare(`SELECT * FROM runs WHERE scheduled_at<=?
        AND (status='queued' OR (status='running' AND lease_until<=?))
        ORDER BY scheduled_at, id LIMIT 1`).get(now, now);
      if (!row) return null;
      const token = randomUUID();
      this.db.prepare("UPDATE runs SET status='running', lease_token=?, lease_until=? WHERE id=?")
        .run(token, now + leaseMs, row.id);
      return { ...row, status: 'running', lease_token: token, lease_until: now + leaseMs };
    });
  }

  commit(run, result, now) {
    return this.transaction(() => {
      const written = this.db.prepare(`UPDATE runs SET status='completed', result=?, lease_token=NULL, lease_until=NULL
        WHERE id=? AND status='running' AND lease_token=? AND lease_until>?`)
        .run(JSON.stringify(result), run.id, run.lease_token, now);
      if (!written.changes) return false;
      this.db.prepare("INSERT INTO receipts VALUES (?, 'ready', NULL, NULL)").run(run.id);
      return true;
    });
  }

  getRun(id) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id);
    return row && { ...row, result: row.result === null ? null : JSON.parse(row.result) };
  }

  getReceipt(runId) {
    return this.db.prepare('SELECT * FROM receipts WHERE run_id=?').get(runId);
  }

  pendingReceipts() {
    return this.db.prepare(`SELECT receipts.*, runs.result, runs.scheduled_at FROM receipts JOIN runs ON runs.id=receipts.run_id
      WHERE receipts.state IN ('ready','sending','unknown') ORDER BY runs.scheduled_at, runs.id`).all()
      .map(row => ({ ...row, result: JSON.parse(row.result) }));
  }

  beginDelivery(runId) {
    const attempt = randomUUID();
    const result = this.db.prepare("UPDATE receipts SET state='sending', attempt=? WHERE run_id=? AND state='ready'")
      .run(attempt, runId);
    return result.changes ? attempt : null;
  }

  sealUnknownDeliveries() {
    return this.db.prepare("UPDATE receipts SET state='unknown' WHERE state='sending'").run().changes;
  }

  markDelivered(runId, attempt, evidence) {
    if (typeof evidence !== 'string' || !evidence.trim() || evidence.length > 400) throw new TypeError('receipt_evidence_required');
    return Boolean(this.db.prepare(`UPDATE receipts SET state='delivered', evidence=?
      WHERE run_id=? AND attempt=? AND state IN ('sending','unknown')`).run(evidence, runId, attempt).changes);
  }

  close() {
    this.db.close();
  }
}

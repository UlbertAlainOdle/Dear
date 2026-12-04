import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const kinds = new Set(['skill_draft', 'code_change', 'configuration']);
const decisions = new Set(['approved', 'denied']);
const fingerprintPattern = /^[a-f0-9]{64}$/u;
const webReviewer = 'tailscale_owner';

export function approvalFingerprint({ kind, workspace, base, diff }) {
  if (!kinds.has(kind) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/u.test(workspace ?? '') ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(base ?? '') || typeof diff !== 'string' ||
      !diff.trim() || Buffer.byteLength(diff, 'utf8') > 32_000) throw new Error('Invalid approval preview');
  return createHash('sha256').update(JSON.stringify([kind, workspace, base, diff])).digest('hex');
}

function reviewVersion(approval) {
  try {
    if (approvalFingerprint(approval) !== approval.digest) return null;
    return createHash('sha256').update(JSON.stringify([
      approval.id, approval.digest, approval.expires_at, approval.reason,
    ])).digest('hex');
  } catch {
    return null;
  }
}

function receipt(event) {
  const result = { sequence: event.sequence, at: event.at, actor: event.actor, event: event.event };
  if (event.actor === webReviewer && decisions.has(event.event)) result.version = event.note;
  return result;
}

export class ApprovalLedger {
  #db;

  constructor(filename, { readOnly = false } = {}) {
    this.#db = filename instanceof DatabaseSync ? filename : new DatabaseSync(filename, { readOnly });
    if (readOnly) {
      this.#db.exec('PRAGMA busy_timeout=5000');
      return;
    }
    this.#db.exec([
      'PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;',
      'CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, kind TEXT NOT NULL, workspace TEXT NOT NULL, base TEXT NOT NULL, diff TEXT NOT NULL, digest TEXT NOT NULL, reason TEXT NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL);',
      'CREATE TABLE IF NOT EXISTS approval_events (sequence INTEGER PRIMARY KEY, id TEXT NOT NULL REFERENCES approvals(id), at INTEGER NOT NULL, actor TEXT NOT NULL, event TEXT NOT NULL, note TEXT);',
    ].join('\n'));
  }

  close() { this.#db.close(); }

  #transaction(action, write = true) {
    this.#db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = action();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #log(id, now, actor, event, note = null) {
    this.#db.prepare('INSERT INTO approval_events (id, at, actor, event, note) VALUES (?, ?, ?, ?, ?)')
      .run(id, now, actor, event, note);
  }

  #get(id) {
    return this.#db.prepare('SELECT * FROM approvals WHERE id=?').get(id);
  }

  #checkExpiry(id, now) {
    const row = this.#get(id);
    if (row && now >= row.expires_at && ['pending', 'approved'].includes(row.state)) {
      this.#db.prepare("UPDATE approvals SET state='expired' WHERE id=?").run(id);
      this.#log(id, now, 'supervisor', 'expired');
      row.state = 'expired';
    }
    return row;
  }

  request(preview, now = Date.now()) {
    const digest = approvalFingerprint(preview);
    const { kind, workspace, base, diff, reason, expires_at: expiresAt } = preview;
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 300 ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new Error('Invalid approval request');
    const id = randomUUID();
    return this.#transaction(() => {
      this.#db.prepare("INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')")
        .run(id, kind, workspace, base, diff, digest, reason.trim(), expiresAt);
      this.#log(id, now, 'requester', 'requested');
      return this.#get(id);
    });
  }

  review({ id, digest, decision }, now = Date.now()) {
    if (!decisions.has(decision) || !fingerprintPattern.test(digest ?? '')) throw new Error('Invalid approval decision');
    return this.#transaction(() => {
      const row = this.#checkExpiry(id, now);
      if (!row || row.digest !== digest || row.state !== 'pending') return false;
      this.#db.prepare('UPDATE approvals SET state=? WHERE id=?').run(decision, id);
      this.#log(id, now, 'local_operator', decision);
      return true;
    });
  }

  reviewFromWeb({ id, version, decision }, now = Date.now()) {
    if (!decisions.has(decision) || typeof version !== 'string' || !fingerprintPattern.test(version)) {
      throw new TypeError('invalid_approval_review');
    }
    return this.#transaction(() => {
      const row = this.#get(id);
      if (!row) return { result: 'not_found' };
      const previous = this.#db.prepare(`
        SELECT * FROM approval_events WHERE id=? AND actor=? AND event IN ('approved','denied')
        ORDER BY sequence LIMIT 1`).get(id, webReviewer);
      if (previous?.note === version) {
        return previous.event === decision ? { result: 'replayed', receipt: receipt(previous) } : { result: 'already_decided' };
      }
      if (previous) return { result: 'version_changed' };
      if (reviewVersion(row) !== version) return { result: 'version_changed' };
      if (!['pending', 'expired'].includes(row.state)) return { result: 'already_decided' };
      if (this.#checkExpiry(id, now).state === 'expired') return { result: 'expired' };
      this.#db.prepare('UPDATE approvals SET state=? WHERE id=?').run(decision, id);
      this.#log(id, now, webReviewer, decision, version);
      const saved = this.#db.prepare('SELECT * FROM approval_events WHERE id=? ORDER BY sequence DESC LIMIT 1').get(id);
      return { result: 'recorded', receipt: receipt(saved) };
    });
  }

  reviewBatch(entries, actor, now = Date.now()) {
    if (!Array.isArray(entries) || !entries.length || entries.length > 100 ||
        !/^local-uid:\d+$/u.test(actor) || new Set(entries.map(entry => entry?.id)).size !== entries.length ||
        !entries.every(entry => typeof entry?.id === 'string' && fingerprintPattern.test(entry.digest ?? '') &&
          decisions.has(entry.decision))) throw new Error('Invalid approval batch');
    return this.#transaction(() => {
      const unresolved = entries.map(({ id, digest }) => {
        const row = this.#checkExpiry(id, now);
        if (!row || row.state !== 'pending' || row.digest !== digest) return id;
        return null;
      }).filter(id => id !== null);
      if (unresolved.length) return { reviewed: [], unresolved };
      const update = this.#db.prepare('UPDATE approvals SET state=? WHERE id=?');
      for (const { id, decision } of entries) {
        update.run(decision, id);
        this.#log(id, now, actor, decision);
      }
      return { reviewed: entries.map(({ id }) => id), unresolved: [] };
    });
  }

  pending(now = Date.now()) {
    return this.#transaction(() => this.#db.prepare("SELECT id FROM approvals WHERE state='pending' ORDER BY rowid")
      .all().map(({ id }) => this.#checkExpiry(id, now)).filter(row => row.state === 'pending'));
  }

  claim(id, preview, now = Date.now()) {
    const digest = approvalFingerprint(preview);
    return this.#transaction(() => this.#claim(id, digest, now));
  }

  #claim(id, digest, now) {
    const row = this.#checkExpiry(id, now);
    if (!row) return false;
    if (row.state !== 'approved' || row.digest !== digest) {
      this.#log(id, now, 'executor', 'claim_rejected', row.digest === digest ? row.state : 'preview_changed');
      return false;
    }
    this.#db.prepare("UPDATE approvals SET state='claimed' WHERE id=?").run(id);
    this.#log(id, now, 'executor', 'claimed');
    return true;
  }

  // The callback may only perform writes on this connection. Its writes and the receipt commit together.
  applyDatabaseChange(id, preview, change, now = Date.now()) {
    const digest = approvalFingerprint(preview);
    return this.#transaction(() => {
      if (!this.#claim(id, digest, now)) return false;
      change(this.#db);
      this.#finish(id, 'applied', now);
      return true;
    });
  }

  finish(id, outcome, now = Date.now()) {
    if (!['applied', 'failed'].includes(outcome)) throw new Error('Invalid execution outcome');
    return this.#transaction(() => this.#finish(id, outcome, now));
  }

  #finish(id, outcome, now) {
    if (this.#get(id)?.state !== 'claimed') return false;
    this.#db.prepare('UPDATE approvals SET state=? WHERE id=?').run(outcome, id);
    this.#log(id, now, 'executor', outcome);
    return true;
  }

  inspect(id) {
    return { approval: this.#get(id),
      events: this.#db.prepare('SELECT * FROM approval_events WHERE id=? ORDER BY sequence').all(id) };
  }

  preview(id, now = Date.now()) {
    return this.#transaction(() => {
      const row = this.#get(id);
      if (!row) return { result: 'not_found' };
      const version = reviewVersion(row);
      if (!version) return { result: 'version_changed' };
      const { kind, workspace, base, diff, digest, reason, expires_at, state } = row;
      const displayState = now >= expires_at && ['pending', 'approved'].includes(state) ? 'expired' : state;
      const events = this.#db.prepare('SELECT * FROM approval_events WHERE id=? ORDER BY sequence DESC LIMIT 100')
        .all(id).reverse().map(receipt);
      return { result: 'preview', approval: { id, kind, workspace, base, diff, digest, reason, expires_at,
        state: displayState, version }, events };
    }, false);
  }
}

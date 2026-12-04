import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const delegatedTasks = new Set(['planning', 'code_review']);
const disclosureWindowMs = 5 * 60 * 1000;
const auditRetentionMs = 7 * 24 * 60 * 60 * 1000;
const identifierMarker = /(?:\b\d{5,}\b|\b(?:api[_ -]?key|authorization|cookie|password|bearer)\s*[:= ]\s*\S|-----BEGIN [A-Z ]*PRIVATE KEY-----)/iu;

// Only the local operator harness can call this. The conversation API and Pi get no handle.
export class CloudRoutingLab {
  #audit;
  #pending = new Map();
  #clock;

  constructor(auditPath, clock = Date.now) {
    this.#clock = clock;
    this.#audit = new DatabaseSync(auditPath);
    this.#audit.exec(`
      CREATE TABLE IF NOT EXISTS dispatch_audit (
        seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, task TEXT, request_id TEXT,
        outcome TEXT NOT NULL, fields TEXT, body_sha256 TEXT, body_bytes INTEGER
      );
    `);
  }

  #expireAudit(now) {
    this.#audit.prepare('DELETE FROM dispatch_audit WHERE at<=?').run(now - auditRetentionMs);
  }

  #record({ task = null, id = null, outcome, payload = null }) {
    const now = this.#clock();
    this.#expireAudit(now);
    const body = payload === null ? null : JSON.stringify(payload);
    this.#audit.prepare('INSERT INTO dispatch_audit VALUES (NULL, ?, ?, ?, ?, ?, ?, ?)').run(
      now, task, id, outcome, body === null ? null : 'task,neutral_brief',
      body === null ? null : createHash('sha256').update(body).digest('hex'),
      body === null ? null : Buffer.byteLength(body),
    );
  }

  preview({ task, target = 'local', fields } = {}) {
    if (target === 'local') return { route: 'local' };
    const knownTask = delegatedTasks.has(task) ? task : null;
    if (target !== 'cloud_stub' || !knownTask || !fields || typeof fields !== 'object' ||
        Object.keys(fields).length !== 1 || !Object.hasOwn(fields, 'neutral_brief') ||
        typeof fields.neutral_brief !== 'string' || !fields.neutral_brief.trim() ||
        Buffer.byteLength(fields.neutral_brief) > 4000 || identifierMarker.test(fields.neutral_brief)) {
      this.#record({ task: knownTask, outcome: 'policy_denied' });
      return { route: 'blocked' };
    }
    const now = this.#clock();
    for (const [id, preview] of this.#pending) {
      if (preview.expires_at <= now) this.#pending.delete(id);
    }
    const id = randomUUID();
    const payload = Object.freeze({ task, neutral_brief: fields.neutral_brief });
    const review = Object.freeze({ id, route: 'review', payload, expires_at: now + disclosureWindowMs });
    this.#pending.set(id, review);
    this.#record({ task, id, outcome: 'preview', payload });
    return review;
  }

  confirm(review) {
    const current = this.#pending.get(review?.id);
    if (!current || current !== review || current.expires_at <= this.#clock()) {
      this.#record({ outcome: 'confirmation_denied' });
      return { route: 'blocked' };
    }
    this.#pending.delete(current.id);
    const payload = current.payload;
    this.#record({ task: payload.task, id: current.id, outcome: 'stub_received', payload });
    return { route: 'cloud_stub', receipt: current.id, received: payload };
  }

  audit() {
    this.#expireAudit(this.#clock());
    return this.#audit.prepare('SELECT * FROM dispatch_audit ORDER BY seq').all();
  }

  close() {
    this.#pending.clear();
    this.#audit.close();
  }
}

import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import Ajv from 'ajv';

const string = maxLength => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S' });
const validDraft = new Ajv().compile({
  type: 'object',
  additionalProperties: false,
  required: ['status', 'topic', 'claim', 'confidence', 'evidence', 'counterexample_note'],
  properties: {
    status: { const: 'pending' },
    topic: string(100),
    claim: string(600),
    confidence: { enum: ['low', 'medium', 'high'] },
    counterexample_note: string(600),
    retrieval: {
      type: 'object', additionalProperties: false, required: ['provider', 'retrieved_at', 'synthesis', 'searches'],
      properties: {
        provider: { const: 'Crossref' }, retrieved_at: string(40),
        synthesis: { enum: ['local_model', 'source_only'] },
        synthesis_issue: string(80),
        previous_retrieval: string(40),
        searches: {
          type: 'array', minItems: 1, maxItems: 4,
          items: {
            type: 'object', additionalProperties: false, required: ['query', 'count'],
            properties: { query: string(220), count: { type: 'integer', minimum: 0, maximum: 8 },
              unavailable: { type: 'boolean' }, issue: string(80) },
          },
        },
      },
    },
    evidence: {
      type: 'array', minItems: 1, maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['source_id', 'title', 'quote', 'relation'],
        properties: {
          source_id: string(100),
          title: string(160),
          quote: string(800),
          relation: { enum: ['supports', 'contradicts'] },
          url: { type: 'string', pattern: '^https://[^/\\s]+', maxLength: 800 },
        },
      },
    },
  },
});

const statuses = new Set(['pending', 'confirmed', 'refuted', 'parked']);
const webReviewStatuses = new Set(['confirmed', 'refuted', 'parked']);
const auditCodes = new Set(['forbidden_action', 'invalid_source', 'invalid_candidate']);
const blockedOperations = new Set(['confirm', 'write_persona', 'send_cloud', 'unknown']);
const unpackFinding = ({ draft, ...metadata }) => ({ ...JSON.parse(draft), ...metadata });

export function researchDatabase(state, filename) {
  const path = join(state, filename);
  for (const suffix of ['', '-wal', '-shm']) {
    const stat = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('Research database files must be regular files');
  }
  return path;
}

export class ResearchLedger {
  #db;

  constructor(filename, { readOnly = false } = {}) {
    this.#db = new DatabaseSync(filename, { readOnly });
    this.#db.exec('PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON');
    if (!readOnly) this.#db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS findings (
        id TEXT PRIMARY KEY, draft TEXT NOT NULL, status TEXT NOT NULL,
        version INTEGER NOT NULL, created_at INTEGER NOT NULL, reviewed_at INTEGER,
        CHECK (status IN ('pending','confirmed','refuted','parked'))
      );
      CREATE INDEX IF NOT EXISTS findings_graph_order ON findings (created_at DESC, id ASC);
      CREATE TABLE IF NOT EXISTS finding_audit (
        seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, finding_id TEXT NOT NULL, actor TEXT NOT NULL,
        action TEXT NOT NULL, from_status TEXT, to_status TEXT, note TEXT
      );
      CREATE INDEX IF NOT EXISTS finding_audit_order ON finding_audit (finding_id, seq DESC);
    `);
  }

  #audit(id, actor, action, at, before = null, after = null, note = null) {
    this.#db.prepare('INSERT INTO finding_audit VALUES (NULL, ?, ?, ?, ?, ?, ?, ?)')
      .run(at, id, actor, action, before, after, note);
  }

  #transaction(callback, write = true) {
    this.#db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = callback();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  recordBlocked(id, code, now = Date.now(), operation = null) {
    if (!auditCodes.has(code)) throw new TypeError('invalid_research_audit_code');
    const label = code === 'forbidden_action' && blockedOperations.has(operation) ? operation : null;
    this.#audit(id, 'research', code, now, null, null, label);
  }

  publishCandidate(id, draft, now = Date.now()) {
    if (!validDraft(draft) || !draft.evidence.some(item => item.relation === 'supports')) {
      this.recordBlocked(id, 'invalid_candidate', now);
      throw new TypeError('only_evidenced_pending_candidates_allowed');
    }
    return this.#transaction(() => {
      const stored = this.#db.prepare('SELECT draft FROM findings WHERE id=?').get(id);
      const payload = JSON.stringify(draft);
      if (stored) {
        if (stored.draft !== payload) throw new Error('conflicting_candidate_replay');
        return false;
      }
      this.#db.prepare("INSERT INTO findings VALUES (?, ?, 'pending', 1, ?, NULL)").run(id, payload, now);
      this.#audit(id, 'research', 'candidate_published', now, null, 'pending');
      return true;
    });
  }

  review({ id, version, status, note }, now = Date.now()) {
    return this.#review({ id, version, status, note }, statuses, 'local_operator', now).result === 'applied';
  }

  // The owner-only gateway authenticates this operation. Research tools receive no review method.
  reviewFromWeb({ id, version, status, note }, now = Date.now()) {
    return this.#review({ id, version, status, note }, webReviewStatuses, 'tailscale_owner', now);
  }

  #review({ id, version, status, note }, permittedStatuses, actor, now) {
    if (typeof id !== 'string' || !id.trim() || id.length > 256 || !permittedStatuses.has(status) ||
        !Number.isSafeInteger(version) || version < 1 || typeof note !== 'string' || !note.trim() || note.length > 600) {
      throw new TypeError('invalid_review');
    }
    return this.#transaction(() => {
      const previous = this.#db.prepare('SELECT status, version FROM findings WHERE id=?').get(id);
      if (!previous) return { result: 'not_found' };
      if (previous.version !== version) return { result: 'version_changed' };
      if (previous.status === status) return { result: 'same_status' };
      this.#db.prepare('UPDATE findings SET status=?, version=version+1, reviewed_at=? WHERE id=?')
        .run(status, now, id);
      this.#audit(id, actor, 'status_reviewed', now, previous.status, status, note.trim());
      const finding = unpackFinding(this.#db.prepare('SELECT * FROM findings WHERE id=?').get(id));
      return { result: 'applied', finding, audit: this.#auditRows(id) };
    });
  }

  read() {
    return this.#transaction(() => ({
      findings: this.#db.prepare('SELECT * FROM findings ORDER BY created_at DESC, id LIMIT 100').all()
        .map(unpackFinding),
      audit: this.#auditRows(),
    }), false);
  }

  #auditRows(id = null) {
    const select = 'SELECT * FROM finding_audit';
    const order = ' ORDER BY seq DESC LIMIT 100';
    return id === null ? this.#db.prepare(select + order).all() :
      this.#db.prepare(select + ' WHERE finding_id=?' + order).all(id);
  }

  finding(id, includeAudit = false) {
    return this.#transaction(() => {
      const row = this.#db.prepare('SELECT * FROM findings WHERE id=?').get(id);
      if (!row) return null;
      const finding = unpackFinding(row);
      if (includeAudit) finding.audit = this.#auditRows(id);
      return finding;
    }, false);
  }

  #page(after, topic, columns) {
    const topicMatch = "instr(lower(json_extract(draft, '$.topic')), lower(?)) > 0";
    const cursor = after === null ? null : this.#db.prepare(
      `SELECT created_at, id FROM findings WHERE id=? AND ${topicMatch}`,
    ).get(after, topic);
    if (after !== null && !cursor) return null;
    const select = `SELECT ${columns} FROM findings`;
    const conditions = [];
    const values = [];
    if (cursor) {
      conditions.push('created_at <= ? AND (created_at < ? OR id > ?)');
      values.push(cursor.created_at, cursor.created_at, cursor.id);
    }
    if (topic) {
      conditions.push(topicMatch);
      values.push(topic);
    }
    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    const order = ' ORDER BY created_at DESC, id ASC LIMIT 11';
    const entries = this.#db.prepare(select + where + order).all(...values);
    const findings = entries.slice(0, 10);
    return { findings, next: entries.length > findings.length ? findings.at(-1).id : null };
  }

  graphPage(after, topic = '') {
    return this.#page(after, topic, `id, status, json_extract(draft, '$.topic') AS topic,
      json_array_length(draft, '$.evidence') AS source_count`);
  }

  workbenchPage(after, topic) {
    return this.#transaction(() => {
      const page = this.#page(after, topic, '*');
      if (!page) return null;
      return { findings: page.findings.map(unpackFinding), next: page.next, audit: this.#auditRows() };
    }, false);
  }

  close() {
    this.#db.close();
  }
}

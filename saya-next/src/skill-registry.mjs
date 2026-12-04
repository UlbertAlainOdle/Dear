import { createHash } from 'node:crypto';
import { ResearchLedger } from './research-ledger.mjs';

const action = 'read_confirmed_finding';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function isSkillName(name) {
  return typeof name === 'string' && name.length <= 64 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(name);
}

function validateName(name) {
  if (!isSkillName(name)) throw new Error('Invalid skill name');
}

function validateDraft(draft) {
  if (!draft || !Array.isArray(draft.tools) || draft.tools.length !== 1 || draft.tools[0] !== action ||
      Object.keys(draft).length !== 3 || typeof draft.finding !== 'string' || !draft.finding.trim() ||
      draft.finding.length > 200) throw new Error('Expected one read-only research tool and a finding ID');
  validateName(draft.name);
}

function markdown({ name, finding }) {
  return `---\nname: ${name}\ndescription: Read a reviewed finding from the local research ledger.\n---\n\n` +
    `Read finding ${JSON.stringify(finding)} with the read-only research lookup. Show its status and sources.\n`;
}

export class SkillRegistry {
  #db;
  #approvals;
  #registered;
  #hasEnabledColumn;

  constructor(database, approvals, { readOnly = false } = {}) {
    this.#db = database;
    this.#approvals = approvals;
    if (!readOnly) database.exec(`
      CREATE TABLE IF NOT EXISTS skill_versions (
        name TEXT NOT NULL, version TEXT NOT NULL, draft TEXT NOT NULL, PRIMARY KEY (name, version)
      );
      CREATE TABLE IF NOT EXISTS active_skills (
        name TEXT PRIMARY KEY, version TEXT NOT NULL, generation INTEGER NOT NULL,
        FOREIGN KEY (name, version) REFERENCES skill_versions(name, version)
      );
    `);
    this.#registered = Boolean(database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='active_skills'").get());
    const hasColumn = () => database.prepare('PRAGMA table_info(active_skills)').all().some(({ name }) => name === 'enabled');
    if (!readOnly && !hasColumn()) {
      database.exec('BEGIN IMMEDIATE');
      try {
        if (!hasColumn()) database.exec('ALTER TABLE active_skills ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1))');
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    }
    this.#hasEnabledColumn = hasColumn();
  }

  #active(name) {
    if (!this.#registered) return null;
    const enabled = this.#hasEnabledColumn ? 'enabled' : '1 AS enabled';
    return this.#db.prepare(`SELECT version, generation, ${enabled} FROM active_skills WHERE name=?`).get(name);
  }

  #version(name, version) {
    const row = this.#db.prepare('SELECT draft FROM skill_versions WHERE name=? AND version=?').get(name, version);
    return row && JSON.parse(row.draft);
  }

  #base(name, active = this.#active(name)) {
    const parts = [name, active?.version ?? null, active?.generation ?? 0];
    if (active?.enabled === 0) parts.push(false);
    return hash(parts);
  }

  trial(draft, researchDatabase) {
    validateDraft(draft);
    const research = new ResearchLedger(researchDatabase, { readOnly: true });
    try {
      const finding = research.finding(draft.finding);
      if (finding?.status !== 'confirmed') throw new Error('The source finding must be confirmed');
      return { id: finding.id, status: finding.status, finding_version: finding.version,
        claim: finding.claim, sources: finding.evidence };
    } finally {
      research.close();
    }
  }

  propose(draft, researchDatabase, reason, expiresAt) {
    const finding = this.trial(draft, researchDatabase);
    const normalized = { name: draft.name, finding: draft.finding, tools: [action] };
    return this.#request(draft.name, {
      operation: 'enable', version: hash(normalized), draft: normalized, skill_md: markdown(normalized),
      finding_digest: hash(finding), finding_version: finding.finding_version,
    }, reason, expiresAt);
  }

  rollback(name, version, researchDatabase, reason, expiresAt) {
    validateName(name);
    const draft = this.#version(name, version);
    if (!draft) throw new Error('Unknown skill version');
    const finding = this.trial(draft, researchDatabase);
    return this.#request(name, { operation: 'rollback', version, skill_md: markdown(draft),
      finding_digest: hash(finding), finding_version: finding.finding_version }, reason, expiresAt);
  }

  requestChange({ name, revision, operation, version }, researchDatabase, reason, expiresAt) {
    validateName(name);
    if (!['enable', 'disable', 'rollback'].includes(operation)) return { result: 'invalid_transition' };
    const active = this.#active(name);
    if (!active) return { result: 'not_found' };
    if (revision !== this.#base(name, active)) return { result: 'version_changed' };
    if (operation === 'disable') {
      if (!active.enabled || active.version !== version) return { result: 'invalid_transition' };
      return { result: 'requested', approval: this.#request(name, { operation, version }, reason, expiresAt, active) };
    }
    if (operation === 'enable' ? active.enabled || active.version !== version : active.version === version) {
      return { result: 'invalid_transition' };
    }
    const draft = this.#version(name, version);
    if (!draft) return { result: 'version_not_found' };
    let finding;
    try { finding = this.trial(draft, researchDatabase); }
    catch (error) {
      if (error.message === 'The source finding must be confirmed') return { result: 'source_changed' };
      throw error;
    }
    const payload = { operation, version, ...(operation === 'enable' && { draft }), skill_md: markdown(draft),
      finding_digest: hash(finding), finding_version: finding.finding_version };
    return { result: 'requested', approval: this.#request(name, payload, reason, expiresAt, active) };
  }

  #request(name, payload, reason, expiresAt, active = this.#active(name)) {
    if (payload.operation !== 'disable' && active?.enabled && active.version === payload.version) {
      throw new Error('This skill version is already active');
    }
    return this.#approvals.request({
      kind: 'skill_draft', workspace: name, base: this.#base(name, active),
      reason, expires_at: expiresAt,
      diff: JSON.stringify({ previous_version: active?.version ?? null, ...payload }, null, 2),
    });
  }

  apply(id, researchDatabase) {
    const { approval } = this.#approvals.inspect(id);
    if (approval?.kind !== 'skill_draft') return false;
    const { workspace: name } = approval;
    const base = this.#base(name);
    return this.#approvals.applyDatabaseChange(id, { ...approval, base }, database => {
      const active = this.#active(name);
      if (this.#base(name, active) !== base) throw new Error('The active skill changed during approval');
      const data = JSON.parse(approval.diff);
      if (data.operation === 'disable') {
        const stopped = database.prepare('UPDATE active_skills SET enabled=0, generation=generation+1 WHERE name=? AND version=? AND enabled=1')
          .run(name, data.version);
        if (!stopped.changes) throw new Error('The active skill changed during approval');
        return;
      }
      const draft = data.operation === 'rollback' ? this.#version(name, data.version) : data.draft;
      const finding = this.trial(draft, researchDatabase);
      if (draft.name !== name || hash(draft) !== data.version || markdown(draft) !== data.skill_md ||
          hash(finding) !== data.finding_digest || !['enable', 'rollback'].includes(data.operation) ||
          (data.finding_version !== undefined && data.finding_version !== finding.finding_version)) {
        throw new Error('The approved skill or its source has changed');
      }
      database.prepare('INSERT OR IGNORE INTO skill_versions VALUES (?, ?, ?)')
        .run(name, data.version, JSON.stringify(draft));
      const enabled = data.operation === 'rollback' ? active?.enabled ?? 1 : 1;
      database.prepare(`INSERT INTO active_skills (name, version, generation, enabled) VALUES (?, ?, 1, ?)
        ON CONFLICT(name) DO UPDATE SET version=excluded.version, generation=generation+1, enabled=excluded.enabled`)
        .run(name, data.version, enabled);
    });
  }

  run(name, researchDatabase) {
    validateName(name);
    const active = this.#active(name);
    if (!active?.enabled) return null;
    return { version: active.version, ...this.trial(this.#version(name, active.version), researchDatabase) };
  }

  list() {
    if (!this.#registered) return [];
    const enabled = this.#hasEnabledColumn ? 'enabled' : '1 AS enabled';
    return this.#db.prepare(`SELECT name, version, generation, ${enabled} FROM active_skills ORDER BY name LIMIT 25`).all();
  }

  detail(name, { includeRequest = false, now = Date.now() } = {}) {
    validateName(name);
    const active = this.#active(name);
    if (!active) return null;
    const history = this.#db.prepare(`
      SELECT e.sequence, e.at, a.id AS approval_id, a.diff,
        (SELECT actor FROM approval_events WHERE id=a.id AND event='approved' AND sequence<e.sequence
          ORDER BY sequence DESC LIMIT 1) AS actor
      FROM approval_events AS e JOIN approvals AS a ON a.id=e.id
      WHERE a.kind='skill_draft' AND a.workspace=? AND e.event='applied'
      ORDER BY e.sequence DESC LIMIT 100`).all(name).map(({ diff, ...row }) => {
      const { operation, version, previous_version, finding_version } = JSON.parse(diff);
      return { ...row, operation, version, previous_version, finding_version };
    });
    const versions = this.#db.prepare('SELECT version, draft FROM skill_versions WHERE name=? ORDER BY rowid DESC').all(name)
      .map(({ version, draft }) => {
        const entry = JSON.parse(draft);
        validateDraft(entry);
        if (entry.name !== name || hash(entry) !== version) throw new Error('The registered skill version has changed');
        const last = history.find(row => row.version === version && row.operation !== 'disable');
        return { version, finding: entry.finding, tools: entry.tools, finding_version: last?.finding_version ?? null };
      });
    const revision = this.#base(name, active);
    const request = includeRequest && this.#db.prepare(`SELECT id, diff FROM approvals
      WHERE kind='skill_draft' AND workspace=? AND base=? AND state IN ('pending', 'approved') AND expires_at>?
      ORDER BY rowid DESC LIMIT 1`).get(name, revision, now);
    const detail = { name, ...active, revision, versions, history };
    if (request) {
      const { operation, version } = JSON.parse(request.diff);
      detail.request = { approval_id: request.id, operation, version };
    }
    return detail;
  }
}

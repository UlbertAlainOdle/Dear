import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const indirectQuestionWindow = 24 * 60 * 60 * 1000;
const indirectQuestionGap = 30 * 60 * 1000;

export class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export class TurnStore {
  constructor(filename) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, project_id TEXT, temporary INTEGER NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), commit_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL, content TEXT NOT NULL, assistant TEXT, status TEXT NOT NULL,
        created_at TEXT NOT NULL, UNIQUE(session_id, commit_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_turn ON turns(session_id) WHERE status='running';
      CREATE TABLE IF NOT EXISTS events (
        turn_id TEXT NOT NULL REFERENCES turns(id), sequence INTEGER NOT NULL, type TEXT NOT NULL,
        payload TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(turn_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS dialogue_actions (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id), kind TEXT NOT NULL,
        payload TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_preferences (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id), data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_question_suppression (
        key TEXT PRIMARY KEY, until INTEGER
      );
      CREATE TABLE IF NOT EXISTS indirect_memory_questions (
        turn_id TEXT PRIMARY KEY REFERENCES turns(id), asked_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS indirect_questions_by_time ON indirect_memory_questions(asked_at);
    `);
  }

  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  createSession({ project_id = null, temporary = false }) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)')
      .run(id, project_id, Number(temporary), new Date().toISOString());
    return this.session(id);
  }

  session(id) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id=?').get(id);
    if (!row) throw new HttpError(404, 'session_not_found');
    return { ...row, temporary: Boolean(row.temporary) };
  }

  listSessions() {
    return this.db.prepare('SELECT * FROM sessions ORDER BY created_at DESC, rowid DESC LIMIT 50').all()
      .map(row => ({ ...row, temporary: Boolean(row.temporary) }));
  }

  history(sessionId, { forModel = false } = {}) {
    this.session(sessionId);
    const publicLinkFor = !forModel && this.db.prepare(`SELECT json_extract(payload, '$.public_link') AS source
      FROM events WHERE turn_id=? AND type='turn.completed' LIMIT 1`);
    return this.db.prepare(`SELECT id, content, assistant, status, created_at FROM (
      SELECT rowid, id, content, assistant, status, created_at FROM turns
      WHERE session_id=? AND (?=0 OR NOT EXISTS (
        SELECT 1 FROM events AS terminal
        WHERE terminal.turn_id=turns.id AND terminal.type='turn.completed'
          AND json_extract(terminal.payload, '$.dialogue_control')=1
      )) ORDER BY rowid DESC LIMIT 100
    ) ORDER BY rowid`).all(sessionId, Number(forModel)).map(row => {
      const source = this.db.prepare("SELECT payload FROM events WHERE turn_id=? AND type='memory.sources' LIMIT 1")
        .get(row.id);
      const publicLink = publicLinkFor ? publicLinkFor.get(row.id)?.source : null;
      return {
        ...row, source_refs: source ? JSON.parse(source.payload).source_refs : [],
        ...(publicLink ? { public_link: JSON.parse(publicLink) } : {}),
      };
    });
  }

  graphReferences(sessionId) {
    const rows = this.db.prepare(`SELECT turns.content, events.payload FROM turns
      JOIN events ON events.turn_id=turns.id AND events.type='memory.sources'
      WHERE turns.session_id=? AND turns.status='completed' ORDER BY turns.rowid DESC, events.sequence
      LIMIT 100`).all(sessionId);
    const references = new Map();
    for (const row of rows) {
      for (const ref of JSON.parse(row.payload).source_refs) {
        if (!references.has(ref.memory_id)) references.set(ref.memory_id, {
          memory_id: ref.memory_id, version: ref.version, prompt: row.content.slice(0, 100),
        });
        if (references.size === 24) return [...references.values()];
      }
    }
    return [...references.values()];
  }

  getTurn(id) {
    const row = this.db.prepare('SELECT * FROM turns WHERE id=?').get(id);
    if (!row) throw new HttpError(404, 'turn_not_found');
    return row;
  }

  latestPublicLink(sessionId) {
    const row = this.db.prepare(`SELECT json_extract(events.payload, '$.public_link') AS source
      FROM turns JOIN events ON events.turn_id=turns.id AND events.type='turn.completed'
      WHERE turns.session_id=? AND json_type(events.payload, '$.public_link')='object'
      ORDER BY turns.rowid DESC LIMIT 1`).get(sessionId);
    return row && JSON.parse(row.source);
  }

  userMessage(sessionId, turnId, project) {
    const row = this.db.prepare(`
      SELECT turns.content, turns.created_at FROM turns JOIN sessions ON sessions.id=turns.session_id
      WHERE turns.id=? AND sessions.id=? AND sessions.temporary=0 AND sessions.project_id IS ?
    `).get(turnId, sessionId, project);
    return row ? { role: 'user', content: row.content.slice(0, 600), time: row.created_at } : null;
  }

  modelPreferences(sessionId) {
    const row = this.db.prepare('SELECT data FROM model_preferences WHERE session_id=?').get(sessionId);
    return row ? JSON.parse(row.data) : {};
  }

  rememberAction(sessionId, kind, payload) {
    this.db.prepare(`INSERT INTO dialogue_actions VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET kind=excluded.kind, payload=excluded.payload, expires_at=excluded.expires_at`)
      .run(sessionId, kind, JSON.stringify(payload), Date.now() + 600000);
  }

  pendingAction(sessionId) {
    const row = this.db.prepare('SELECT kind, payload, expires_at FROM dialogue_actions WHERE session_id=?').get(sessionId);
    if (!row) return undefined;
    if (row.expires_at <= Date.now()) {
      this.clearAction(sessionId);
      return undefined;
    }
    return { kind: row.kind, ...JSON.parse(row.payload) };
  }

  clearAction(sessionId) {
    this.db.prepare('DELETE FROM dialogue_actions WHERE session_id=?').run(sessionId);
  }

  memoryQuestionSuppressed(key) {
    return Boolean(this.db.prepare(`SELECT 1 FROM memory_question_suppression
      WHERE key=? AND (until IS NULL OR until>?)`).get(key, Date.now()));
  }

  indirectQuestionAvailable(now) {
    const { total, last } = this.db.prepare(`SELECT count(*) AS total, max(asked_at) AS last
      FROM indirect_memory_questions WHERE asked_at>?`).get(now - indirectQuestionWindow);
    return total < 2 && (last === null || now - last >= indirectQuestionGap);
  }

  completeControl(id, sessionId, text, {
    preference, reference, references, action, memoryQuestion, keepInModelHistory, receipt, maintenanceEvent, publicLink,
  } = {}) {
    return this.transaction(() => {
      const updated = this.db.prepare("UPDATE turns SET status='completed', assistant=? WHERE id=? AND status='running'")
        .run(text, id);
      if (!updated.changes) return false;
      if (action === null) this.clearAction(sessionId);
      else if (action) {
        const { kind, ...payload } = action;
        this.rememberAction(sessionId, kind, payload);
      }
      if (memoryQuestion) {
        this.db.prepare('DELETE FROM memory_question_suppression WHERE until<=?').run(Date.now());
        this.db.prepare(`INSERT INTO memory_question_suppression VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET until=excluded.until`).run(memoryQuestion.key, memoryQuestion.until);
        if (memoryQuestion.indirect) {
          const { askedAt } = memoryQuestion;
          this.db.prepare('DELETE FROM indirect_memory_questions WHERE asked_at<=?').run(askedAt - indirectQuestionWindow);
          this.db.prepare('INSERT INTO indirect_memory_questions VALUES (?, ?)').run(id, askedAt);
        }
      }
      if (preference) {
        const data = { ...this.modelPreferences(sessionId), ...preference };
        this.db.prepare(`INSERT INTO model_preferences VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET data=excluded.data`)
          .run(sessionId, JSON.stringify(data));
        this.clearAction(sessionId);
      }
      if (maintenanceEvent) {
        const revision = receipt?.version ?? (maintenanceEvent.evidence ? JSON.stringify(maintenanceEvent.evidence) : null);
        this.db.prepare('INSERT INTO memory_maintenance_audit VALUES (NULL, ?, ?, ?, NULL, ?, ?)')
          .run(maintenanceEvent.id, Date.now(), maintenanceEvent.action, id, revision);
      }
      const sources = references ?? (reference ? [reference] : []);
      if (sources.length) this.append(id, 'memory.sources', { source_refs: sources });
      this.append(id, 'assistant.message.delta', { delta: text });
      this.append(id, 'turn.completed', {
        dialogue_control: !keepInModelHistory,
        operation_receipt: preference ? { action: 'settings.updated', keys: Object.keys(preference) } : receipt,
        public_link: publicLink,
      });
      return true;
    });
  }

  submit(input, session) {
    if ((Object.hasOwn(input, 'project_id') && input.project_id !== session.project_id) ||
        (Object.hasOwn(input, 'temporary') && input.temporary !== session.temporary)) {
      throw new HttpError(409, 'session_scope_conflict');
    }
    const content = input.content.normalize('NFC');
    if (!content.trim()) throw new HttpError(400, 'empty_content');
    const fingerprint = createHash('sha256').update(JSON.stringify({
      content, project_id: session.project_id, temporary: session.temporary,
    })).digest('hex');
    return this.transaction(() => {
      const previous = this.db.prepare('SELECT * FROM turns WHERE session_id=? AND commit_id=?')
        .get(session.id, input.commit_id);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new HttpError(409, 'commit_conflict');
        return { turn: previous, duplicate: true };
      }
      if (this.db.prepare("SELECT 1 FROM turns WHERE session_id=? AND status='running'").get(session.id)) {
        throw new HttpError(409, 'turn_in_progress');
      }
      const id = randomUUID();
      this.db.prepare("INSERT INTO turns VALUES (?, ?, ?, ?, ?, NULL, 'running', ?)")
        .run(id, session.id, input.commit_id, fingerprint, content, new Date().toISOString());
      this.append(id, 'turn.started', {});
      return { turn: this.getTurn(id), duplicate: false };
    });
  }

  append(id, type, payload) {
    this.db.prepare(`INSERT INTO events (turn_id, sequence, type, payload, created_at)
      SELECT ?, COALESCE(MAX(sequence), -1) + 1, ?, ?, ? FROM events WHERE turn_id=?`)
      .run(id, type, JSON.stringify(payload), new Date().toISOString(), id);
  }

  appendWhileRunning(id, type, payload) {
    this.transaction(() => {
      if (this.getTurn(id).status === 'running') this.append(id, type, payload);
    });
  }

  finish(id, status, type, payload, assistant = null) {
    return this.transaction(() => {
      const result = this.db.prepare("UPDATE turns SET status=?, assistant=? WHERE id=? AND status='running'")
        .run(status, assistant, id);
      if (result.changes) this.append(id, type, payload);
      return Boolean(result.changes);
    });
  }

  recover() {
    const running = this.db.prepare("SELECT id FROM turns WHERE status='running'").all();
    for (const { id } of running) {
      this.finish(id, 'interrupted', 'turn.interrupted', { reason: 'process_restart' }, this.partialAnswer(id));
    }
    return running.length;
  }

  partialAnswer(id) {
    const deltas = this.db.prepare("SELECT payload FROM events WHERE turn_id=? AND type='assistant.message.delta' ORDER BY sequence")
      .all(id);
    return deltas.map(row => JSON.parse(row.payload).delta).join('') || null;
  }

  events(id, after = -1) {
    return this.db.prepare('SELECT * FROM events WHERE turn_id=? AND sequence>? ORDER BY sequence LIMIT 500')
      .all(id, after).map(row => ({
        turn_id: row.turn_id, sequence: row.sequence, type: row.type, created_at: row.created_at,
        public_payload: JSON.parse(row.payload), private_payload: null,
      }));
  }

  close() {
    this.db.close();
  }
}

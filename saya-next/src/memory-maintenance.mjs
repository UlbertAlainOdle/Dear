function findingRow({ payload, active, first_seen_at, last_seen_at }) {
  return { ...JSON.parse(payload), active: Boolean(active), first_seen_at, last_seen_at };
}

const unanswered = `NOT EXISTS (
  SELECT 1 FROM memory_maintenance_audit decision WHERE decision.finding_id=f.id
    AND decision.action IN ('clarified_equivalent','clarified_distinct','clarified_separate_time','clarified_overlap',
      'clarified_start_date','clarified_start_event','clarified_start_boundaries','clarified_meaning_and_start')
    AND decision.seq > coalesce((SELECT max(update_event.seq) FROM memory_maintenance_audit update_event
      WHERE update_event.finding_id=f.id AND update_event.action IN ('detected','detected_again','evidence_changed')), 0)
)`;

export class MemoryMaintenance {
  #store;
  #memory;
  #running;

  constructor(store, memory) {
    this.#store = store;
    this.#memory = memory;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_maintenance_scans (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, trigger TEXT NOT NULL,
        status TEXT NOT NULL, scanned INTEGER, eligible INTEGER, findings INTEGER
      );
      CREATE TABLE IF NOT EXISTS memory_maintenance_findings (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, project_id TEXT, payload TEXT NOT NULL,
        active INTEGER NOT NULL, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_maintenance_project ON memory_maintenance_findings(project_id, active, kind);
      CREATE TABLE IF NOT EXISTS memory_maintenance_audit (
        seq INTEGER PRIMARY KEY, finding_id TEXT NOT NULL REFERENCES memory_maintenance_findings(id),
        at INTEGER NOT NULL, action TEXT NOT NULL, scan_id INTEGER REFERENCES memory_maintenance_scans(id),
        turn_id TEXT REFERENCES turns(id), revision TEXT
      );
      CREATE INDEX IF NOT EXISTS memory_maintenance_audit_finding ON memory_maintenance_audit(finding_id, seq);
      CREATE TABLE IF NOT EXISTS memory_maintenance_comparisons (
        batch TEXT NOT NULL, case_id TEXT NOT NULL, at INTEGER NOT NULL,
        expected TEXT NOT NULL, actual TEXT NOT NULL, false_positive TEXT NOT NULL, false_negative TEXT NOT NULL,
        PRIMARY KEY (batch, case_id)
      );
    `);
  }

  scan(trigger) {
    if (this.#running) return this.#running;
    this.#running = this.#scan(trigger).finally(() => { this.#running = undefined; });
    return this.#running;
  }

  async settle() {
    await this.#running?.catch(() => {});
  }

  async #scan(trigger) {
    const db = this.#store.db;
    const at = Date.now();
    try {
      const result = await this.#memory.call('maintenance_scan');
      return this.#store.transaction(() => {
        const { scanned, eligible, findings, complete } = result;
        const status = complete ? 'complete' : 'partial';
        const scanId = db.prepare('INSERT INTO memory_maintenance_scans VALUES (NULL, ?, ?, ?, ?, ?, ?)')
          .run(at, trigger, status, scanned, eligible, findings.length).lastInsertRowid;
        const previous = new Map(db.prepare('SELECT * FROM memory_maintenance_findings').all().map(row => [row.id, row]));
        const mark = db.prepare('INSERT INTO memory_maintenance_audit VALUES (NULL, ?, ?, ?, ?, NULL, NULL)');
        const upsert = db.prepare(`INSERT INTO memory_maintenance_findings VALUES (?, ?, ?, ?, 1, ?, ?)
          ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, active=1, last_seen_at=excluded.last_seen_at`);
        for (const item of findings) {
          const payload = JSON.stringify(item);
          const old = previous.get(item.id);
          previous.delete(item.id);
          upsert.run(item.id, item.kind, item.project_id, payload, at, at);
          const event = !old ? 'detected' : !old.active ? 'detected_again' : old.payload !== payload ? 'evidence_changed' : null;
          if (event) mark.run(item.id, at, event, scanId);
        }
        if (complete) {
          const clear = db.prepare('UPDATE memory_maintenance_findings SET active=0 WHERE id=?');
          for (const item of previous.values()) {
            if (!item.active) continue;
            clear.run(item.id);
            mark.run(item.id, at, 'not_detected', scanId);
          }
        }
        return { status, scanned, eligible, findings: findings.length };
      });
    } catch (error) {
      db.prepare("INSERT INTO memory_maintenance_scans VALUES (NULL, ?, ?, 'failed', NULL, NULL, NULL)").run(at, trigger);
      throw error;
    }
  }

  questions(project) {
    return this.#store.db.prepare(`SELECT f.payload FROM memory_maintenance_findings f
      WHERE f.project_id IS ? AND f.active=1 AND f.kind IN ('conflict','expired','review') AND ${unanswered}
      ORDER BY f.kind, f.id LIMIT 64`)
      .all(project).map(({ payload }) => JSON.parse(payload));
  }

  recordEvaluation(batch, cases, at = Date.now()) {
    return this.#store.transaction(() => {
      const previous = this.#store.db.prepare('SELECT expected, actual FROM memory_maintenance_comparisons WHERE batch=? AND case_id=?');
      const write = this.#store.db.prepare(`INSERT INTO memory_maintenance_comparisons VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(batch, case_id) DO NOTHING`);
      const summary = { cases: cases.length, false_positive: 0, false_negative: 0 };
      for (const row of cases) {
        const expected = JSON.stringify(row.expected);
        const actual = JSON.stringify(row.actual);
        const saved = previous.get(batch, row.case);
        if (saved && (saved.expected !== expected || saved.actual !== actual)) throw new Error('comparison_batch_conflict');
        const falsePositive = row.actual.filter(kind => !row.expected.includes(kind));
        const falseNegative = row.expected.filter(kind => !row.actual.includes(kind));
        write.run(batch, row.case, at, expected, actual,
          JSON.stringify(falsePositive), JSON.stringify(falseNegative));
        summary.false_positive += falsePositive.length;
        summary.false_negative += falseNegative.length;
      }
      return summary;
    });
  }

  view(project) {
    const db = this.#store.db;
    return {
      unanswered_reviews: db.prepare(`SELECT count(*) AS total FROM memory_maintenance_findings f
        WHERE f.project_id IS ? AND f.active=1 AND f.kind='review' AND ${unanswered}`).get(project).total,
      scans: db.prepare('SELECT id, at, trigger, status FROM memory_maintenance_scans ORDER BY id DESC LIMIT 20').all(),
      counts: Object.fromEntries(db.prepare(`SELECT kind, count(*) AS total FROM memory_maintenance_findings
        WHERE project_id IS ? AND active=1 GROUP BY kind`).all(project).map(row => [row.kind, row.total])),
      findings: db.prepare(`SELECT payload, active, first_seen_at, last_seen_at FROM memory_maintenance_findings
        WHERE project_id IS ? ORDER BY active DESC, last_seen_at DESC, id LIMIT 100`).all(project).map(findingRow),
      audit: db.prepare(`SELECT audit.* FROM memory_maintenance_audit audit
        JOIN memory_maintenance_findings finding ON finding.id=audit.finding_id WHERE finding.project_id IS ?
        ORDER BY audit.seq DESC LIMIT 100`).all(project),
      evaluation_disagreements: db.prepare(`SELECT batch, case_id, at, false_positive, false_negative
        FROM memory_maintenance_comparisons WHERE false_positive<>'[]' OR false_negative<>'[]'
        ORDER BY at DESC, batch, case_id LIMIT 100`).all().map(row => ({
        ...row, false_positive: JSON.parse(row.false_positive), false_negative: JSON.parse(row.false_negative),
      })),
    };
  }
}

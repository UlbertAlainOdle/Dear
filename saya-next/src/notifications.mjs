import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { researchDatabase } from './research-ledger.mjs';

const minute = 60_000;
const day = 24 * 60 * minute;
const beijingOffset = 8 * 60 * minute;
const defaultPolicy = { lease: 90_000, deadline: 30 * minute, quiet: true, dailyLimit: 3 };
const reviewPolicy = { lease: 20_000, deadline: 45_000, quiet: false, dailyLimit: 10 };
const validId = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,95}$/u;
const validPath = /^\/research(?:#[a-zA-Z0-9][a-zA-Z0-9._-]{0,95})?$/u;
const recoveryId = /^recovery:[0-9]{1,16}$/u;
const researchId = /^research:[0-9]{1,16}$/u;
const validOffer = /^[a-f0-9-]{36}$/u;

function beijingTimeOfDay(now) {
  return (now + beijingOffset) % day;
}

export function isNotificationReceipt({ id, offer }) {
  return typeof id === 'string' && validId.test(id) &&
    typeof offer === 'string' && validOffer.test(offer);
}

export class NotificationStore {
  #db;
  #policy;
  #clock;

  constructor(state, { profile = 'default', clock = Date.now } = {}) {
    if (profile !== 'default' && profile !== 'review') throw new Error('Unknown notification profile');
    this.#policy = profile === 'review' ? reviewPolicy : defaultPolicy;
    this.#clock = clock;
    this.#db = new DatabaseSync(researchDatabase(state, 'notifications.sqlite3'));
    this.#db.exec(`
      PRAGMA busy_timeout=2000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS notification_desktop (
        id INTEGER PRIMARY KEY CHECK (id=1), last_seen_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, path TEXT NOT NULL, queued_at INTEGER NOT NULL,
        stage TEXT NOT NULL CHECK (stage IN ('queued','desktop','acknowledged','qq_mock')),
        dispatched_at INTEGER, offer TEXT, deadline INTEGER, shown_at INTEGER, acked_at INTEGER,
        qq_mock_at INTEGER, qq_mock_reason TEXT
      );
      CREATE TABLE IF NOT EXISTS research_inbox_reads (
        id TEXT PRIMARY KEY REFERENCES notifications(id), read_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS research_inbox_items (
        notice_id TEXT NOT NULL REFERENCES notifications(id),
        finding_id TEXT NOT NULL, topic TEXT NOT NULL,
        PRIMARY KEY(notice_id, finding_id)
      );
      CREATE INDEX IF NOT EXISTS notifications_by_stage ON notifications(stage, queued_at, id);
      CREATE INDEX IF NOT EXISTS notifications_by_dispatch ON notifications(dispatched_at);
      CREATE UNIQUE INDEX IF NOT EXISTS notifications_one_desktop ON notifications(stage) WHERE stage='desktop';
    `);
  }

  #transaction(action) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const value = action(this.#clock());
      this.#db.exec('COMMIT');
      return value;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #presence(now) {
    const lastSeen = this.#db.prepare('SELECT last_seen_at FROM notification_desktop WHERE id=1').get()?.last_seen_at;
    const expires = lastSeen === undefined ? null : lastSeen + this.#policy.lease;
    return { online: expires !== null && now < expires, last_seen_at: lastSeen ?? null, expires_at: expires };
  }

  enqueue({ id, title, path }) {
    if (typeof id !== 'string' || !validId.test(id) || typeof title !== 'string' ||
        !title.trim() || title.length > 80 || typeof path !== 'string' || !validPath.test(path)) {
      throw new TypeError('invalid_notification');
    }
    return Boolean(this.#db.prepare(`INSERT INTO notifications(id, title, path, queued_at, stage)
      VALUES (?, ?, ?, ?, 'queued') ON CONFLICT(id) DO NOTHING`).run(id, title, path, this.#clock()).changes);
  }

  enqueueResearch({ scheduledAt, findingId, topic }) {
    const id = `research:${scheduledAt}`;
    const path = `/research#${findingId}`;
    if (!Number.isSafeInteger(scheduledAt) || !researchId.test(id) ||
        typeof findingId !== 'string' || !validPath.test(path) ||
        typeof topic !== 'string' || !topic.trim() || topic.length > 100) {
      throw new TypeError('invalid_research_notification');
    }
    return this.#transaction(() => {
      this.enqueue({ id, title: '有新的研究待阅', path });
      const { changes } = this.#db.prepare(`INSERT INTO research_inbox_items VALUES (?, ?, ?)
        ON CONFLICT(notice_id, finding_id) DO NOTHING`).run(id, findingId, topic);
      if (changes) this.#db.prepare('DELETE FROM research_inbox_reads WHERE id=?').run(id);
      return Boolean(changes);
    });
  }

  enqueueRecoveryReview(scheduledAt, passed) {
    const id = `recovery:${scheduledAt}`;
    if (!Number.isSafeInteger(scheduledAt) || !recoveryId.test(id) || typeof passed !== 'boolean') {
      throw new TypeError('invalid_recovery_review_notification');
    }
    return this.enqueue({
      id, title: passed ? '备份恢复复核通过' : '备份恢复结果待检查', path: '/research#recovery-reviews',
    });
  }

  #mock(id, reason, now) {
    this.#db.prepare(`UPDATE notifications SET stage='qq_mock', dispatched_at=coalesce(dispatched_at, ?),
      qq_mock_at=?, qq_mock_reason=? WHERE id=?`).run(now, now, reason, id);
  }

  #isQuiet(now) {
    const hour = Math.floor(beijingTimeOfDay(now) / (60 * minute));
    return this.#policy.quiet && (hour >= 23 || hour < 8);
  }

  #route(now, presence) {
    if (this.#isQuiet(now)) return;
    const active = this.#db.prepare("SELECT id, deadline FROM notifications WHERE stage='desktop'").get();
    if (active) {
      if (!presence.online && (presence.expires_at ?? 0) < active.deadline) {
        this.#mock(active.id, 'windows_offline', now);
      } else if (now >= active.deadline) this.#mock(active.id, 'click_timeout', now);
      else return;
    }
    const startOfDay = now - beijingTimeOfDay(now);
    const { total } = this.#db.prepare(`SELECT count(*) AS total FROM notifications
      WHERE dispatched_at>=? AND dispatched_at<?`).get(startOfDay, startOfDay + day);
    if (total >= this.#policy.dailyLimit) return;
    const next = this.#db.prepare(`SELECT id FROM notifications WHERE stage='queued' AND id NOT GLOB 'recovery:*'
      ORDER BY queued_at, id LIMIT 1`).get();
    if (!next) return;
    if (!presence.online) {
      this.#mock(next.id, 'windows_offline', now);
      return;
    }
    this.#db.prepare(`UPDATE notifications SET stage='desktop', dispatched_at=?, offer=?, deadline=? WHERE id=?`)
      .run(now, randomUUID(), now + this.#policy.deadline, next.id);
  }

  tick() {
    this.#transaction(now => this.#route(now, this.#presence(now)));
  }

  heartbeat() {
    return this.#transaction(now => {
      this.#db.prepare(`INSERT INTO notification_desktop VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET last_seen_at=excluded.last_seen_at`).run(now);
      const presence = this.#presence(now);
      this.#route(now, presence);
      const offer = this.#db.prepare(`SELECT id, title, path, offer, deadline, shown_at FROM notifications
        WHERE stage='desktop' AND deadline>? AND (?=0 OR shown_at IS NOT NULL)`).get(now, Number(this.#isQuiet(now)));
      return { ...presence, offer: offer ?? null };
    });
  }

  receipt(action, { id, offer }) {
    return this.#transaction(now => {
      const row = this.#db.prepare('SELECT offer, stage, deadline FROM notifications WHERE id=?').get(id);
      if (!row || row.offer !== offer) return null;
      if (row.stage !== 'desktop') return row.stage;
      if (now >= row.deadline) return 'expired';
      if (action === 'shown') {
        this.#db.prepare('UPDATE notifications SET shown_at=coalesce(shown_at, ?) WHERE id=?').run(now, id);
        return 'desktop';
      }
      this.#db.prepare("UPDATE notifications SET stage='acknowledged', acked_at=? WHERE id=?").run(now, id);
      return 'acknowledged';
    });
  }

  status() {
    return {
      ...this.#presence(this.#clock()),
      notifications: this.#db.prepare(`SELECT id, title, queued_at, stage, dispatched_at, deadline, shown_at,
        acked_at, qq_mock_at, qq_mock_reason FROM notifications ORDER BY queued_at DESC, id DESC LIMIT 30`).all(),
    };
  }

  markResearchRead(id, revision) {
    if (typeof id !== 'string' || !(researchId.test(id) || recoveryId.test(id))) return false;
    return this.#transaction(now => {
      const found = this.#db.prepare('SELECT 1 FROM notifications WHERE id=?').get(id);
      if (!found) return false;
      const { total } = this.#db.prepare('SELECT count(*) AS total FROM research_inbox_items WHERE notice_id=?').get(id);
      if (total !== (revision ?? 0)) return 'changed';
      this.#db.prepare(`INSERT INTO research_inbox_reads(id, read_at) VALUES (?, ?)
        ON CONFLICT(id) DO NOTHING`).run(id, now);
      return true;
    });
  }

  close() {
    this.#db.close();
  }
}

export function unreadResearch(state) {
  const filename = researchDatabase(state, 'notifications.sqlite3');
  if (!existsSync(filename)) return [];
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000; BEGIN');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    const rows = db.prepare(`SELECT notice.id, notice.title, notice.path, notice.queued_at
      FROM notifications AS notice WHERE (notice.id GLOB 'research:[0-9]*' OR notice.id GLOB 'recovery:[0-9]*')
      ${tables.has('research_inbox_reads') ? 'AND NOT EXISTS (SELECT 1 FROM research_inbox_reads WHERE id=notice.id)' : ''}
      ORDER BY notice.queued_at DESC, notice.id DESC LIMIT 30`).all();
    const items = tables.has('research_inbox_items') && db.prepare(`SELECT finding_id AS id, topic
      FROM research_inbox_items WHERE notice_id=? ORDER BY rowid`);
    return rows.filter(row => (researchId.test(row.id) || recoveryId.test(row.id)) && validPath.test(row.path)).map(row => {
      const findings = items ? items.all(row.id).map(({ id, topic }) => ({ id, topic })) : [];
      return { ...row, revision: findings.length, findings };
    });
  } finally {
    db.close();
  }
}

import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

function field(value, name, maximum, optional = false) {
  if (optional && (value === undefined || value === '')) return '';
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    throw new Error('Invalid ' + name);
  }
  return value.trim().normalize('NFC');
}

function normalize(assets) {
  const role = assets?.assistant_role;
  const style = assets?.saya_style_settings;
  const profile = assets?.user_profile;
  if (!role || !style || !profile ||
      Object.keys(assets).some(key => !['assistant_role', 'saya_style_settings', 'user_profile'].includes(key)) ||
      Object.keys(role).some(key => !['name', 'instruction'].includes(key)) ||
      Object.keys(style).some(key => key !== 'instruction') ||
      Object.keys(profile).some(key => key !== 'preferred_name')) {
    throw new Error('Expected separate role, style and profile fields');
  }
  return {
    assistant_role: { name: field(role.name, 'assistant name', 60), instruction: field(role.instruction, 'role instruction', 800) },
    saya_style_settings: { instruction: field(style.instruction, 'style instruction', 800) },
    user_profile: { preferred_name: field(profile.preferred_name ?? undefined, 'preferred name', 60, true) },
  };
}

export function personaInstruction(assets) {
  const { assistant_role: role, saya_style_settings: style, user_profile: profile } = assets;
  return [
    '你是' + role.name + '。' + role.instruction,
    style.instruction,
    profile.preferred_name && '用户选择的称呼是' + JSON.stringify(profile.preferred_name) + '。按语境自然使用。',
  ].filter(Boolean).join('\n');
}

export class PersonaVersions {
  #db;

  constructor(filename, { readOnly = false } = {}) {
    for (const suffix of ['', '-wal', '-shm']) {
      const stat = lstatSync(filename + suffix, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw new Error('Persona database files must be regular files');
    }
    this.#db = new DatabaseSync(filename, { readOnly });
    this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    if (!readOnly) this.#db.exec([
      'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;',
      'CREATE TABLE IF NOT EXISTS revisions (id TEXT PRIMARY KEY, parent TEXT REFERENCES revisions(id), source TEXT NOT NULL, created_at TEXT NOT NULL, assets TEXT NOT NULL);',
      'CREATE TABLE IF NOT EXISTS activations (sequence INTEGER PRIMARY KEY, revision TEXT NOT NULL REFERENCES revisions(id), previous TEXT REFERENCES revisions(id), activated_at TEXT NOT NULL, reason TEXT NOT NULL);',
    ].join('\n'));
  }

  close() { this.#db.close(); }

  get(id) {
    const row = this.#db.prepare('SELECT * FROM revisions WHERE id=?').get(id);
    if (!row) throw new Error('Unknown persona revision');
    return { ...row, assets: JSON.parse(row.assets) };
  }

  active() {
    const row = this.#db.prepare('SELECT revision FROM activations ORDER BY sequence DESC LIMIT 1').get();
    return row ? this.get(row.revision) : undefined;
  }

  save(input, source) {
    const assets = normalize(input);
    const origin = field(source, 'revision source', 250);
    const parent = this.active()?.id ?? null;
    const id = createHash('sha256').update(JSON.stringify({ assets, origin, parent })).digest('hex');
    this.#db.prepare('INSERT OR IGNORE INTO revisions (id, parent, source, created_at, assets) VALUES (?, ?, ?, ?, ?)')
      .run(id, parent, origin, new Date().toISOString(), JSON.stringify(assets));
    return this.get(id);
  }

  activate(id, reason) {
    const note = field(reason, 'activation reason', 250);
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const revision = this.get(id);
      const previous = this.active()?.id ?? null;
      if (previous !== id) {
        this.#db.prepare('INSERT INTO activations (revision, previous, activated_at, reason) VALUES (?, ?, ?, ?)')
          .run(id, previous, new Date().toISOString(), note);
      }
      this.#db.exec('COMMIT');
      return revision;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  history() {
    return {
      active: this.active()?.id ?? null,
      revisions: this.#db.prepare('SELECT id, parent, source, created_at FROM revisions ORDER BY rowid').all(),
      activations: this.#db.prepare('SELECT * FROM activations ORDER BY sequence').all(),
    };
  }

  diff(id) {
    const revision = this.get(id);
    const earlier = revision.parent ? this.get(revision.parent).assets : {};
    return Object.entries(revision.assets).flatMap(([asset, fields]) =>
      Object.entries(fields).filter(([name, value]) => earlier[asset]?.[name] !== value)
        .map(([name, value]) => ({ file: asset + '.json', field: name, previous: earlier[asset]?.[name] ?? null, value })));
  }
}

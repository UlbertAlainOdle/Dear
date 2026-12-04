import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { researchDatabase } from './research-ledger.mjs';
import { SkillRegistry } from './skill-registry.mjs';

const ledgerNames = new Map([['workspace', 'supervision.sqlite3'], ['rehearsal', 'supervision-rehearsal.sqlite3']]);

export function approvalDatabase(state, scope) {
  const name = ledgerNames.get(scope);
  return name ? researchDatabase(state, name) : null;
}

function readLedger(state, scope, now) {
  const file = approvalDatabase(state, scope);
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000; BEGIN');
    const approvals = db.prepare(`
      SELECT id, kind, workspace, digest, expires_at,
        CASE WHEN state IN ('pending','approved') AND expires_at<=? THEN 'expired' ELSE state END AS display_state,
        (SELECT at FROM approval_events WHERE approval_events.id=approvals.id ORDER BY sequence DESC LIMIT 1) AS last_at
      FROM approvals
      ORDER BY CASE display_state WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 WHEN 'claimed' THEN 2 ELSE 3 END,
        last_at DESC, id
      LIMIT 25`).all(now);
    const pending = db.prepare("SELECT count(*) AS count FROM approvals WHERE state='pending' AND expires_at>?").get(now).count;
    const skills = new SkillRegistry(db, null, { readOnly: true }).list();
    db.exec('COMMIT');
    return { pending, approvals, skills };
  } finally {
    db.close();
  }
}

export function readSkill(file, name, includeRequest) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000; BEGIN');
    const skill = new SkillRegistry(db, null, { readOnly: true }).detail(name, { includeRequest });
    db.exec('COMMIT');
    return skill;
  } finally {
    db.close();
  }
}

export function readResearchOperations(state, now = Date.now()) {
  return {
    workspace: readLedger(state, 'workspace', now),
    rehearsal: readLedger(state, 'rehearsal', now),
  };
}

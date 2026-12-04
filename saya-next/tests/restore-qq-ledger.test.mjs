import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { testLab } from './lab.mjs';

const snapshot = fileURLToPath(new URL('../scripts/snapshot-lab.sh', import.meta.url));
const restore = fileURLToPath(new URL('../scripts/restore-lab-state.py', import.meta.url));
const ledgerPath = 'knowledge_base/qq/bridge.sqlite3';

test('QQ snapshot is opt-in and restoration keeps queued messages outside runtime state', async t => {
  const fixture = await testLab('stub');
  t.after(() => fixture.close());
  await fixture.start();
  await fixture.stop();
  const lab = join(fixture.root, 'lab');
  const missing = join(fixture.root, 'missing');
  assert.throws(() => execFileSync(snapshot, [lab, missing, '--include-qq-ledger'], { stdio: 'pipe' }));
  assert.equal(existsSync(missing), false);

  const source = join(lab, 'state', ledgerPath);
  mkdirSync(dirname(source), { recursive: true });
  const database = new DatabaseSync(source);
  try {
    database.exec(`
      CREATE TABLE inbox (id INTEGER PRIMARY KEY, state TEXT NOT NULL);
      INSERT INTO inbox VALUES (1, 'queued'), (2, 'sent'), (3, 'delivery_unknown');
    `);
  } finally {
    database.close();
  }

  const regular = join(fixture.root, 'regular');
  const included = join(fixture.root, 'included');
  const manifest = path => JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8'));
  execFileSync(snapshot, [lab, regular]);
  execFileSync(snapshot, [lab, included, '--include-qq-ledger']);
  assert.ok(!manifest(regular).files.some(file => file.path === 'state/' + ledgerPath));
  assert.ok(manifest(included).files.some(file => file.path === 'state/' + ledgerPath));

  const destination = join(fixture.root, 'restored');
  execFileSync('python3', [restore, included, destination]);
  assert.equal(existsSync(join(destination, 'state', ledgerPath)), false);
  const archived = join(destination, 'recovery', 'qq', 'bridge.sqlite3');
  assert.equal(statSync(archived).mode & 0o777, 0o400);
  const readback = new DatabaseSync(archived, { readOnly: true });
  try {
    assert.deepEqual(readback.prepare('SELECT state FROM inbox ORDER BY id').all().map(row => row.state),
      ['queued', 'sent', 'delivery_unknown']);
  } finally {
    readback.close();
  }
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const image = 'ollama/ollama@sha256:eeeb2fe136f3f4dcc32ac1a47098b1cdab2f5b0f5f1fe9c825782326676cc6d1';
const experiment = `
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const path = '/scratch/recovery.sqlite3';
const db = new DatabaseSync(path);
db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL');
db.exec("CREATE TABLE ledger (id INTEGER PRIMARY KEY, result BLOB); INSERT INTO ledger VALUES (1, 'committed')");
let code;
assert.throws(() => db.exec('BEGIN IMMEDIATE; INSERT INTO ledger VALUES (2, randomblob(2097152)); COMMIT'), error => {
  code = error.errcode;
  return code === 13;
});
db.close();
const reopened = new DatabaseSync(path, { readOnly: true });
try {
  assert.equal(reopened.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(reopened.prepare('SELECT id FROM ledger').all().map(row => row.id), [1]);
  console.log(JSON.stringify({ sqlite_error: code, committed_rows_after_reopen: 1, integrity_check: 'ok' }));
} finally {
  reopened.close();
}
`;

const output = execFileSync('docker', [
  'run', '--rm', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
  '--user', `${process.getuid()}:${process.getgid()}`, '--memory=128m', '--pids-limit=32',
  '--mount', `type=bind,src=${process.execPath},dst=/opt/node,readonly`,
  '--mount', 'type=tmpfs,dst=/scratch,tmpfs-size=1048576,tmpfs-mode=1777',
  '--entrypoint', '/opt/node', image, '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', experiment,
], { encoding: 'utf8', timeout: 20000 });
const receipt = JSON.parse(output);
assert.equal(receipt.integrity_check, 'ok');
console.log(JSON.stringify({ ...receipt, tmpfs_bytes: 1048576 }));

import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryMaintenance } from '../src/memory-maintenance.mjs';
import { TurnStore } from '../src/store.mjs';

process.umask(0o077);
const [batch, input] = process.argv.slice(2);
if (!/^[a-z0-9-]{1,80}$/u.test(batch ?? '') || !input) throw new Error('Expected a comparison batch and a JSONL file');
const root = realpathSync(process.env.SAYA_LAB_DIR);
const state = join(root, 'state');
if (!lstatSync(join(root, '.saya-synthetic-lab')).isFile() || realpathSync(state) !== state) {
  throw new Error('A prepared synthetic lab is required');
}
const filename = join(state, 'turns.sqlite3');
for (const suffix of ['', '-wal', '-shm']) {
  const stat = lstatSync(filename + suffix, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('Comparison audit database must be a regular file');
}
const allowed = new Set(['duplicate', 'conflict', 'review']);
const validKinds = kinds => Array.isArray(kinds) && kinds.length === new Set(kinds).size &&
  kinds.every(kind => allowed.has(kind));
const cases = readFileSync(input, 'utf8').trim().split('\n').map(line => JSON.parse(line));
if (!cases.length || new Set(cases.map(row => row.case)).size !== cases.length || !cases.every(row =>
  /^[a-z0-9-]{1,80}$/u.test(row.case) && validKinds(row.expected) && validKinds(row.actual))) {
  throw new Error('Invalid synthetic comparison result set');
}
const store = new TurnStore(filename);
try {
  console.log(JSON.stringify({ batch, ...new MemoryMaintenance(store).recordEvaluation(batch, cases) }));
} finally {
  store.close();
}

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ResearchLedger } from '../src/research-ledger.mjs';

const script = fileURLToPath(new URL('../scripts/supervisor.mjs', import.meta.url));

test('operator can trial, batch-review, enable and roll back a read-only skill', t => {
  const lab = mkdtempSync(join(tmpdir(), 'saya-skills-test-'));
  t.after(() => rmSync(lab, { recursive: true, force: true }));
  writeFileSync(join(lab, '.saya-synthetic-lab'), 'a'.repeat(40));
  mkdirSync(join(lab, 'state'));
  const research = new ResearchLedger(join(lab, 'state', 'research.sqlite3'));
  t.after(() => research.close());
  for (const id of ['first', 'second', 'pending']) {
    research.publishCandidate(id, {
      status: 'pending', topic: '合成实验', claim: `合成结论 ${id}`, confidence: 'low', counterexample_note: '固定样本',
      evidence: [{ source_id: id, title: '合成记录', quote: '合成引文', relation: 'supports', url: 'https://example.invalid/synthetic' }],
    });
    if (id !== 'pending') research.review({ id, version: 1, status: 'confirmed', note: '演练' });
  }
  const file = (name, body) => {
    const path = join(lab, `${name}.json`);
    writeFileSync(path, JSON.stringify(body));
    return path;
  };
  const invoke = (...args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], {
    encoding: 'utf8', env: { ...process.env, SAYA_LAB_DIR: lab },
  });
  const ok = (...args) => {
    const result = invoke(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const draft = finding => ({ name: 'local-research', tools: ['read_confirmed_finding'], finding });
  const firstPath = file('first', draft('first'));
  const secondPath = file('second', draft('second'));
  const unauthorized = file('unauthorized', { ...draft('first'), tools: ['write_persona'] });
  assert.match(invoke('skill-trial', unauthorized).stderr, /read-only research tool/);
  assert.match(invoke('skill-trial', file('pending', draft('pending'))).stderr, /must be confirmed/);
  assert.equal(ok('skill-trial', firstPath).id, 'first');
  const propose = path => ok('skill-propose', path, '验收演练', '10');
  const a = propose(firstPath);
  const b = propose(secondPath);
  const denied = propose(secondPath);
  assert.deepEqual(ok('pending').map(row => row.id), [a.id, b.id, denied.id]);
  assert.equal(ok('skill-run', 'local-research'), null);
  assert.equal(invoke('skill-apply', a.id).status, 1);
  const review = (...entries) => ok('review', file('review', entries.map(([{ id, digest }, decision]) => ({ id, digest, decision }))));
  assert.deepEqual(review([a, 'approved'], [b, 'approved'], [denied, 'denied']).reviewed, [a.id, b.id, denied.id]);
  assert.equal(ok('inspect', a.id).events.at(-1).actor, `local-uid:${userInfo().uid}`);
  assert.equal(invoke('skill-apply', denied.id).status, 1);
  assert.equal(ok('skill-apply', a.id).applied, true);
  assert.equal(invoke('skill-apply', a.id).status, 1);
  assert.equal(invoke('skill-apply', b.id).status, 1);
  const first = ok('skill-run', 'local-research');
  assert.equal(first.id, 'first');
  const replacement = propose(secondPath);
  review([replacement, 'approved']);
  assert.equal(research.review({ id: 'second', version: 2, status: 'refuted', note: '证据改变' }), true);
  assert.equal(invoke('skill-apply', replacement.id).status, 1);
  assert.equal(ok('inspect', replacement.id).approval.state, 'approved');
  assert.equal(ok('skill-run', 'local-research').id, 'first');
  assert.equal(research.review({ id: 'second', version: 3, status: 'confirmed', note: '重新独立核对' }), true);
  assert.match(invoke('skill-apply', replacement.id).stderr, /source has changed/);
  const fresh = propose(secondPath);
  review([fresh, 'approved']);
  assert.equal(ok('skill-apply', fresh.id).applied, true);
  assert.equal(ok('skill-run', 'local-research').id, 'second');
  const rollback = ok('skill-rollback', 'local-research', first.version, '回到前一版本', '10');
  review([rollback, 'approved']);
  assert.equal(ok('skill-apply', rollback.id).applied, true);
  assert.deepEqual(ok('skill-run', 'local-research'), first);
});

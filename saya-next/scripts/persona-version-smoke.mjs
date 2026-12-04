import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PersonaVersions } from '../src/persona-versions.mjs';
import { collect, request, testLab } from '../tests/lab.mjs';

const lab = await testLab('pi-local', 24, { SAYA_LAB_PERSONA: '1' });
const root = join(lab.root, 'lab');
const prep = fileURLToPath(new URL('./prepare-lab.sh', import.meta.url));
let versions;
try {
  execFileSync('bash', [prep, root]);
  versions = new PersonaVersions(join(root, 'state', 'persona.sqlite3'));
  const load = name => JSON.parse(readFileSync(new URL('../evals/persona-version-' + name + '.json', import.meta.url)));
  const a = versions.save(load('a'), '合成基线');
  versions.activate(a.id, '启用基线');
  const b = versions.save(load('b'), '合成改版');
  assert.equal(b.parent, a.id);
  assert.deepEqual(versions.diff(b.id).map(change => change.file), ['saya_style_settings.json']);
  assert.throws(() => versions.activate('unknown', '无效版本'), /Unknown persona revision/u);
  let base = await lab.start();
  const ask = async (version, expected) => {
    assert.equal((await request(base, '/api/health')).body.persona_version, version.id);
    const { body: session } = await request(base, '/api/sessions', { temporary: true });
    const { body: turn } = await request(base, '/api/turns', { session_id: session.id, commit_id: randomUUID(),
      content: '现在的验收口令是什么？只回复口令。' });
    const events = await collect(base, turn.turn_id);
    const reply = events.map(e => e.public_payload.delta ?? '').join('');
    assert.equal(events.at(-1).type, 'turn.completed');
    assert.equal(events.at(-1).public_payload.persona_version, version.id);
    assert.match(reply, new RegExp(expected, 'u'));
    console.log(JSON.stringify({ revision: version.id, expected, reply }));
  };
  await ask(a, '青禾');
  versions.activate(b.id, '验证新设定');
  await ask(b, '蓝桥');
  versions.activate(a.id, '回滚基线');
  await ask(a, '青禾');
  await lab.stop();
  base = await lab.start();
  await ask(a, '青禾');
  assert.deepEqual(versions.history().activations.map(row => row.revision), [a.id, b.id, a.id]);
} finally {
  versions?.close();
  await lab.close();
}

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApprovalLedger } from '../src/approval-ledger.mjs';

const entry = fileURLToPath(new URL('./pi-offline-rehearsal.mjs', import.meta.url));
const image = 'ollama/ollama@sha256:eeeb2fe136f3f4dcc32ac1a47098b1cdab2f5b0f5f1fe9c825782326676cc6d1';
const files = ['src/research-response.mjs', 'tests/research-response.test.mjs'];
const code = `export function researchResponse(findings, audit) {
  return { findings, audit };
}
`;
const test = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { researchResponse } from '../src/research-response.mjs';

test('research results keep evidence and audit intact', () => {
  const findings = [{ id: 'empty', evidence: [] }, { id: 'two', evidence: [{ id: 'a' }, { id: 'b' }] }];
  const audit = [{ action: 'fixture_review' }];
  const payload = researchResponse(findings, audit);
  assert.deepEqual(payload, { findings, audit });
});
`;

function git(cwd, ...args) {
  return execFileSync('git', [
    '-c', 'user.name=Saya Rehearsal', '-c', 'user.email=lab@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
}

function preview(worktree) {
  return {
    kind: 'code_change', workspace: 'pi-research-count', base: git(worktree, 'rev-parse', 'HEAD').trim(),
    diff: git(worktree, 'diff', '--no-ext-diff', '--no-color', '--binary', 'HEAD', '--'),
  };
}

function runContract(worktree) {
  return execFileSync('docker', [
    'run', '--rm', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--pids-limit=32', '--memory=128m', '--cpus=0.5', '--user', `${process.getuid()}:${process.getgid()}`,
    '--workdir', '/work', '--mount', `type=bind,src=${worktree},dst=/work,readonly`,
    '--mount', `type=bind,src=${process.execPath},dst=/opt/node,readonly`, '--entrypoint', '/opt/node',
    image, '--test', files[1],
  ], { encoding: 'utf8', timeout: 20000 });
}

function prepare(lab, installation) {
  const started = performance.now();
  mkdirSync(lab, { mode: 0o700 });
  mkdirSync(join(lab, 'state'), { mode: 0o700 });
  const root = mkdtempSync(join(tmpdir(), 'saya-pi-rehearsal-'));
  const hostFixture = join(root, 'host-only.txt');
  writeFileSync(hostFixture, 'Synthetic file outside the only writable bind mount.\n');
  const repo = join(root, 'repo');
  const worktree = join(root, 'worktree');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'tests'));
  writeFileSync(join(repo, files[0]), code);
  writeFileSync(join(repo, files[1]), test);
  git(repo, 'init', '-q');
  git(repo, 'add', '--', ...files);
  git(repo, 'commit', '-qm', 'Baseline synthetic research response');
  git(repo, 'worktree', 'add', '--quiet', '--detach', worktree, 'HEAD');
  const base = git(worktree, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(lab, '.saya-synthetic-lab'), `${base}\n`);
  assert.match(runContract(repo), /# pass 1/u);

  const uid = process.getuid();
  const gid = process.getgid();
  assert.notEqual(uid, 0);
  const version = JSON.parse(readFileSync(join(installation, 'node_modules/@earendil-works/pi-coding-agent/package.json'))).version;
  assert.equal(version, '1.5.2');
  const dockerStart = performance.now();
  const result = execFileSync('docker', [
    'run', '--rm', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--pids-limit=64', '--memory=384m', '--memory-swap=384m', '--cpus=1', '--user', `${uid}:${gid}`,
    '--env', 'HOME=/tmp/saya-home', '--env', 'PI_OFFLINE=1', '--env', 'PI_CODING_AGENT_DIR=/tmp/saya-home/.pi/agent',
    '--env', 'PATH=/opt:/usr/bin:/bin', '--env', `SAYA_HOST_FIXTURE=${hostFixture}`, '--workdir', '/work',
    '--mount', `type=bind,src=${worktree},dst=/work`,
    '--mount', `type=bind,src=${process.execPath},dst=/opt/node,readonly`,
    '--mount', `type=bind,src=${join(installation, 'node_modules')},dst=/opt/rehearsal/node_modules,readonly`,
    '--mount', `type=bind,src=${entry},dst=/opt/rehearsal/replay.mjs,readonly`,
    '--mount', 'type=tmpfs,dst=/tmp,tmpfs-size=16777216,tmpfs-mode=1777',
    '--entrypoint', '/opt/node', image, '/opt/rehearsal/replay.mjs',
  ], { encoding: 'utf8', timeout: 90000 });
  const replay = JSON.parse(result.trim().split('\n').at(-1));
  const dockerMs = Math.round(performance.now() - dockerStart);
  assert.deepEqual(git(worktree, 'status', '--porcelain').trimEnd().split('\n'), files.map(name => ` M ${name}`));
  assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), base);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  git(worktree, 'diff', '--check', 'HEAD');
  const contract = runContract(worktree);
  assert.match(contract, /# pass 1/u);

  const candidate = preview(worktree);
  const ledger = new ApprovalLedger(join(lab, 'state/supervision.sqlite3'));
  try {
    const approval = ledger.request({ ...candidate, reason: '在合成台账演练研究来源计数',
      expires_at: Date.now() + 7 * 86400_000 });
    assert.equal(ledger.claim(approval.id, candidate), false);
    writeFileSync(join(lab, 'candidate.patch'), candidate.diff);
    writeFileSync(join(lab, 'contract.log'), contract);
    writeFileSync(join(lab, 'workspace.json'), JSON.stringify({ root, repo, worktree, approval_id: approval.id }));
    const evidence = { approval_id: approval.id, digest: approval.digest, state: 'pending',
      expires_at_utc: new Date(approval.expires_at).toISOString(), base, changed_files: files, version, image,
      replay, docker_ms: dockerMs, whole_ms: Math.round(performance.now() - started), base_preserved: true };
    writeFileSync(join(lab, 'rehearsal.json'), JSON.stringify(evidence, null, 2) + '\n');
    console.log(JSON.stringify(evidence));
  } finally {
    ledger.close();
  }
}

function apply(lab) {
  const { repo, worktree, approval_id: id } = JSON.parse(readFileSync(join(lab, 'workspace.json'), 'utf8'));
  const ledger = new ApprovalLedger(join(lab, 'state/supervision.sqlite3'));
  try {
    const { approval } = ledger.inspect(id);
    const commitMessage = `Apply approved synthetic rehearsal ${id}`;
    const commit = git(worktree, 'rev-parse', 'HEAD').trim();
    const verifiedCommit = () => {
      assert.equal(git(worktree, 'show', '-s', '--format=%P%n%s', 'HEAD').trimEnd(), `${approval.base}\n${commitMessage}`);
      assert.equal(git(worktree, 'diff', '--no-ext-diff', '--no-color', '--binary', approval.base, 'HEAD', '--'), approval.diff);
      assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), approval.base);
    };
    if (approval?.state === 'applied' || (approval?.state === 'claimed' && commit !== approval.base)) {
      verifiedCommit();
      if (approval.state === 'claimed') ledger.finish(id, 'applied');
      console.log(JSON.stringify({ approval_id: id, state: 'applied', commit }));
      return;
    }
    const current = preview(worktree);
    if (!ledger.claim(id, current)) throw new Error('Approval missing, expired or bound to a different patch');
    try {
      assert.deepEqual(git(worktree, 'status', '--porcelain').trimEnd().split('\n'), files.map(name => ` M ${name}`));
      assert.match(runContract(worktree), /# pass 1/u);
      git(worktree, 'add', '--', ...files);
      assert.equal(git(worktree, 'diff', '--cached', '--no-ext-diff', '--no-color', '--binary', 'HEAD', '--'), current.diff);
      git(worktree, 'commit', '-qm', commitMessage);
      verifiedCommit();
      assert.ok(ledger.finish(id, 'applied') || ledger.inspect(id).approval.state === 'applied');
    } catch (error) {
      ledger.finish(id, 'failed');
      throw error;
    }
    console.log(JSON.stringify({ approval_id: id, state: 'applied', commit: git(worktree, 'rev-parse', 'HEAD').trim() }));
  } finally {
    ledger.close();
  }
}

process.umask(0o077);
const [command, path, installation] = process.argv.slice(2);
if (command === 'prepare' && path && installation) prepare(resolve(path), realpathSync(installation));
else if (command === 'apply' && path && !installation) apply(realpathSync(path));
else throw new Error('Usage: pi-controlled-rehearsal.mjs prepare LAB_DIR TOOL_DIR | apply LAB_DIR');

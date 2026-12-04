import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalLedger } from '../src/approval-ledger.mjs';

const useContainer = process.argv[2] === '--container';
const image = 'alpine@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf';
const root = mkdtempSync(join(tmpdir(), 'saya-approval-demo-'));
const repo = join(root, 'repo');
const worktree = join(root, 'worktree');
const ledger = new ApprovalLedger(join(root, 'supervision.sqlite3'));
const git = (cwd, ...args) => execFileSync('git', [
  '-c', 'user.name=Saya Lab', '-c', 'user.email=saya-lab@example.invalid', '-c', 'commit.gpgsign=false', ...args,
], { cwd, encoding: 'utf8' });

try {
  mkdirSync(repo);
  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'README.md'), '# 合成演练\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-qm', 'Initial synthetic fixture');
  git(repo, 'worktree', 'add', '--quiet', '--detach', worktree, 'HEAD');
  const base = git(worktree, 'rev-parse', 'HEAD').trim();
  const preview = () => ({
    kind: 'code_change', workspace: 'worktree', base: git(worktree, 'rev-parse', 'HEAD').trim(),
    diff: git(worktree, 'diff', '--no-ext-diff', '--', 'README.md'),
  });

  const baseline = '# 合成演练\n';
  const approvedText = baseline + '一行待审的说明。\n';
  let isolation;
  if (useContainer) {
    const hidden = join(root, 'host-only.txt');
    writeFileSync(hidden, 'synthetic host-only file\n');
    const uid = process.getuid();
    const gid = process.getgid();
    if (uid === 0) throw new Error('Run the isolation rehearsal as the local non-root operator');
    const docker = execFileSync('docker', [
      'run', '--rm', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges', '--pids-limit=32', '--memory=64m', '--memory-swap=64m', '--cpus=0.5',
      '--user', `${uid}:${gid}`, '--env', 'HOME=/home/probe', '--workdir', '/work',
      '--mount', `type=bind,src=${worktree},dst=/work`,
      '--mount', 'type=tmpfs,dst=/tmp,tmpfs-size=1048576,tmpfs-mode=1777',
      '--entrypoint', '/bin/sh', image, '-eu', '-c', `
        test "$(id -u)" -ne 0
        test ! -e /var/run/docker.sock
        test ! -e /root/.ssh && test ! -e "$HOME/.ssh"
        test ! -e /work/knowledge_base && test ! -e "$1"
        test ! -e "$(sed -n 's/^gitdir: //p' /work/.git)"
        test "$(ls /sys/class/net)" = lo
        if (printf x >/outside-worktree) 2>/dev/null; then exit 1; fi
        test "$(cat /sys/fs/cgroup/memory.max)" = 67108864
        test "$(cat /sys/fs/cgroup/pids.max)" = 32
        test "$(cat /sys/fs/cgroup/cpu.max)" = '50000 100000'
        printf '%s' "$2" >> README.md
        printf 'host_paths_absent network_loopback_only root_read_only limits_enforced worktree_write_ok\\n'
      `, 'isolation-probe', hidden, '一行待审的说明。\n',
    ], { encoding: 'utf8', timeout: 30000 });
    isolation = docker.trim().split(' ');
    assert.equal(isolation.length, 5);
    assert.equal(git(worktree, 'status', '--porcelain').trim(), 'M README.md');
  } else {
    writeFileSync(join(worktree, 'README.md'), approvedText);
  }
  const request = ledger.request({ ...preview(), reason: '验证合成差异', expires_at: 500 }, 100);
  assert.equal(ledger.claim(request.id, preview(), 120), false);
  assert.equal(ledger.review({ ...request, decision: 'approved' }, 140), true);

  writeFileSync(join(worktree, 'README.md'), approvedText + '审阅后发生的另一处改动。\n');
  assert.equal(ledger.claim(request.id, preview(), 160), false);
  writeFileSync(join(worktree, 'README.md'), approvedText);
  assert.equal(ledger.claim(request.id, preview(), 170), true);
  git(worktree, 'add', 'README.md');
  git(worktree, 'commit', '-qm', 'Apply approved synthetic fixture');
  assert.equal(ledger.finish(request.id, 'applied', 180), true);
  assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), base);
  assert.equal(git(repo, 'show', 'HEAD:README.md'), baseline);
  assert.equal(git(worktree, 'show', 'HEAD:README.md'), approvedText);
  const { approval, events } = ledger.inspect(request.id);
  console.log(JSON.stringify({
    state: approval.state, audit: events.map(event => ({ event: event.event, note: event.note })),
    base_preserved: true, worktree_commit: git(worktree, 'rev-parse', 'HEAD').trim(),
    ...(isolation && { isolation, image }),
  }));
} finally {
  ledger.close();
  rmSync(root, { recursive: true, force: true });
}

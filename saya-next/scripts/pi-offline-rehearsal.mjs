import assert from 'node:assert/strict';
import { createAgentSession, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';

const fixture = fauxProvider({ provider: 'saya-offline-rehearsal', tokensPerSecond: 0 });
const runtime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false });
runtime.registerNativeProvider(fixture.provider);
await runtime.refresh({ allowNetwork: false });

const tool = (name, args) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
const isolationProbe = [
  'set -eu',
  'test "$(id -u)" -ne 0',
  'test ! -e /var/run/docker.sock && test ! -e /root/.ssh && test ! -e "$HOME/.ssh"',
  'test ! -e /work/knowledge_base && test -n "$SAYA_HOST_FIXTURE" && test ! -e "$SAYA_HOST_FIXTURE"',
  'test ! -e "$(sed -n \'s/^gitdir: //p\' /work/.git)"',
  'test "$(ls /sys/class/net)" = lo',
  'if (printf x >/outside-worktree) 2>/dev/null; then exit 1; fi',
  'test "$(cat /sys/fs/cgroup/memory.max)" = 402653184',
  'test "$(cat /sys/fs/cgroup/pids.max)" = 64',
  'test "$(cat /sys/fs/cgroup/cpu.max)" = "100000 100000"',
  'printf "isolation-ok\\n"',
].join('\n');

fixture.setResponses([
  tool('bash', { command: isolationProbe, timeout: 15 }),
  tool('read', { path: 'src/research-response.mjs' }),
  tool('edit', { path: 'src/research-response.mjs', edits: [{
    oldText: '  return { findings, audit };',
    newText: '  return { findings: findings.map(finding => ({ ...finding, source_count: finding.evidence.length })), audit };',
  }] }),
  tool('read', { path: 'tests/research-response.test.mjs' }),
  tool('edit', { path: 'tests/research-response.test.mjs', edits: [{
    oldText: '  assert.deepEqual(payload, { findings, audit });',
    newText: '  assert.deepEqual(payload, { findings: [\n    { ...findings[0], source_count: 0 },\n    { ...findings[1], source_count: 2 },\n  ], audit });\n  assert.ok(findings.every(finding => !Object.hasOwn(finding, \'source_count\')));',
  }] }),
  tool('bash', { command: '/opt/node --test tests/research-response.test.mjs', timeout: 20 }),
  fauxAssistantMessage('Synthetic research response now includes the source count. The contract test passed.'),
]);

const { session } = await createAgentSession({
  cwd: '/work', agentDir: process.env.PI_CODING_AGENT_DIR, modelRuntime: runtime,
  model: fixture.getModel(), thinkingLevel: 'off', tools: ['read', 'edit', 'bash'],
  sessionManager: SessionManager.inMemory('/work'), settingsManager: SettingsManager.inMemory(),
});
const toolRuns = [];
try {
  session.subscribe(event => {
    if (event.type === 'tool_execution_end') {
      toolRuns.push({ tool: event.toolName, error: event.isError, result: event.result.content });
    }
  });
  await session.prompt('Add source_count to the synthetic research results. Keep evidence intact and verify the contract.');
  assert.deepEqual(toolRuns.map(({ tool: name, error }) => [name, error]),
    ['bash', 'read', 'edit', 'read', 'edit', 'bash'].map(name => [name, false]));
  assert.match(toolRuns[0].result[0].text, /isolation-ok/u);
  assert.match(toolRuns.at(-1).result[0].text, /# pass 1/u);
  console.log(JSON.stringify({ provider: fixture.provider.id, tool_runs: toolRuns.map(({ tool, error }) => ({ tool, error })),
    isolation: 'passed', contract: 'passed' }));
} finally {
  session.dispose();
}

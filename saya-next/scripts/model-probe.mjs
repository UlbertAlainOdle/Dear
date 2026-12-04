import assert from 'node:assert/strict';
import { events, request, testLab } from '../tests/lab.mjs';

const question = '根据记忆，测试茶杯叫什么？只回答记录中的杯名。';
const lab = await testLab('pi-local');
try {
  const base = await lab.start();
  const { body: session } = await request(base, '/api/sessions', { project_id: 'tea' });
  let passed = 0;
  let source;
  for (let run = 0; run < 3; run++) {
    const expected = run === 2 ? '云杉杯' : '蓝叶杯';
    if (run === 2) {
      assert.ok(source);
      const endpoint = `/api/sessions/${session.id}`;
      const { body: preview } = await request(base, `${endpoint}/revision-preview`, {
        memory_id: source.memory_id, version: source.version, content: '测试茶杯叫云杉杯。',
      });
      assert.equal(preview.status, 'preview');
      const { body: correction } = await request(base, `${endpoint}/revision-confirm`, { confirmation_token: preview.confirmation_token });
      assert.equal(correction.status, 'applied');
    }
    const started = performance.now();
    const { body, status } = await request(base, '/api/turns', {
      session_id: session.id, commit_id: `local-synthetic-${run}`, content: question,
    });
    assert.equal(status, 202);
    let answer = '', first, terminal, suppliedMemory = false;
    for await (const event of events(base, body.turn_id, -1, 65000)) {
      if (event.type === 'memory.sources') {
        suppliedMemory = true;
        source = event.public_payload.source_refs[0];
      }
      if (event.type === 'assistant.message.delta') {
        answer += event.public_payload.delta;
        if (answer.trim()) first ??= performance.now();
      }
      terminal = event.type;
    }
    const correct = terminal === 'turn.completed' && suppliedMemory && answer.includes(expected);
    if (correct) passed++;
    console.log(JSON.stringify({ run: run + 1, first_ms: first ? Math.round(first-started) : null,
      total_ms: Math.round(performance.now()-started), terminal, supplied_memory: suppliedMemory, expected, answer: answer.trim(), correct }));
  }
  if (passed !== 3) process.exitCode = 1;
} finally {
  await lab.close();
}

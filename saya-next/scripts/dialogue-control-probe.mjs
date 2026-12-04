import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { events, request, testLab } from '../tests/lab.mjs';

const lab = await testLab('pi-local');
try {
  const base = await lab.start();
  const { body: session } = await request(base, '/api/sessions', { project_id: 'tea' });
  const prompts = [
    '测试茶杯现在叫琥珀杯。', '以后都这么记', '把模型温度调到0.3', '改吧',
    '把回复上限调到384 token', '确认设置', '当前模型设置',
    '只回答记录里的名字：测试茶杯叫什么？',
    '根据记忆，测试茶杯叫什么？只回答记录中的杯名。',
  ];
  for (const [index, content] of prompts.entries()) {
    const turn = await request(base, '/api/turns', { session_id: session.id, commit_id: randomUUID(), content });
    assert.equal(turn.status, 202);
    let answer = '';
    let terminal;
    let supplied_memory = false;
    for await (const event of events(base, turn.body.turn_id, -1, 30000)) {
      answer += event.public_payload.delta ?? '';
      supplied_memory ||= event.type === 'memory.sources';
      terminal = event.type;
    }
    const correct = index < 7 ? null : supplied_memory && answer.includes('琥珀杯');
    console.log(JSON.stringify({ content, answer, terminal, supplied_memory, correct }));
    assert.equal(terminal, 'turn.completed');
    if (correct === false) process.exitCode = 1;
  }
} finally {
  await lab.close();
}

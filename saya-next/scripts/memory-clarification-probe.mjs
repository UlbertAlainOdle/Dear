import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { events, request, testLab } from '../tests/lab.mjs';

const lab = await testLab('pi-local');
let base;
const open = async (project_id = 'tea', temporary = false) =>
  (await request(base, '/api/sessions', { project_id, temporary })).body;

async function ask(session, content, check) {
  const { body, status } = await request(base, '/api/turns', { session_id: session.id, commit_id: randomUUID(), content });
  assert.equal(status, 202);
  let answer = '';
  let refs = [];
  let terminal;
  for await (const event of events(base, body.turn_id, -1, 30_000)) {
    answer += event.public_payload.delta ?? '';
    if (event.type === 'memory.sources') refs = event.public_payload.source_refs;
    terminal = event;
  }
  const control = terminal.public_payload.dialogue_control === true;
  const correct = check ? terminal.type === 'turn.completed' && check({ answer, control, refs }) : null;
  console.log(JSON.stringify({
    content, answer, terminal: terminal.type, dialogue_control: control, source_count: refs.length, correct,
  }));
  if (correct === false) process.exitCode = 1;
  return refs[0];
}

try {
  base = await lab.start();
  const tea = await open();
  const statement = '我的测试茶杯叫琥珀杯。';
  const resolution = '以后都这样';
  await ask(tea, '如果测试茶杯叫琥珀杯。', ({ control }) => !control);
  await ask(await open('tea', true), statement, ({ control, refs }) => !control && !refs.length);
  await ask(tea, statement, ({ answer, control, refs }) => control && /蓝叶杯.*琥珀杯.*以后/u.test(answer) && refs.length === 1);
  await ask(tea, resolution, ({ answer }) => /改成.*琥珀杯.*改吧/u.test(answer));
  await lab.stop();
  base = await lab.start();
  await ask(tea, '改吧', ({ answer }) => /已经改好.*琥珀杯/u.test(answer));
  const reading = await open();
  const current = await ask(reading, '测试茶杯叫什么？只回答杯名。', ({ answer, control, refs }) =>
    !control && /琥珀杯/u.test(answer) && !/蓝叶杯/u.test(answer) && refs.length === 1);
  const evidence = await request(base, `/api/sessions/${reading.id}/source?${new URLSearchParams(current)}`);
  assert.equal(evidence.body.revision_message.content, statement);
  assert.equal(evidence.body.revision_resolution.content, resolution);

  for (const content of ['周末提醒默认用桌面通知。', '周末提醒的默认方式是站内消息。']) {
    await ask(tea, `请记住，${content}`, ({ answer }) => answer.includes('记吧'));
    await ask(tea, '记吧', ({ answer }) => answer.includes('记好了'));
  }
  const preference = await open();
  await ask(preference, '周末提醒一般从哪儿收？', ({ answer, refs }) =>
    /两种说法/u.test(answer) && /桌面通知/u.test(answer) && /站内消息/u.test(answer) && refs.length === 2);
  await ask(preference, '就用站内消息吧', ({ answer }) => /桌面通知.*改成.*站内消息/u.test(answer));
  await ask(preference, '改吧', ({ answer }) => /已经改好.*站内消息/u.test(answer));
  await ask(await open(), '周末提醒的默认方式是什么？只回答方式。', ({ answer, control, refs }) =>
    !control && /站内消息/u.test(answer) && !/桌面通知/u.test(answer) && refs.length === 1);

  // A normal conversation sample outside the supported single-value wording.
  await ask(await open(), '我周末想从桌面看提醒，站内消息太容易忘了。');
} finally {
  await lab.close();
}

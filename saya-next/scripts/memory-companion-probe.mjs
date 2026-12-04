import assert from 'node:assert/strict';
import { collect, request, testLab } from '../tests/lab.mjs';

const lab = await testLab('stub');
let n = 0;
try {
  let base = await lab.start();
  const session = async (project_id, temporary = false) =>
    (await request(base, '/api/sessions', { project_id, temporary })).body;
  const ask = async (owner, content) => {
    const { status, body } = await request(base, '/api/turns', {
      session_id: owner.id, commit_id: `companion-probe-${++n}`, content,
    });
    assert.equal(status, 202);
    const events = await collect(base, body.turn_id);
    assert.equal(events.at(-1).type, 'turn.completed');
    return {
      answer: events.map(event => event.public_payload.delta ?? '').join(''),
      ref: events.find(event => event.type === 'memory.sources')?.public_payload.source_refs[0],
    };
  };
  const target = await session('tea');
  const elsewhere = await session('other');
  const temporary = await session('tea', true);
  const direct = await ask(target, '测试茶杯叫什么？');
  const paraphrases = [];
  for (const prompt of ['我用来装温水的那个容器叫什么？', '那个用来喝水的器皿是什么名字？', '请说说测试茶杯叫什么？']) {
    const result = await ask(target, prompt);
    paraphrases.push({ prompt, matched: Boolean(direct.ref && result.ref?.memory_id === direct.ref.memory_id) });
  }
  const sourceParams = new URLSearchParams({ memory_id: direct.ref.memory_id, version: direct.ref.version });
  const endpoint = `/api/sessions/${target.id}`;
  const original = await request(base, `${endpoint}/source?${sourceParams}`);
  const crossProject = await request(base, `/api/sessions/${elsewhere.id}/source?${sourceParams}`);
  const temporaryRecall = await ask(temporary, '测试茶杯叫什么？');
  const lostPreference = '青穗贴纸';
  const told = await ask(target, `请记住，我用${lostPreference}做项目标签。`);
  const fresh = await session('tea');
  const reported = await ask(fresh, '我用什么贴纸做项目标签？');
  const { body: preview } = await request(base, `${endpoint}/revision-preview`, {
    memory_id: direct.ref.memory_id, version: direct.ref.version, content: '测试茶杯叫云杉杯。',
  });
  const confirm = await request(base, `${endpoint}/revision-confirm`, { confirmation_token: preview.confirmation_token });
  await lab.stop();
  base = await lab.start();
  const updated = await ask(await session('tea'), '测试茶杯叫什么？');
  const staleSource = await request(base, `${endpoint}/source?${sourceParams}`);
  const { body: storedChat } = await request(base, `${endpoint}/history`);
  console.log(JSON.stringify({
    known_fact: direct.answer.includes('蓝叶杯'),
    original_quote: original.body.message.content,
    paraphrases,
    private_scope: crossProject.status === 404,
    temporary_has_no_recall: !temporaryRecall.ref,
    conversation_kept: storedChat.some(turn => turn.content.includes(lostPreference)),
    remember_request_recalled_after_session_switch: reported.answer.includes(lostPreference),
    save_turn_offered_confirmation: /确认保存/u.test(told.answer),
    revision_confirmed: confirm.body.status === 'applied',
    correction_available_after_restart_in_new_session: updated.answer.includes('云杉杯'),
    old_source_reference_rejected: staleSource.status === 409,
  }, null, 2));
} finally {
  await lab.close();
}

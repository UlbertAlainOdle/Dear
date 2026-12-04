import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { events, request, testLab } from '../tests/lab.mjs';

const fixture = JSON.parse(await readFile(new URL('../evals/indirect-preferences.json', import.meta.url)));
const adapter = process.env.SAYA_LAB_MODEL_URL ? 'pi-local' : 'stub';

for (const { topic, initial, cases } of fixture) {
  for (const sample of cases) {
    const lab = await testLab(adapter);
    try {
      const base = await lab.start();
      const { body: session } = await request(base, '/api/sessions', { project_id: 'tea' });
      async function ask(content) {
        const { status, body } = await request(base, '/api/turns', {
          session_id: session.id, commit_id: randomUUID(), content,
        });
        assert.equal(status, 202);
        let answer = '';
        let reference;
        let terminal;
        for await (const event of events(base, body.turn_id, -1, 30_000)) {
          answer += event.public_payload.delta ?? '';
          reference ??= event.public_payload.source_refs?.[0];
          terminal = event;
        }
        assert.equal(terminal.type, 'turn.completed', content);
        return { answer, reference, control: terminal.public_payload.dialogue_control === true,
          receipt: terminal.public_payload.operation_receipt };
      }
      assert.match((await ask(`请记住，${initial}`)).answer, /要我保存/u);
      const original = (await ask('记吧')).reference;
      assert.ok(original, initial);
      const source = (ref) => request(base, `/api/sessions/${session.id}/source?${new URLSearchParams(ref)}`);
      const result = await ask(sample.message);
      const asked = result.control && /[？?]/u.test(result.answer);
      assert.equal((await source(original)).status, 200, 'Question or advice must not change memory');
      assert.equal(result.receipt, undefined);
      const correct = sample.ask === null ? !asked : asked && (sample.clarify
        ? sample.clarify.options.every(option => result.answer.includes(option))
        : result.answer.includes(`「${sample.ask}」`));
      let confirmed = null;
      let followup;
      if (sample.ask && correct) {
        if (sample.clarify) {
          const premature = await ask('改吧');
          assert.match(premature.answer, /还不知道/u);
          assert.equal(premature.receipt, undefined);
          assert.equal((await source(original)).status, 200);
          followup = await ask(sample.clarify.answer);
          assert.equal(followup.receipt, undefined);
          if (!sample.clarify.lasting) assert.match(followup.answer, /这次.*还是以后/u);
        }
        const draft = sample.clarify?.lasting ? followup : await ask('以后都这样');
        assert.match(draft.answer, /改吧/u, sample.id);
        assert.equal(draft.receipt, undefined);
        assert.equal((await source(original)).status, 200, 'Preview must not change memory');
        const changed = await ask('改吧');
        assert.equal(changed.reference?.memory_id, original.memory_id);
        assert.deepEqual(changed.receipt, {
          action: 'memory.revised', memory_id: original.memory_id, version: changed.reference.version,
        });
        assert.equal((await source(original)).status, 409);
        const { status, body: current } = await source(changed.reference);
        assert.equal(status, 200);
        assert.equal(current.text, `${topic}默认用${sample.ask}。`);
        assert.equal(current.revision_message.content, sample.clarify?.answer ?? sample.message);
        confirmed = true;
      } else {
        const later = await ask('改吧');
        assert.match(later.answer, /没有待确认/u, sample.id);
        assert.equal((await source(original)).status, 200);
      }
      console.log(JSON.stringify({
        ...sample, answer: result.answer, followup: followup?.answer, asked, correct, confirmed, adapter,
      }));
    } finally {
      await lab.close();
    }
  }
}

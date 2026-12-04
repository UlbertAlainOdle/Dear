import assert from 'node:assert/strict';
import test from 'node:test';
import { keepListeningSpecific, listeningSituation } from '../src/companionship.mjs';

test('generic companionship is grounded in the setback the user described', () => {
  const listening = listeningSituation('稿子提交失败两次了，我很泄气。先听听我，别给建议。');
  assert.deepEqual(listening, { detail: '稿子提交失败两次了', feelings: '很泄气' });
  assert.match(keepListeningSpecific('我在。', listening), /提交失败两次.*很泄气/u);
  const draft = '连着两次提交都失败，难怪你会泄气。我听着。';
  assert.equal(keepListeningSpecific(draft, listening), draft);
  assert.match(keepListeningSpecific('我在。', listeningSituation('今天项目做砸了，我暂时不想听建议。')), /项目做砸/u);
  assert.match(keepListeningSpecific('我在。', listeningSituation('我刚把方案重写第三遍，先别帮我优化，我只是有点累。')), /重写第三遍.*累/u);
});

test('a concrete request for advice or explicit short format stays on the usual reply path', () => {
  for (const prompt of [
    '稿子提交失败了，先听听我怎么回事，然后请给我一个检查办法。',
    '现在我想处理提交失败。只给我一个检查。',
    '今天先只回一句「我在」，别列要点。',
    '稿子提交失败了，能帮我排查一下吗？',
    '「稿子提交失败了」这句当示例，先别分析。',
  ]) {
    assert.equal(listeningSituation(prompt), null, prompt);
    assert.equal(keepListeningSpecific('回复格式按本轮要求。', listeningSituation(prompt)), '回复格式按本轮要求。');
  }
});

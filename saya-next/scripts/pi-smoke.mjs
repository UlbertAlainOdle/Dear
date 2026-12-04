import assert from 'node:assert/strict';
import { runPiFaux } from '../src/model.mjs';

const deltas = [];
await runPiFaux({
  content: '还记得测试杯吗？', memories: [{ text: '测试杯叫蓝叶杯。' }],
  signal: new AbortController().signal, emit: delta => deltas.push(delta),
});
assert.match(deltas.join(''), /蓝叶杯/u);
assert.ok(deltas.length > 1);
console.log(`Pi v1.5.2 streamed ${deltas.length} deltas with the offline faux provider.`);

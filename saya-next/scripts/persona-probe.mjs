import { readFile } from 'node:fs/promises';
import { runPiLocal } from '../src/model.mjs';

const cases = JSON.parse(await readFile(new URL('../evals/persona-baseline.json', import.meta.url), 'utf8'));
const model = process.env.SAYA_LAB_MODEL_ID;
for (let run = 1; run <= 3; run += 1) {
  for (const { id, prompt } of cases) {
    let answer = '';
    const completion = await runPiLocal({
      content: prompt, memories: [], signal: AbortSignal.timeout(65000),
      emit: delta => { answer += delta; },
    });
    const text = answer.trim();
    console.log(JSON.stringify({
      model, run, case: id, answer: text, ...completion,
      contains_56: id === 'disagreement' ? /\b56\b/u.test(text) : null,
    }));
  }
}

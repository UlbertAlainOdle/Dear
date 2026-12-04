import { readFile } from 'node:fs/promises';
import { localEndpoint, localFetch } from '../src/model.mjs';

const endpoint = localEndpoint(process.env.SAYA_LAB_MODEL_URL);
const send = localFetch(endpoint);
const backend = process.env.SAYA_BENCH_BACKEND;
const model = process.env.SAYA_LAB_MODEL_ID;
if (!backend || !model) throw new TypeError('Set SAYA_BENCH_BACKEND and SAYA_LAB_MODEL_ID');
const cases = JSON.parse(await readFile(new URL('../evals/backend-smoke.json', import.meta.url), 'utf8'));

async function probe({ id, prompt, expected }) {
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const response = await send(`${endpoint}/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(90000),
    body: JSON.stringify({
      model, temperature: 0, max_tokens: 160, stream: true, stream_options: { include_usage: true },
      messages: [
        { role: 'system', content: '用简洁中文完成任务。只输出要求的 JSON 对象。' },
        { role: 'user', content: `${prompt}\n/no_think` },
      ],
    }),
  });
  if (!response.ok) throw new Error(`Benchmark HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  let answer = '';
  let first;
  let done = false;
  let completionTokens;
  let partial = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (partial + chunk).split('\n');
    partial = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6).trimEnd();
      if (data === '[DONE]') {
        done = true;
        continue;
      }
      const result = JSON.parse(data);
      const delta = result.choices?.[0]?.delta?.content;
      if (typeof delta === 'string') {
        answer += delta;
        if (answer.trim()) first ??= performance.now();
      }
      if (result.usage) completionTokens = result.usage.completion_tokens;
    }
  }
  if (!done) throw new Error('Benchmark stream ended before [DONE]');
  const finished = performance.now();
  let parsed = null;
  try { parsed = JSON.parse(answer); } catch { /* Keep the original answer for review. */ }
  const valid = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  return {
    case: id, timestamp: startedAt, first_ms: first === undefined ? null : Math.round(first - started),
    total_ms: Math.round(finished - started), completion_tokens: completionTokens ?? null,
    json_object: valid, correct: valid && Object.keys(parsed).length === Object.keys(expected).length &&
      Object.entries(expected).every(([key, value]) => parsed[key] === value), answer,
  };
}

await probe(cases[0]);
for (const concurrency of [1, 2]) {
  for (let run = 1; run <= 3; run += 1) {
    for (const sample of cases) {
      const waveStart = performance.now();
      const wave = await Promise.all(Array.from({ length: concurrency }, () => probe(sample)));
      const waveMs = Math.round(performance.now() - waveStart);
      for (const [index, result] of wave.entries()) {
        console.log(JSON.stringify({ backend, model, run, concurrency, index, wave_ms: waveMs, ...result }));
      }
    }
  }
}

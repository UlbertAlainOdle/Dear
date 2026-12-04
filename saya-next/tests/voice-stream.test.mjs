import assert from 'node:assert/strict';
import test from 'node:test';
import { setupVoice } from '../web/voice.js';

test('voice playback splits a PCM read larger than the worklet buffer', async t => {
  const audio = Buffer.alloc(34 * 48000);
  for (let i = 0; i < audio.length; i++) audio[i] = i % 251;

  const chunks = [];
  let headers;
  let finished = false;
  const player = {
    async read(response) {
      headers = response.headers;
      for await (const chunk of response.body) chunks.push(chunk);
    },
    async finish() { finished = true; },
    async close() {},
  };
  const profile = { engine: 'qwen3-tts-1.7b-base', volume: 1 };
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === '/api/voice/profile') return Response.json(profile);
    assert.equal(url, '/api/voice/stream');
    return new Response(audio, { headers: {
      'X-Audio-Format': 's16le', 'X-Audio-Sample-Rate': '24000', 'X-Audio-Playback-Rate': '1',
    } });
  });
  globalThis.window = { AudioContext: class {}, addEventListener() {}, SayaPCMPlayer: { async create() { return player; } } };
  t.after(() => { delete globalThis.window; });
  const speak = { textContent: '朗读回复' };
  const status = { textContent: '' };
  const voice = setupVoice({ mute: { checked: false }, record: {}, speak, status });
  await voice.speakReply('合成播放测试。');

  assert.equal(finished, true);
  assert.equal(status.textContent, '');
  assert.equal(headers.get('X-Audio-Format'), 's16le');
  assert.equal(headers.get('X-Audio-Sample-Rate'), '24000');
  assert.equal(headers.get('X-Audio-Playback-Rate'), '1');
  assert.ok(chunks.length > 1 && chunks.every(chunk => chunk.length <= 32 * 1024));
  assert.deepEqual(Buffer.concat(chunks), audio);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';
import { speechFixturePmx } from '../tests/fixtures/mmd-model.mjs';

const root = new URL('../../', import.meta.url);
const local = name => readFileSync(new URL(name, root));

const voice = local('plans/results/2026-11-19-qwen-omni/neutral.wav');
assert.equal(voice.toString('ascii', 0, 4), 'RIFF');
let pcm;
for (let start = 12; start + 8 <= voice.length;) {
  const kind = voice.toString('ascii', start, start + 4);
  const size = voice.readUInt32LE(start + 4);
  if (kind === 'fmt ') {
    assert.deepEqual([voice.readUInt16LE(start + 8), voice.readUInt16LE(start + 10),
      voice.readUInt32LE(start + 12), voice.readUInt16LE(start + 22)], [1, 1, 24000, 16]);
  }
  if (kind === 'data') { pcm = voice.subarray(start + 8, start + 8 + size); break; }
  start += 8 + size + (size % 2);
}
assert.ok(pcm?.length > 48000);
const energyThreshold = .020;
const bytesPer10Ms = 480;
let audioOnsetMs;
for (let start = 0; start + bytesPer10Ms <= pcm.length; start += bytesPer10Ms) {
  let sum = 0;
  for (let offset = start; offset < start + bytesPer10Ms; offset += 2) {
    sum += (pcm.readInt16LE(offset) / 32768) ** 2;
  }
  if (Math.sqrt(sum / (bytesPer10Ms / 2)) >= energyThreshold) {
    audioOnsetMs = start / 48;
    break;
  }
}
assert.ok(Number.isFinite(audioOnsetMs));

const js = 'text/javascript';
const assets = new Map([
  ['/', ['text/html', '<!doctype html><meta charset="UTF-8"><title>MMD lab</title><canvas width="320" height="240"></canvas><script src="/three.js"></script><script src="/mmd-parser.js"></script><script src="/mmd-loader.js"></script><script src="/pcm-player.js"></script>']],
  ['/three.js', [js, local('Code/static/libs/three-r106/three.min.js')]],
  ['/mmd-parser.js', [js, local('Code/static/libs/three-r106/mmdparser.min.js')]],
  ['/mmd-loader.js', [js, local('Code/static/libs/three-r106/MMDLoader.js')]],
  ['/pcm-player.js', [js, local('Code/static/js/pcm_voice_player.js')]],
  ['/static/js/pcm_voice_worklet.js', [js, local('Code/static/js/pcm_voice_worklet.js')]],
  ['/mmd-presentation.js', [js, local('saya-next/web/mmd-presentation.js')]],
  ['/speech.pcm', ['application/octet-stream', pcm]],
  ['/MMD/speech-fixture.pmx', ['application/octet-stream', speechFixturePmx()]],
]);

const seconds = Number(process.argv[2] ?? '60');
assert.ok(Number.isSafeInteger(seconds) && seconds >= 10 && seconds <= 120);
const server = createServer((request, response) => {
  const asset = assets.get(new URL(request.url, 'http://127.0.0.1').pathname);
  if (request.method !== 'GET' || !asset) { response.writeHead(404).end(); return; }
  response.writeHead(200, { 'Content-Type': asset[0], 'X-Content-Type-Options': 'nosniff' });
  response.end(asset[1]);
});
await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.SAYA_LAB_CHROMIUM,
    args: ['--autoplay-policy=no-user-gesture-required', '--use-gl=angle', '--use-angle=swiftshader'],
  });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const modelHttp = page.waitForResponse(response => response.url().endsWith('/MMD/speech-fixture.pmx'));
  const result = await page.evaluate(async duration => {
    const { followSpeech, bindMouthMorphs } = await import('/mmd-presentation.js');
    const loader = new THREE.MMDLoader();
    loader.meshBuilder.materialBuilder.build = () => new THREE.MeshBasicMaterial({
      color: 0xe08977, skinning: true, morphTargets: true, side: THREE.DoubleSide,
    });
    const mesh = await new Promise((resolve, reject) => loader.load('/MMD/speech-fixture.pmx', resolve, undefined, reject));
    const apply = bindMouthMorphs(mesh);
    const renderer = new THREE.WebGLRenderer({ canvas: document.querySelector('canvas'), preserveDrawingBuffer: true });
    renderer.setSize(320, 240);
    const scene = new THREE.Scene();
    scene.add(mesh);
    const camera = new THREE.OrthographicCamera(-1.5, 1.5, 1.125, -1.125, .1, 10);
    camera.position.z = 3;
    apply({ mouth: 0, emotion: 'happy' });
    renderer.render(scene, camera);
    const closedHappyFrame = renderer.domElement.toDataURL();
    apply({ mouth: 0, emotion: 'neutral' });
    renderer.render(scene, camera);
    const expressionChangesPixels = renderer.domElement.toDataURL() !== closedHappyFrame;
    const pcmBytes = new Uint8Array(await fetch('/speech.pcm').then(response => response.arrayBuffer()));
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const run = async (length, abortOnSpeech = false) => {
      const control = new AbortController();
      const player = await window.SayaPCMPlayer.create({ playback_rate: 1, volume: 1, stream_buffer_seconds: .16 }, control.signal);
      const bytes = length * 48000;
      let pushed = 0;
      const stream = new ReadableStream({
        pull(controller) {
          if (pushed >= bytes) { controller.close(); return; }
          const offset = pushed % pcmBytes.length;
          const chunk = pcmBytes.slice(offset, offset + Math.min(8192, bytes - pushed));
          pushed += chunk.length;
          controller.enqueue(chunk);
        },
      });
      const response = new Response(stream, { headers: { 'X-Audio-Sample-Rate': '24000', 'X-Audio-Format': 's16le' } });
      const marks = [];
      let firstMotion;
      let smileApplied = false;
      let changedPixels = false;
      let stopMs;
      let abortTimer;
      const start = performance.now();
      const unbind = followSpeech(player, 'happy', state => {
        apply(state);
        renderer.render(scene, camera);
        marks.push(performance.now());
        if (state.mouth <= .035 || firstMotion !== undefined) return;
        firstMotion = performance.now();
        smileApplied = mesh.morphTargetInfluences[mesh.morphTargetDictionary['笑い']] === .25;
        changedPixels = renderer.domElement.toDataURL() !== closedHappyFrame;
        if (abortOnSpeech) abortTimer = setTimeout(() => {
          const before = performance.now();
          control.abort();
          stopMs = performance.now() - before;
        }, 120);
      });
      try {
        await player.read(response);
        if (!control.signal.aborted) await player.finish();
      } finally {
        clearTimeout(abortTimer);
        unbind();
        await player.close();
      }
      const frames = marks.slice(1).map((mark, index) => mark - marks[index]).sort((a, b) => a - b);
      const p95 = frames[Math.ceil(frames.length * .95) - 1];
      await sleep(30);
      return { playback_ms: player.metrics.firstPlaybackSeconds === null ? null : player.metrics.firstPlaybackSeconds * 1000,
        mouth_ms: firstMotion === undefined ? null : firstMotion - player.startedAt, elapsed_ms: performance.now() - start,
        frames: marks.length, p95_frame_ms: p95 ?? null, underruns: player.metrics.underruns,
        smile_applied: smileApplied, changed_pixels: changedPixels, aborted: control.signal.aborted,
        stop_ms: stopMs ?? null, final_weights: [...mesh.morphTargetInfluences] };
    };
    const gl = renderer.getContext();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const backend = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    const full = await run(duration);
    const interrupted = await run(6, true);
    const memory = { geometries: renderer.info.memory.geometries, textures: renderer.info.memory.textures };
    renderer.dispose();
    mesh.geometry.dispose();
    mesh.material.dispose();
    return { requested_seconds: duration, backend, memory, expressionChangesPixels, full, interrupted };
  }, seconds);
  result.model_fetch_status = (await modelHttp).status();
  assert.equal(result.model_fetch_status, 200);
  for (const run of [result.full, result.interrupted]) {
    assert.ok(run.playback_ms !== null && run.mouth_ms !== null, JSON.stringify(run));
    run.mouth_minus_worklet_start_ms = Math.round((run.mouth_ms - run.playback_ms) * 100) / 100;
    run.mouth_after_fixture_onset_estimate_ms = Math.round((run.mouth_ms - run.playback_ms - audioOnsetMs) * 100) / 100;
    assert.ok(Math.abs(run.mouth_after_fixture_onset_estimate_ms) < 250, JSON.stringify(run));
    assert.ok(run.smile_applied && run.changed_pixels);
    assert.deepEqual(run.final_weights, [0, 0]);
  }
  assert.equal(result.full.aborted, false);
  assert.equal(result.interrupted.aborted, true);
  assert.equal(result.expressionChangesPixels, true);
  assert.ok(result.interrupted.stop_ms < 100);
  result.fixture_audio_onset_ms = audioOnsetMs;
  result.fixture_audio_onset_rms = energyThreshold;
  console.log(JSON.stringify(result, null, 2));
} finally {
  try { await browser?.close(); } finally { await new Promise(resolve => server.close(resolve)); }
}

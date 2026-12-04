const targetRate = 16000;
const maximumSeconds = 60;
const sampleText = '博士，你终于回来了。我一直在等你。先坐下来，慢慢告诉我今天发生了什么。';

function wavFromChunks(chunks, inputRate) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const length = Math.min(targetRate * maximumSeconds, Math.floor(total * targetRate / inputRate));
  const output = new ArrayBuffer(44 + length * 2);
  const view = new DataView(output);
  const label = (offset, value) => [...value].forEach((letter, i) => view.setUint8(offset + i, letter.charCodeAt(0)));
  label(0, 'RIFF');
  view.setUint32(4, output.byteLength - 8, true);
  label(8, 'WAVE');
  label(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  label(36, 'data');
  view.setUint32(40, length * 2, true);

  const samples = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    samples.set(chunk, offset);
    offset += chunk.length;
  }
  const ratio = inputRate / targetRate;
  for (let i = 0; i < length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.max(start + 1, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += samples[j];
    const average = sum / (end - start);
    view.setInt16(44 + 2 * i, Math.max(-1, Math.min(1, average)) * 32767, true);
  }
  return output;
}

function boundedPcmResponse(response) {
  if (!response.body) return response;
  // A single browser read can exceed the audio worklet's buffer capacity.
  const chunkSize = 32 * 1024;
  const body = response.body.pipeThrough(new TransformStream({
    transform(bytes, controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        controller.enqueue(bytes.subarray(offset, offset + chunkSize));
      }
    },
  }));
  return new Response(body, { headers: response.headers });
}

export function setupVoice({ input, lastReply, replyMood, mute, record, speak, status, preview, onPlayback,
  showRecording = active => { record.textContent = active ? '停止录音' : '录音'; },
}) {
  let recording;
  let speech;
  let voiceProfile;
  if (speak) speak.title = '朗读当前会话最新一条回复（Saya 音色）';
  if (preview) preview.profile.textContent = 'Saya 音色';
  void fetch('/api/voice/profile').then(async response => {
    if (!response.ok) return;
    const profile = await response.json();
    if (profile.engine !== 'qwen3-tts-1.7b-base') return;
    voiceProfile = profile;
    const names = { original: 'Saya 原版参考音色', archive: 'Saya 音色（旧版朗读作参考）', benchmark: 'Qwen 试听对照' };
    const name = names[profile.profile] ?? 'Saya 音色';
    if (speak) speak.title = `朗读当前会话最新一条回复（${name}）`;
    if (preview) preview.profile.textContent = name;
  }).catch(() => {});

  function stopSpeech() {
    if (!speech) return false;
    const current = speech;
    speech = undefined;
    current.abort.abort();
    if (current.button) current.button.textContent = current.idleLabel;
    current.feedback.textContent = '';
    return true;
  }

  async function playStream(text, profile, { abort: { signal }, feedback }, mood) {
    const player = await window.SayaPCMPlayer.create({ ...profile, playback_rate: 1 }, signal);
    let detachPlayback;
    try {
      const response = await fetch('/api/voice/stream', { method: 'POST', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, mood }) });
      if (!response.ok) throw new Error('Streaming synthesis failed');
      if (signal.aborted) return;
      try { detachPlayback = onPlayback?.(player); } catch { /* continue audio without presentation */ }
      feedback.textContent = '正在朗读。';
      await player.read(boundedPcmResponse(response));
      if (!signal.aborted) await player.finish();
    } finally {
      detachPlayback?.();
      await player.close();
    }
  }

  mute.onchange = () => {
    if (mute.checked) stopSpeech();
    if (speak) speak.disabled = mute.checked;
    if (preview) preview.button.disabled = mute.checked;
    status.textContent = mute.checked ? '朗读已静音。' : '';
  };

  async function finishRecording(atLimit = false) {
    const current = recording;
    if (!current) return;
    recording = undefined;
    clearTimeout(current.timer);
    record.disabled = true;
    showRecording(false);
    current.stream.getTracks().forEach(track => track.stop());
    await current.context.close().catch(() => {});
    const prefix = atLimit ? `已录满 ${maximumSeconds} 秒。` : '';
    status.textContent = prefix + '正在 Spark 上识别…';
    try {
      const wave = wavFromChunks(current.chunks, current.context.sampleRate);
      if (wave.byteLength < 4844) {
        status.textContent = '录音太短，请再试一次。';
        return;
      }
      const response = await fetch('/api/voice/asr', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wave });
      if (!response.ok) throw new Error('Voice inference failed');
      const { text } = await response.json();
      if (!text?.trim()) {
        status.textContent = prefix + '这次没听清。可以重录或直接输入。';
        return;
      }
      input.value = [input.value, text.trim()].filter(Boolean).join('\n').slice(0, input.maxLength > 0 ? input.maxLength : 4000);
      status.textContent = prefix + '已转成文字，可以修改后发送。';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } catch {
      status.textContent = prefix + '这次语音识别不可用，可以直接输入。';
    } finally {
      record.disabled = false;
    }
  }

  record.onclick = async () => {
    if (recording) {
      await finishRecording();
      return;
    }
    stopSpeech();
    record.disabled = true;
    let stream;
    let context;
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext) throw new Error('Microphone unavailable');
      context = new AudioContext();
      void context.resume().catch(() => {});
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
      await context.audioWorklet.addModule('/voice-capture.js');
      const node = new AudioWorkletNode(context, 'saya-voice-capture');
      const current = { context, stream, chunks: [], frames: 0 };
      recording = current;
      node.port.onmessage = ({ data }) => {
        if (recording !== current) return;
        if (current.frames < context.sampleRate * maximumSeconds) current.chunks.push(data);
        current.frames += data.length;
      };
      context.createMediaStreamSource(stream).connect(node).connect(context.destination);
      current.timer = setTimeout(() => { void finishRecording(true); }, maximumSeconds * 1000);
      showRecording(true);
      status.textContent = `正在录音，最长 ${maximumSeconds} 秒。`;
    } catch {
      recording = undefined;
      stream?.getTracks().forEach(track => track.stop());
      if (context) await context.close().catch(() => {});
      status.textContent = '无法打开麦克风。检查浏览器权限，或直接输入。';
    } finally {
      record.disabled = false;
    }
  };

  async function speakReply(reply, mood = 'neutral', { button = speak, feedback = status } = {}) {
    const text = typeof reply === 'string' ? reply.trim().slice(0, 550) : '';
    if (!text || !window.AudioContext) {
      feedback.textContent = '请先获取一条文字回复。';
      return;
    }
    if (recording) {
      feedback.textContent = '请先结束录音。';
      return;
    }
    if (mute.checked) return;
    stopSpeech();
    const current = { abort: new AbortController(), button, feedback, idleLabel: button?.textContent };
    speech = current;
    if (button) button.textContent = button === speak ? '停止朗读' : '停止试听';
    feedback.textContent = '正在 Spark 上合成语音…';
    try {
      await playStream(text, voiceProfile, current, mood);
      if (speech === current) stopSpeech();
    } catch {
      if (speech === current) {
        stopSpeech();
        feedback.textContent = '语音合成不可用，回复仍可阅读。';
      }
    }
  }

  async function toggleSpeech(text, mood, controls) {
    if (speech) {
      const feedback = speech.feedback;
      stopSpeech();
      feedback.textContent = '已停止朗读。';
    } else {
      await speakReply(text, mood, controls);
    }
  }
  if (speak) speak.onclick = () => toggleSpeech(lastReply(), replyMood?.());
  if (preview) preview.button.onclick = () => toggleSpeech(sampleText, 'neutral', preview);

  window.addEventListener('pagehide', () => {
    stopSpeech();
    if (recording) {
      clearTimeout(recording.timer);
      recording.stream.getTracks().forEach(track => track.stop());
      void recording.context.close().catch(() => {});
      recording = undefined;
    }
  });
  return { speakReply, stopSpeech };
}

// The presentation target receives frame weights and an emotion label only.
export function followSpeech(player, emotion, present) {
  const analyser = player.context.createAnalyser();
  analyser.fftSize = 512;
  const samples = new Float32Array(analyser.fftSize);
  player.node.connect(analyser);

  let frame;
  let previous;
  let mouth = 0;
  let closed = false;
  function stop() {
    if (closed) return;
    closed = true;
    cancelAnimationFrame(frame);
    player.signal.removeEventListener('abort', stop);
    analyser.disconnect();
    try { player.node.disconnect(analyser); } catch { /* playback already disconnected */ }
    present({ mouth: 0, emotion: 'neutral' });
  }

  function update(now) {
    if (player.context.state === 'closed') { stop(); return; }
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    const rms = Math.sqrt(sum / samples.length);
    const target = Math.min(0.7, Math.max(0, (rms - 0.012) * 5));
    const elapsed = previous === undefined ? 1 / 60 : Math.min(0.1, (now - previous) / 1000);
    previous = now;
    const speed = target > mouth ? 50 : 30;
    mouth += (target - mouth) * (1 - Math.exp(-speed * elapsed));
    present({ mouth: mouth < 0.01 ? 0 : mouth, emotion });
    if (!closed) frame = requestAnimationFrame(update);
  }

  if (player.signal.aborted) stop();
  else {
    player.signal.addEventListener('abort', stop, { once: true });
    frame = requestAnimationFrame(update);
  }
  return stop;
}

export function bindMouthMorphs(mesh) {
  const dictionary = mesh.morphTargetDictionary;
  const find = names => names.map(name => dictionary?.[name]).find(Number.isInteger);
  const mouthIndex = find(['あ', 'a', 'A']);
  const smileIndex = find(['笑い', 'にこり', 'わらい', 'smile', 'Smile']);
  if (mouthIndex === undefined) throw new Error('MMD jaw vowel morph is missing');
  return ({ mouth, emotion }) => {
    mesh.morphTargetInfluences[mouthIndex] = mouth;
    if (smileIndex !== undefined) mesh.morphTargetInfluences[smileIndex] = emotion === 'happy' ? 0.25 : 0;
  };
}

export function createSpeechMouthOverlay() {
  let mouth = 0;
  return {
    attach(player) {
      return followSpeech(player, 'neutral', frame => { mouth = frame.mouth; });
    },
    apply(mesh) {
      if (mouth === 0 || !mesh?.visible) return;
      const dictionary = mesh.morphTargetDictionary;
      const weights = mesh.morphTargetInfluences;
      const index = ['あ', 'a', 'A', 'mouthOpen', 'jawOpen']
        .map(name => dictionary?.[name]).find(Number.isInteger);
      if (index === undefined || !Number.isFinite(weights?.[index])) return;
      const authored = weights[index];
      if (authored >= mouth) return;
      // Keep the speech weight out of the original motion mixer's state.
      weights[index] = mouth;
      return () => { weights[index] = authored; };
    },
  };
}

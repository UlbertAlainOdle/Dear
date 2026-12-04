(() => {
  if (globalThis.SayaBiliCaption) return;

  const maxRows = 1200;
  const maxMs = 15 * 60 * 1000;
  const captionNodes = [
    '.bpx-player-subtitle-wrap .bpx-player-subtitle-item',
    '.bpx-player-subtitle-wrap .bpx-player-subtitle-panel-text',
    '.bpx-player-container .bpx-player-subtitle-panel .bpx-player-subtitle-panel-text',
    '.bilibili-player-video-subtitle .subtitle-item',
  ].join(',');
  let recording;

  function currentSource() {
    const { protocol, hostname, pathname, searchParams } = new URL(location.href);
    if (protocol !== 'https:' || hostname !== 'www.bilibili.com') return null;
    const id = /^\/video\/(BV[A-Za-z0-9]{10}|av[1-9]\d{0,18})\/?$/u.exec(pathname)?.[1];
    if (!id) return null;
    const part = searchParams.get('p') ?? '1';
    if (!/^[1-9]\d{0,4}$/u.test(part)) return null;
    return `https://www.bilibili.com/video/${id}/${part === '1' ? '' : `?p=${part}`}`;
  }

  function visible(node) {
    if (!node.getClientRects().length) return false;
    for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      if (style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility) || Number(style.opacity) === 0) return false;
    }
    return true;
  }

  function clean(text) {
    return String(text ?? '').replace(/\s+/gu, ' ').trim().slice(0, 400);
  }

  function seconds(value) {
    return Math.round(value * 100) / 100;
  }

  function finish(reason) {
    if (!recording) return;
    clearInterval(recording.timer);
    recording.timer = null;
    recording.completed = reason;
  }

  function sample() {
    const state = recording;
    if (currentSource() !== state.url || !state.video.isConnected) {
      finish('video_changed');
      return;
    }
    const at = seconds(state.video.currentTime);
    const text = clean([...document.querySelectorAll(captionNodes)].filter(visible).map(node => node.innerText)
      .filter((value, index, all) => value && all.indexOf(value) === index).join(' '));
    if (text && (text !== state.previous || Math.abs(at - state.previousTime) > 2)) {
      state.rows.push({ time_s: at, text });
    }
    state.previous = text;
    state.previousTime = at;
    if (state.rows.length >= maxRows || Date.now() - state.startedAt >= maxMs) finish('capture_limit');
  }

  function start() {
    const url = currentSource();
    if (!url) return { status: 'unsupported' };
    if (recording?.timer) return { status: 'collecting', count: recording.rows.length };
    const video = [...document.querySelectorAll('video')].find(visible);
    if (!video) return { status: 'player_missing' };
    const track = Array.from(video.textTracks).find(candidate =>
      candidate.mode === 'showing' && ['captions', 'subtitles'].includes(candidate.kind) && candidate.cues?.length);
    const ready = track && Array.from(track.cues).slice(0, maxRows).map(cue => ({
      start_s: seconds(cue.startTime), end_s: seconds(cue.endTime), text: clean(cue.getCueAsHTML?.().textContent ?? cue.text),
    })).filter(cue => cue.text && Number.isFinite(cue.start_s) && Number.isFinite(cue.end_s));
    if (ready?.length) {
      recording = { url, rows: ready, language: track.language, kind: 'loaded_selected_track',
        completed: track.cues.length > maxRows ? 'capture_limit' : 'loaded' };
      return { status: 'ready', count: ready.length };
    }
    recording = { url, video, rows: [], kind: 'visible_playback', startedAt: Date.now() };
    recording.timer = setInterval(sample, 250);
    sample();
    return { status: 'collecting', count: recording.rows.length };
  }

  globalThis.SayaBiliCaption = {
    start,
    export() {
      if (recording?.timer) {
        sample();
        if (recording.timer) finish('user_stop');
      }
      if (!recording?.rows.length) return { status: 'empty' };
      return { status: 'ready', captions: {
        schema: 'saya.bilibili.captions.v1',
        url: recording.url,
        capture: recording.kind,
        stop_reason: recording.completed,
        ...(recording.language ? { language: recording.language } : {}),
        rows: recording.rows,
      } };
    },
  };
})();

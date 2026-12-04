(() => {
  async function install() {
    const byId = id => document.getElementById(id);
    const input = byId('user-input');
    const record = byId('saya-voice-record');
    if (!input || !record || !window.isSecureContext) return;
    try {
      const { setupVoice } = await import('/voice.js');
      void import('/static/js/mmd-presentation.js?v=1').then(({ createSpeechMouthOverlay }) => {
        window.SayaMmdSpeech = createSpeechMouthOverlay();
      }).catch(() => {});
      const status = byId('saya-voice-status');
      const sharedVoice = setupVoice({
        input, record, status, mute: byId('saya-voice-mute'),
        preview: {
          button: byId('saya-voice-sample'), profile: byId('saya-voice-profile'),
          feedback: byId('saya-voice-preview-status'),
        },
        showRecording(active) {
          record.title = active ? '停止录音' : '录音';
          record.setAttribute('aria-label', record.title);
          record.dataset.recording = String(active);
        },
        onPlayback: player => window.SayaMmdSpeech?.attach(player),
      });
      const legacy = window.SayaSpeech;
      if (legacy) {
        const legacyStop = legacy.stop.bind(legacy);
        legacy.speak = (text, context) => {
          const mood = context?.roleMode === 'assistant' ? 'neutral' : context?.moodState?.speech_mood ?? context?.moodState?.dominant;
          return sharedVoice.speakReply(text, mood);
        };
        legacy.stop = () => {
          if (sharedVoice.stopSpeech()) status.textContent = '已停止朗读。';
          return legacyStop();
        };
      }
      record.hidden = false;
      byId('saya-voice-settings').hidden = false;
    } catch {
      // Keep the chat usable if a voice asset cannot load.
    }
  }
  window.SayaWebWindow?.whenReady(() => { void install(); });
})();

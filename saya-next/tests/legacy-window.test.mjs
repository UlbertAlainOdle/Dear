import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../web/legacy-window.js', import.meta.url), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(localChat) {
  const elements = new Map();
  for (const id of ['message', 'progress', 'step', 'retry']) {
    elements.set(`saya-window-${id}`, {});
  }
  const assets = [
    { webBootSrc: '/settings.js', settingsBootstrap: '1' },
    { webBootSrc: '/profile.js', apiBootstrap: '1' },
    { webBootSrc: '/app.js' },
  ];
  const preloaded = [];
  const executed = [];
  const sockets = [];
  let finishSettings;
  let finishProfile;
  let profileReads = 0;
  const settings = new Promise(resolve => { finishSettings = resolve; });
  const profile = new Promise(resolve => { finishProfile = resolve; });
  class Socket {
    constructor() { sockets.push(this); }
  }
  const document = {
    readyState: 'complete',
    documentElement: { dataset: { sayaLocalChat: localChat ? '1' : undefined } },
    getElementById: id => elements.get(id),
    querySelectorAll: () => assets.map(dataset => ({ dataset })),
    createElement: () => ({}),
    head: { append(link) { preloaded.push(link.href); } },
    body: { append(asset) { executed.push(asset.src); queueMicrotask(asset.onload); } },
  };
  const window = {
    location: new URL('http://127.0.0.1:8000/static/Chat4o5-Modern.html'),
    addEventListener() {},
    fetch: async () => {},
    SayaSettingsStore: { initialize: () => settings },
    SayaLocalProfile: { ready: () => { profileReads++; return profile; } },
  };
  runInNewContext(script, {
    window, document, WebSocket: Socket, performance, clearTimeout, queueMicrotask,
  });
  return {
    elements, document, preloaded, executed, finishSettings, finishProfile,
    profileReads: () => profileReads,
    accept: () => sockets[0].onmessage({ data: JSON.stringify({ type: 'accepted', token: 'fixture' }) }),
  };
}

test('pinned local startup reads service settings and skips the legacy profile', async () => {
  const state = fixture(true);
  await settle();
  assert.deepEqual(state.preloaded, []);
  state.accept();
  await settle();
  assert.deepEqual(state.preloaded, ['/settings.js', '/profile.js', '/app.js']);
  assert.deepEqual(state.executed, ['/settings.js']);
  assert.match(state.elements.get('saya-window-message').textContent, /读取本机服务配置/u);
  state.finishSettings();
  await settle();
  assert.deepEqual(state.executed, state.preloaded);
  assert.equal(state.profileReads(), 0);
  assert.equal(state.document.documentElement.dataset.sayaWindow, 'active');
  assert.equal(state.elements.get('saya-window-progress').value, 4);
});

test('a configuration-driven model still waits for its profile before executing chat', async () => {
  const state = fixture(false);
  await settle();
  state.accept();
  state.finishSettings();
  await settle();
  assert.deepEqual(state.executed, ['/settings.js', '/profile.js']);
  assert.equal(state.profileReads(), 1);
  assert.equal(state.document.documentElement.dataset.sayaWindow, 'waiting');
  state.finishProfile();
  await settle();
  assert.deepEqual(state.executed, state.preloaded);
  assert.equal(state.document.documentElement.dataset.sayaWindow, 'active');
  assert.equal(state.elements.get('saya-window-progress').value, 5);
});

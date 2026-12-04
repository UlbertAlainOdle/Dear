import assert from 'node:assert/strict';
import { execFile as run } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import { promisify } from 'node:util';
import { chromium, expect } from '@playwright/test';

const backendPort = Number(process.env.SAYA_LEGACY_WEB_PORT || 8000);
assert.ok(Number.isInteger(backendPort) && backendPort > 0 && backendPort < 65536);
const execFile = promisify(run);
const unit = process.env.SAYA_LEGACY_WEB_UNIT || 'saya-legacy-web-review.service';
await execFile('systemctl', ['--user', 'is-active', '--quiet', unit]);
const statusPath = '/api/web-window/status';
const backendStatus = `http://127.0.0.1:${backendPort}${statusPath}`;
assert.equal((await (await fetch(backendStatus)).json()).occupied, false, 'Close other review browsers before this smoke test.');

const clients = new Set();
const tunnel = createServer(client => {
  clients.add(client);
  const upstream = createConnection({ host: '127.0.0.1', port: backendPort });
  client.pipe(upstream).pipe(client);
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.once('close', () => {
    clients.delete(client);
    upstream.destroy();
  });
  upstream.once('close', () => client.destroy());
});
const openTunnel = port => new Promise(resolve => tunnel.listen(port, '127.0.0.1', resolve));
const closeTunnel = () => new Promise(resolve => {
  tunnel.close(resolve);
  for (const client of clients) client.destroy();
});
await openTunnel(0);
const port = tunnel.address().port;
const origin = `http://127.0.0.1:${port}`;
const url = origin + '/static/Chat4o5-Modern.html';
const status = origin + statusPath;
const browser = await chromium.launch({ executablePath: process.env.SAYA_LAB_CHROMIUM });
const marker = `WIN-FLOW-${randomUUID().slice(0, 6)}`;
const reconnectMarker = `WIN-RECONNECT-${randomUUID().slice(0, 6)}`;
try {
  const page = await browser.newPage();
  const errors = [];
  const unexpectedRequests = [];
  await page.route('http://127.0.0.1:8000/**', route => {
    unexpectedRequests.push(new URL(route.request().url()).pathname);
    return route.abort();
  });
  let connectionCount = 0;
  const reply = () => page.locator('.ai-row .message-body').last();
  page.on('pageerror', error => errors.push(error.message));
  page.on('websocket', socket => {
    if (new URL(socket.url()).pathname === '/api/web-window/connect') connectionCount++;
  });
  const active = () => page.waitForFunction(() => document.documentElement.dataset.sayaWindow === 'active', null, { timeout: 20000 });
  const idle = () => page.waitForFunction(() => document.querySelector('#chat-stop-btn').hidden);
  const response = () => page.waitForResponse(r => new URL(r.url()).pathname === '/chat_stream', { timeout: 15000 });
  async function send(message) {
    await page.locator('#user-input').fill(message);
    const pending = response();
    await page.locator('#send-btn').click();
    const result = await pending;
    assert.equal(result.status(), 200);
    assert.match(result.headers()['content-type'], /text\/event-stream/u);
    return result;
  }
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await active();
  await page.evaluate(async () => {
    await window.SayaSettingsStore.check();
    await window.SayaLocalProfile.ready();
  });
  assert.equal(await page.locator('#model-select').inputValue(), 'api');
  const completed = await send(`请先回复 ${marker}，再用两句中文说明这是 Windows 原版网页验收。`);
  const payload = await completed.text();
  await idle();
  assert.match(await reply().innerText(), new RegExp(marker, 'u'));
  const events = payload.split('\n').filter(line => line.startsWith('data: ')).length;
  assert.ok(events > 2);

  const changed = await send('换个话题。现在只回复这四个字：珊瑚邮筒');
  await changed.finished();
  await idle();
  assert.match(await reply().innerText(), /珊瑚邮筒/u);
  assert.doesNotMatch(await reply().innerText(), new RegExp(marker, 'u'));

  const rowsBeforeStop = await page.locator('.ai-row .message-body').count();
  await send('请从1开始逐个列数字，每个数字另起一行，一直列到1200。');
  await page.waitForFunction(previous => {
    const rows = document.querySelectorAll('.ai-row .message-body');
    return rows.length > previous && /\d/u.test(rows[rows.length - 1].innerText);
  }, rowsBeforeStop, { timeout: 8000 });
  const aborted = page.waitForEvent('requestfailed', {
    predicate: req => new URL(req.url()).pathname === '/chat_stream', timeout: 15000,
  });
  await page.locator('#chat-stop-btn').click();
  const failure = await aborted;
  assert.match(failure.failure().errorText, /ABORTED/u);
  await idle();
  assert.match(await page.locator('.stream-notice').last().innerText(), /已停止生成/u);
  await page.waitForFunction(async () => !(await (await fetch('/api/web-window/status')).json()).finishing_request);

  const connectedBefore = connectionCount;
  const waiting = page.waitForFunction(() => document.documentElement.dataset.sayaWindow === 'waiting');
  await closeTunnel();
  await waiting;
  await openTunnel(port);
  await active();
  assert.ok(connectionCount > connectedBefore);
  const afterReconnect = await send(`请只回复：${reconnectMarker}`);
  await afterReconnect.finished();
  await idle();
  assert.match(await reply().innerText(), new RegExp(reconnectMarker, 'u'));

  await page.evaluate(() => window.SayaWebWindow.release());
  await expect.poll(async () => (await (await page.request.get(status)).json()).occupied).toBe(false);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await active();
  await page.locator('#session-list .session-item').filter({ hasText: marker }).click();
  await page.getByRole('button', { name: 'Load', exact: true }).click();
  await page.locator('.message-body').filter({ hasText: marker }).last().waitFor();
  const restored = (await page.locator('.message-body').allTextContents()).some(body => body.includes('Saya:') && body.includes(marker));
  assert.ok(restored);
  await expect(reply()).toContainText(reconnectMarker);
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpectedRequests, []);
  console.log(JSON.stringify({ browser: 'Chromium', sse_events: events, cancellation: 'passed',
    latest_user_message: 'passed', window_reconnect: 'passed', history_reload: 'passed', settings_and_profile: 'passed',
    port, transport: 'tcp-forward', data: 'synthetic' }));
} finally {
  await browser.close();
  if (tunnel.listening) await closeTunnel();
}

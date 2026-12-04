import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';

const url = process.argv[2];
assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\//u);
const expectedProfile = process.argv[3] ?? 'benchmark';
const profileLabels = {
  archive: 'Saya 音色（旧版朗读作参考）',
  original: 'Saya 原版参考音色',
  benchmark: 'Qwen 试听对照',
};
assert.ok(Object.hasOwn(profileLabels, expectedProfile), 'Expected archive, original or benchmark');
const original = url.includes('Chat4o5-Modern.html');
const browser = await chromium.launch({ executablePath: process.env.SAYA_LAB_CHROMIUM });
try {
  const page = await browser.newPage();
  page.on('pageerror', error => console.error(error.message));
  const profileReady = page.waitForResponse(response =>
    response.url().endsWith('/api/voice/profile') && response.request().method() === 'GET');
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  if (!original) {
    await expect(page.locator('#conversation-title')).not.toHaveText('聊天');
    await page.getByRole('checkbox', { name: '临时会话' }).check();
    await page.getByRole('button', { name: '新会话' }).click();
    await expect(page.locator('#conversation-title')).toHaveText('临时会话');
  }
  const speak = page.getByRole('button', { name: '朗读回复', exact: true });
  await expect(speak).toHaveAttribute('title',
    '朗读当前会话最新一条回复（' + profileLabels[expectedProfile] + '）', { timeout: 35_000 });
  const profileResponse = await profileReady;
  assert.equal(profileResponse.status(), 200);
  const profile = await profileResponse.json();
  assert.equal(profile.profile, expectedProfile);
  assert.equal(profile.engine, 'qwen3-tts-1.7b-base');
  await page.evaluate(() => {
    const create = window.SayaPCMPlayer.create.bind(window.SayaPCMPlayer);
    window.SayaPCMPlayer.create = async (...args) => {
      const player = await create(...args);
      window.voiceSmokePlayer = player;
      return player;
    };
  });
  await page.locator(original ? '#user-input' : '#message').fill('请用一句不少于二十个汉字的话介绍图书馆。');
  await page.locator(original ? '#send-btn' : '#send').click();
  const answer = page.locator(original ? '.ai-row .message-body' : '.assistant').last();
  await expect(answer).toHaveText(/.{12}/su, { timeout: 15_000 });
  if (original) await expect(page.locator('#chat-stop-btn')).toBeHidden();
  else await expect(page.locator('#cancel')).toBeDisabled();

  const [response] = await Promise.all([
    page.waitForResponse(result => result.url().endsWith('/api/voice/stream')),
    speak.click(),
  ]);
  assert.equal(response.status(), 200);
  assert.equal(response.headers()['x-audio-sample-rate'], '24000');
  await page.waitForFunction(() => window.voiceSmokePlayer?.metrics.firstPlaybackSeconds != null, undefined, { timeout: 20_000 });
  const first = await page.evaluate(() => window.voiceSmokePlayer.metrics.firstPlaybackSeconds);
  await page.getByRole('button', { name: '停止朗读', exact: true }).click();
  await expect(page.getByText('已停止朗读。')).toBeVisible();
  await page.waitForFunction(() => window.voiceSmokePlayer.context.state === 'closed');
  await expect.poll(async () => {
    return page.evaluate(async () => (await (await fetch('/api/voice/profile')).json()).active);
  }, { timeout: 12_000 }).toBe(false);

  if (original) {
    const inline = page.locator('.ai-row .read-aloud-inline').last();
    const [inlineResponse] = await Promise.all([
      page.waitForResponse(result => result.url().endsWith('/api/voice/stream'), { timeout: 7000 }),
      inline.press('Enter', { timeout: 5000 }),
    ]);
    assert.equal(inlineResponse.status(), 200);
    await expect(inline).toHaveAttribute('aria-pressed', 'true');
    await inline.press('Enter');
    await expect(inline).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByText('已停止朗读。')).toBeVisible();
  }

  await page.route('**/api/voice/stream', route => route.fulfill({ status: 503, json: { error: 'offline' } }));
  await speak.click();
  await expect(page.getByText('语音合成不可用，回复仍可阅读。')).toBeVisible();
  await expect(answer).toHaveText(/.{12}/su);
  console.log(JSON.stringify({ web: original ? 'original' : 'thin', first_playback_seconds: first,
    profile: profile.profile, stopping: 'passed', text_fallback: 'passed' }));
} finally {
  await browser.close();
}

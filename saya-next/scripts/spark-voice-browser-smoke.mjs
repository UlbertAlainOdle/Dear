import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';

const microphone = process.env.SAYA_VOICE_TEST_WAV;
const outage = process.env.SAYA_VOICE_EXPECT_OUTAGE === '1';
assert.ok(outage || microphone, 'Set SAYA_VOICE_TEST_WAV to a local 16 kHz mono PCM WAV.');
const url = process.argv[2] ?? 'http://127.0.0.1:8807/';
const original = url.includes('Chat4o5-Modern.html');
const browser = await chromium.launch({ executablePath: process.env.SAYA_LAB_CHROMIUM,
  args: outage ? [] : ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--use-file-for-fake-audio-capture=' + microphone],
});
try {
  const page = await browser.newPage({ permissions: ['microphone'] });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const record = page.getByRole('button', { name: '录音', exact: true });
  const input = page.locator(original ? '#user-input' : '#message');
  if (original) {
    const actions = page.locator('.composer-actions');
    await expect(actions.locator('#saya-voice-record + #send-btn')).toBeVisible();
    await expect(page.locator('.input-area').getByRole('button', { name: /试听|朗读回复/u })).toHaveCount(0);
  } else {
    await expect(page.locator('#conversation-title')).not.toHaveText('聊天');
    await page.getByRole('checkbox', { name: '临时会话' }).check();
    await page.getByRole('button', { name: '新会话' }).click();
    await expect(page.locator('#conversation-title')).toHaveText('临时会话');
  }
  if (outage) {
    await input.fill('请只回复你好。');
  } else {
    await record.click();
    await expect(page.getByText('正在录音，最长 60 秒。')).toBeVisible();
    await page.waitForTimeout(1700);
    await page.getByRole('button', { name: '停止录音', exact: true }).click();
    await expect(input).toHaveValue(/你好/u);
    await expect(page.getByText('已转成文字，可以修改后发送。')).toBeVisible();
  }
  await page.locator(original ? '#send-btn' : '#send').click();
  const reply = page.locator(original ? '.ai-row .message-body' : '.assistant').last();
  const speak = original ? page.locator('.ai-row .read-aloud-inline').last()
    : page.getByRole('button', { name: '朗读回复', exact: true });
  await expect(reply).toContainText('你好');
  if (original) await expect(page.locator('#chat-stop-btn')).toBeHidden();
  else await expect(page.getByRole('button', { name: '停止', exact: true })).toBeDisabled();

  if (!outage) {
    await speak.click();
    await expect(page.getByText('正在朗读。')).toBeVisible();
    await page.getByRole('button', { name: original ? '停止播放此回复' : '停止朗读', exact: true }).last().click();
    await expect(page.getByText('已停止朗读。')).toBeVisible();

    const mute = page.getByRole('checkbox', { name: '静音', exact: true });
    if (original) {
      await page.evaluate(() => window.openSettingsWorkspace('voice'));
      const sample = page.getByRole('button', { name: '试听当前对话音色', exact: true });
      await expect(sample).toBeEnabled();
      await mute.check();
      await expect(sample).toBeDisabled();
      await mute.uncheck();
      await expect(sample).toBeEnabled();
      await page.evaluate(() => window.closeSettingsWorkspace());
    } else {
      await speak.click();
      await expect(page.getByText('正在朗读。')).toBeVisible();
      await mute.check();
      await expect(speak).toBeDisabled();
      await expect(page.getByText('朗读已静音。')).toBeVisible();
      await mute.uncheck();
      await expect(speak).toBeEnabled();
    }

    await page.route('**/api/voice/stream', route => route.fulfill({ status: 503, json: { error: 'voice_unavailable' } }));
  }
  const [unavailable] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/voice/stream')),
    speak.click(),
  ]);
  assert.equal(unavailable.status(), 503);
  await expect(page.getByText('语音合成不可用，回复仍可阅读。')).toBeVisible();
  await expect(reply).toContainText('你好');
  console.log(JSON.stringify({ web: original ? 'original' : 'thin', reply: 'passed',
    ...(outage ? { real_outage_fallback: 'passed' } : { asr: 'passed', playback_start: 'passed',
      playback_stop: 'passed', mute: 'passed', fallback: 'passed' }) }));
} finally {
  await browser.close();
}

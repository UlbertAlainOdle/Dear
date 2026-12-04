import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const script = fileURLToPath(new URL('../clients/bilibili/extension/capture.js', import.meta.url));
const canonical = 'https://www.bilibili.com/video/BV1uv411q7Mv/';

async function playerPage(page, url, html) {
  await page.route(url, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
  await page.goto(url);
  await page.addScriptTag({ path: script });
}

test('capture reads only the already selected track and preserves the video part', async ({ page }) => {
  await playerPage(page, `${canonical}?p=2&tracking=private`, '<video width="200" height="100"></video>');
  const result = await page.evaluate(() => {
    const video = document.querySelector('video');
    const track = video.addTextTrack('subtitles', '中文', 'zh');
    track.mode = 'showing';
    track.addCue(new VTTCue(7, 9.5, '可见字幕'));
    const other = video.addTextTrack('subtitles', 'English', 'en');
    other.mode = 'hidden';
    other.addCue(new VTTCue(7, 9.5, 'Hidden track'));
    globalThis.SayaBiliCaption.start();
    return globalThis.SayaBiliCaption.export().captions;
  });
  expect(result).toMatchObject({ url: `${canonical}?p=2`, capture: 'loaded_selected_track', language: 'zh',
    rows: [{ start_s: 7, end_s: 9.5, text: '可见字幕' }] });
});

test('playback sampling uses visible captions, ignores other text, and stops on a video change', async ({ page }) => {
  await playerPage(page, canonical, `<video width="200" height="100"></video>
    <div class="bpx-player-subtitle-wrap">
      <span class="bpx-player-subtitle-item">正在播放的句子</span>
      <span class="bpx-player-subtitle-item" style="display:none">隐藏字幕</span>
    </div><article>评论区样例</article>`);
  const outcome = await page.evaluate(async () => {
    const start = globalThis.SayaBiliCaption.start();
    history.pushState({}, '', '/video/BV1GJ411x7h7/');
    await new Promise(resolve => setTimeout(resolve, 350));
    return { start, final: globalThis.SayaBiliCaption.export() };
  });
  expect(outcome.start.status).toBe('collecting');
  expect(outcome.final.captions).toMatchObject({ url: canonical, capture: 'visible_playback',
    stop_reason: 'video_changed', rows: [{ time_s: 0, text: '正在播放的句子' }] });
  expect(JSON.stringify(outcome.final)).not.toMatch(/隐藏字幕|评论区样例/u);
});

test('a video with no exposed captions produces no transcript', async ({ page }) => {
  await playerPage(page, canonical, '<video width="200" height="100"></video><p>只是简介</p>');
  const result = await page.evaluate(() => {
    globalThis.SayaBiliCaption.start();
    return globalThis.SayaBiliCaption.export();
  });
  expect(result).toEqual({ status: 'empty' });
});

import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Bilibili, bilibiliReply } from '../src/bilibili.mjs';
import { createPrivateWeb } from '../src/private-web.mjs';
import { publicLinkIntent } from '../src/public-links.mjs';

const source = 'https://www.bilibili.com/video/BV1uv411q7Mv/?p=2';
const cookie = 'fixture_bilibili_session%2C123';
const qrKey = 'test_qrcode_key_12345';
const track = 'https://aisubtitle.hdslb.com/bfs/subtitle/fixture.json';
const aiTrack = 'https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/fixture.json';
const badTrack = 'https://i0.hdslb.com/bfs/subtitle/wrong-duration.json';
const json = value => Response.json(value);

async function sessionPath(t, signedIn = true) {
  const dir = await mkdtemp(join(tmpdir(), 'saya-bilibili-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'bilibili.session');
  if (signedIn) await writeFile(file, cookie, { mode: 0o600 });
  return file;
}

test('QR confirmation installs only a server-side session and it reloads after restart', async t => {
  const file = await sessionPath(t, false);
  const bili = new Bilibili(file, (url, options) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/generate')) {
      return json({ code: 0, data: { url: 'https://account.bilibili.com/h5/account-h5/auth/scan-web?q=fixture', qrcode_key: qrKey } });
    }
    if (pathname.endsWith('/poll')) {
      assert.equal(searchParams.get('qrcode_key'), qrKey);
      return Response.json({ code: 0, data: { code: 0, url: 'https://unused.example/' } }, {
        headers: [['Set-Cookie', 'SESSDATA=' + cookie + '; Path=/; Secure; HttpOnly'],
          ['Set-Cookie', 'bili_jct=not-needed; Path=/']],
      });
    }
    assert.equal(pathname, '/x/web-interface/nav');
    assert.equal(options.headers.Cookie, 'SESSDATA=' + cookie);
    return json({ code: 0, data: { isLogin: true, uname: 'private fixture account' } });
  });
  assert.deepEqual(await bili.status(), { status: 'login_required' });
  const challenge = await bili.startLogin();
  assert.equal(challenge.status, 'waiting');
  assert.match(challenge.qr, /^data:image\/png;base64,/u);
  assert.deepEqual(await bili.pollLogin(), { status: 'signed_in' });
  assert.deepEqual(await bili.status(), { status: 'signed_in' });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const restored = new Bilibili(file, (_, options) => {
    assert.equal(options.headers.Cookie, 'SESSDATA=' + cookie);
    return json({ code: 0, data: { isLogin: true } });
  });
  assert.deepEqual(await restored.status(), { status: 'signed_in' });
});

test('subtitle reading binds P2 to its CID and sends auth only to the Bilibili API', async t => {
  const file = await sessionPath(t);
  const seen = [];
  const input = publicLinkIntent(source + '&from=share');
  const bili = new Bilibili(file, (raw, options) => {
    const url = new URL(raw);
    seen.push(url.pathname);
    assert.equal(options.redirect, 'manual');
    if (url.pathname.endsWith('/view')) {
      assert.equal(options.headers.Cookie, undefined);
      return json({ code: 0, data: { bvid: input.id, title: '过滤装置',
        pages: [{ page: 1, cid: 10, duration: 40 }, { page: 2, cid: 20, duration: 70, part: '维护' }] } });
    }
    if (url.pathname.endsWith('/v2')) {
      assert.equal(options.headers.Cookie, 'SESSDATA=' + cookie);
      assert.equal(url.searchParams.get('cid'), '20');
      return json({ code: 0, data: { cid: 20, bvid: input.id, subtitle: { subtitles: [
        { lan: 'zh-CN', subtitle_url: 'http://127.0.0.1:22/bfs/subtitle/fixture.json' },
        { lan: 'zh-Hans', subtitle_url: badTrack },
        { lan: 'en', subtitle_url: track + '?lang=en' },
        { lan: 'ai-zh', subtitle_url: aiTrack },
      ] } } });
    }
    assert.equal(options.headers.Cookie, undefined);
    if (url.href === badTrack) return json({ body: [{ from: 0, to: 1, content: '别的视频' },
      { from: 100, to: 102, content: '时间超出该分 P' }] });
    assert.equal(url.href, track + '?lang=en');
    return json({ body: [{ from: 3.1, to: 5, content: '先冲洗滤芯。' }, { from: 2, to: 1, content: '坏时间' },
      { from: 66, to: 69, content: '检查水流方向。' }] });
  });
  const caption = await bili.subtitles(input);
  assert.deepEqual(seen, ['/x/web-interface/view', '/x/player/v2', '/bfs/subtitle/wrong-duration.json',
    '/bfs/subtitle/fixture.json']);
  assert.equal(caption.status, 'subtitles');
  assert.equal(caption.link.url, source);
  assert.equal(caption.rows.length, 2);
  const result = await bilibiliReply(caption, () => assert.fail('caption fallback called'), {
    draft: true, question: '写一条评论，提到刚才的维护步骤 ' + source, summarize(prompt) {
      const { mode, question, source: evidence } = JSON.parse(prompt);
      assert.equal(mode, 'comment_draft');
      assert.equal(question, '写一条评论，提到刚才的维护步骤');
      assert.equal(evidence.kind, 'subtitles');
      assert.equal(evidence.part, 2);
      assert.equal(evidence.captions.at(-1), '[01:06] 检查水流方向。');
      return '滤芯冲洗和检查水流方向这两点很实用。';
    },
  });
  assert.equal(result.source.caption_count, 2);
  assert.equal(result.source.part, 2);
  assert.equal(result.source.model_answer, true);
  assert.match(result.text, /P2.*字幕 2 句/u);
  assert.match(result.text, /评论草稿\n滤芯冲洗/u);
});

test('missing tracks, expired sessions, and absent parts do not produce a subtitle summary', async t => {
  const file = await sessionPath(t);
  let loggedIn = true;
  let cid = 42;
  let tracks = [];
  const bili = new Bilibili(file, raw => {
    const url = new URL(raw);
    if (url.pathname.endsWith('/view')) return json({ code: 0, data: { bvid: 'BV1uv411q7Mv', pages: [{ page: 1, cid: 42, duration: 60 }] } });
    if (url.pathname.endsWith('/v2')) return json({ code: 0, data: { cid, subtitle: { subtitles: tracks } } });
    assert.equal(url.pathname, '/x/web-interface/nav');
    return json({ code: loggedIn ? 0 : -101, data: { isLogin: loggedIn } });
  });
  const input = publicLinkIntent(source);
  assert.equal((await bili.subtitles(input)).status, 'part_unavailable');
  const firstPart = publicLinkIntent(source.split('?')[0]);
  const noTracks = await bili.subtitles(firstPart);
  assert.equal(noTracks.status, 'no_subtitles');
  const reply = await bilibiliReply(noTracks, async () => ({ text: '简介。', source: { status: 'excerpt' } }), {
    draft: false, summarize() { assert.fail('summary ran without subtitles'); },
  });
  assert.equal(reply.source.captions, 'no_subtitles');
  assert.match(reply.text, /没有返回字幕轨/u);
  loggedIn = false;
  assert.equal((await bili.subtitles(firstPart)).status, 'login_required');
  tracks = [{ lan: 'ai-zh', subtitle_url: aiTrack }];
  assert.equal((await bili.subtitles(firstPart)).status, 'automatic_track_unverified');
  cid = 99;
  assert.equal((await bili.subtitles(firstPart)).status, 'track_unavailable');
});

test('private web forwards only the owner identity and refuses foreign origins', async t => {
  const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  const upstream = createServer((req, res) => {
    assert.equal(req.headers['tailscale-user-login'], undefined);
    assert.equal(req.headers.origin, 'http://127.0.0.1:' + upstream.address().port);
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: ok\n\n');
  });
  const upstreamPort = await listen(upstream);
  const host = 'saya.test.ts.net';
  const owner = 'owner@example.com';
  const gateway = createPrivateWeb({ host, owner, upstreamPort });
  const base = 'http://127.0.0.1:' + await listen(gateway);
  t.after(() => { gateway.close(); upstream.close(); });
  assert.equal((await fetch(base)).status, 403);
  for (const identity of ['another@example.com', owner]) {
    assert.equal((await fetch(base, { headers: { 'Tailscale-User-Login': identity, Origin: 'https://outside.example' } })).status, 403);
  }
  const response = await fetch(base, { headers: { 'Tailscale-User-Login': owner, Origin: 'https://' + host } });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(await response.text(), 'data: ok\n\n');
  const download = base + '/files/Saya-PC-2026-11-19.zip';
  assert.equal((await fetch(download)).status, 403);
  const headers = { 'Tailscale-User-Login': owner };
  assert.equal((await fetch(base + '/files/%2e%2e%2fpackage.json', { headers })).status, 404);
  const backup = await fetch(download, { headers });
  assert.equal(backup.status, 200);
  assert.equal(backup.headers.get('content-disposition'), 'attachment; filename="Saya-PC-2026-11-19.zip"');
  assert.equal(Buffer.from(await backup.arrayBuffer()).subarray(0, 2).toString('ascii'), 'PK');
});

test('sound-only caption markers do not imply a video summary or support a draft', async () => {
  const input = publicLinkIntent(source);
  const result = await bilibiliReply({
    status: 'subtitles', link: input, title: '带有标题的视频', language: 'zh-Hans', label: '中文', total: 2,
    rows: [{ from: 1, to: 5, text: '♪ 音乐 ♪' }, { from: 8, to: 9, text: '[掌声]' }],
  }, null, { draft: true, summarize() { assert.fail('summary ran on audio labels'); } });
  assert.match(result.text, /中文字幕 2 句/u);
  assert.match(result.text, /字幕只有音乐或音效标记/u);
  assert.doesNotMatch(result.text, /评论草稿\n/u);
});

import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import QRCode from 'qrcode';
import { readPublicJson, resolveBili } from './public-links.mjs';
import { answerPublicReading } from './public-reading.mjs';

const site = 'https://www.bilibili.com/';
const api = 'https://api.bilibili.com';
const passport = 'https://passport.bilibili.com/x/passport-login/web/qrcode/';
const cdnHosts = new Set(['aisubtitle.hdslb.com', 'subtitle.hdslb.com', 'i0.hdslb.com', 'i1.hdslb.com', 'i2.hdslb.com']);
const validSession = /^[A-Za-z0-9%_,.~+/:=-]{12,2048}$/u;
const qrLifetime = 3 * 60_000;

function clean(value, limit) {
  return typeof value === 'string' ? value.replace(/[\s\u0000-\u001f\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim().slice(0, limit) : '';
}

async function request(fetcher, url, { session, signal, limit } = {}) {
  const timeout = AbortSignal.timeout(8000);
  const response = await fetcher(url, {
    redirect: 'manual',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { Accept: 'application/json', Referer: site, 'User-Agent': 'Saya public-link reader/0.1',
      ...(session ? { Cookie: 'SESSDATA=' + session } : {}) },
  });
  return { payload: await readPublicJson(response, limit), cookies: response.headers.getSetCookie() };
}

export class Bilibili {
  #session;
  #challenge;
  #pendingLogin;
  #nextPoll = 0;
  #nextQR = 0;
  #loginState = { status: 'idle' };
  #file;
  #fetch;
  #ready;

  constructor(file, fetcher = fetch) {
    this.#file = file;
    this.#fetch = fetcher;
    this.#ready = this.#loadSession();
  }

  async #loadSession() {
    const saved = await readFile(this.#file, { encoding: 'utf8', flag: 'r' }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    if (validSession.test(saved)) this.#session = saved;
  }

  async #storeSession(session) {
    const temp = this.#file + '.' + randomUUID();
    try {
      await writeFile(temp, session, { flag: 'wx', mode: 0o600 });
      await rename(temp, this.#file);
    } finally {
      await rm(temp, { force: true });
    }
    this.#session = session;
  }

  async #sessionStatus(signal, session = this.#session) {
    if (!session) return 'login_required';
    const { payload } = await request(this.#fetch, api + '/x/web-interface/nav', { session, signal });
    if (payload.code === 0 && payload.data?.isLogin === true) return 'signed_in';
    if (payload.code === -101 || payload.data?.isLogin === false) return 'login_required';
    return 'unavailable';
  }

  async status() {
    await this.#ready;
    try {
      return { status: await this.#sessionStatus() };
    } catch {
      return { status: 'unavailable' };
    }
  }

  #activeChallenge() {
    if (this.#challenge?.expires > Date.now()) return this.#challenge;
    this.#challenge = undefined;
  }

  async startLogin() {
    await this.#ready;
    if (this.#pendingLogin) return this.#pendingLogin;
    if (Date.now() < this.#nextQR && this.#activeChallenge()) {
      return { ...this.#loginState, qr: this.#challenge.image };
    }
    this.#nextQR = Date.now() + 3000;
    this.#pendingLogin = this.#createChallenge();
    try {
      return await this.#pendingLogin;
    } finally {
      this.#pendingLogin = undefined;
    }
  }

  async #createChallenge() {
    this.#challenge = undefined;
    const { payload } = await request(this.#fetch, passport + 'generate');
    const url = typeof payload.data?.url === 'string' && URL.parse(payload.data.url);
    const key = payload.data?.qrcode_key;
    if (payload.code !== 0 || url?.origin !== 'https://account.bilibili.com' ||
        url.pathname !== '/h5/account-h5/auth/scan-web' ||
        url.username || url.password || !/^[A-Za-z0-9_-]{10,128}$/u.test(key ?? '')) {
      throw new Error('unexpected_login_challenge');
    }
    const image = await QRCode.toDataURL(url.href, { width: 300, margin: 3 });
    this.#challenge = { key, image, expires: Date.now() + qrLifetime };
    this.#loginState = { status: 'waiting' };
    return { ...this.#loginState, qr: image };
  }

  async pollLogin() {
    if (this.#pendingLogin) return this.#loginState;
    const challenge = this.#activeChallenge();
    if (!challenge) return ['waiting', 'scanned'].includes(this.#loginState.status)
      ? { status: 'expired' } : this.#loginState;
    if (Date.now() < this.#nextPoll) return this.#loginState;
    this.#nextPoll = Date.now() + 2500;
    this.#pendingLogin = this.#poll(challenge);
    try {
      return await this.#pendingLogin;
    } finally {
      this.#pendingLogin = undefined;
    }
  }

  async #poll(challenge) {
    const url = new URL(passport + 'poll');
    url.searchParams.set('qrcode_key', challenge.key);
    const { payload, cookies } = await request(this.#fetch, url);
    if (payload.code !== 0) throw new Error('login_poll_failed');
    const code = payload.data?.code;
    if (code === 86101 || code === 86090) {
      this.#loginState = { status: code === 86101 ? 'waiting' : 'scanned' };
      return this.#loginState;
    }
    this.#challenge = undefined;
    if (code === 0) {
      const cookie = cookies.map(line => /^SESSDATA=([^;]+)(?:;|$)/u.exec(line)?.[1]).find(Boolean);
      if (!cookie || !validSession.test(cookie)) throw new Error('missing_login_session');
      if (await this.#sessionStatus(undefined, cookie) !== 'signed_in') throw new Error('login_session_unverified');
      await this.#storeSession(cookie);
      this.#loginState = { status: 'signed_in' };
    } else {
      this.#loginState = { status: code === 86038 ? 'expired' : 'unavailable' };
    }
    return this.#loginState;
  }

  async subtitles(intent, signal) {
    await this.#ready;
    let link = intent;
    try {
      if (link.short) link = await resolveBili(link, this.#fetch, signal);
      if (!this.#session) return { status: 'login_required', link };
      const bv = link.id.startsWith('BV');
      const viewURL = new URL(api + '/x/web-interface/view');
      viewURL.searchParams.set(bv ? 'bvid' : 'aid', bv ? link.id : link.id.slice(2));
      const { payload: view } = await request(this.#fetch, viewURL, { signal });
      const video = view.data;
      if (view.code !== 0 || (bv ? video?.bvid !== link.id : 'av' + video?.aid !== link.id)) {
        return { status: 'unavailable', link };
      }
      if (!/^BV[A-Za-z0-9]{10}$/u.test(video.bvid ?? '')) return { status: 'unavailable', link };
      const page = video.pages?.find(page => page.page === link.part);
      if (!Number.isSafeInteger(page?.cid) || page.cid < 1) return { status: 'part_unavailable', link };
      if (!Number.isFinite(page.duration) || page.duration <= 0) return { status: 'track_unavailable', link };
      const title = clean(video.title, 180);
      const partTitle = clean(page.part, 150);
      const playerURL = new URL(api + '/x/player/v2');
      playerURL.searchParams.set('bvid', video.bvid);
      playerURL.searchParams.set('cid', String(page.cid));
      const { payload: player } = await request(this.#fetch, playerURL, { session: this.#session, signal });
      if (player.code === -101) return { status: 'login_required', link };
      if (player.code !== 0) return { status: 'unavailable', link };
      if ((player.data?.cid != null && String(player.data.cid) !== String(page.cid)) ||
          (player.data?.bvid != null && player.data.bvid !== video.bvid) ||
          (player.data?.aid != null && video.aid != null && String(player.data.aid) !== String(video.aid))) {
        return { status: 'track_unavailable', link };
      }
      const tracks = player.data?.subtitle?.subtitles;
      if (!Array.isArray(tracks) || !tracks.length) {
        const status = await this.#sessionStatus(signal);
        return { status: status === 'signed_in' ? 'no_subtitles' : status, link };
      }
      const humanTracks = tracks.filter(track => !String(track?.lan ?? '').startsWith('ai-'));
      if (!humanTracks.length) return { status: 'automatic_track_unverified', link };
      const candidates = humanTracks.flatMap(track => {
        const url = subtitleURL(track?.subtitle_url);
        return url ? [{ url, language: clean(track.lan, 30), label: clean(track.lan_doc, 80) }] : [];
      });
      candidates.sort((a, b) => preference(a.language) - preference(b.language));
      for (const track of candidates.slice(0, 2)) {
        try {
          const { payload } = await request(this.#fetch, track.url, { signal, limit: 2 * 1024 * 1024 });
          if (Array.isArray(payload?.body) && payload.body.some(cue =>
            Number.isFinite(cue?.to) && cue.to > page.duration + 2)) continue;
          const rows = captionRows(payload?.body);
          if (rows.length) return { status: 'subtitles', link, title, partTitle, rows,
            total: payload.body.length, language: track.language, label: track.label };
        } catch {
          signal?.throwIfAborted();
        }
      }
      return { status: 'track_unavailable', link };
    } catch {
      signal?.throwIfAborted();
      return { status: 'unavailable', link };
    }
  }
}

function subtitleURL(value) {
  if (typeof value !== 'string') return;
  const url = URL.parse(value.startsWith('//') ? 'https:' + value : value);
  if (url?.protocol !== 'https:' || url.username || url.password || url.port) return;
  if (cdnHosts.has(url.hostname) && url.pathname.startsWith('/bfs/subtitle/')) return url;
}

function preference(lan) {
  if (/^(zh|yue)(-|$)/u.test(lan)) return 0;
  return 1;
}

function captionRows(body) {
  if (!Array.isArray(body)) return [];
  return body.slice(0, 5000).flatMap(cue => {
    const text = clean(cue?.content, 300);
    const { from, to } = cue ?? {};
    return text && Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to >= from
      ? [{ from, to, text }] : [];
  }).sort((a, b) => a.from - b.from);
}

function clock(seconds) {
  const time = Math.floor(seconds);
  return [Math.floor(time / 60), time % 60].map(n => String(n).padStart(2, '0')).join(':');
}

function evenlySpaced(rows, limit) {
  if (rows.length <= limit) return rows;
  return Array.from({ length: limit }, (_, i) => rows[Math.round(i * (rows.length - 1) / (limit - 1))]);
}

const rowText = (row, length) => '[' + clock(row.from) + '] ' + row.text.slice(0, length);
const soundMarker = /^(?:(?:背景)?音乐|(?:观众)?掌声|音效|静音|无声|(?:background )?music|instrumental|applause|silence)$/iu;

export async function bilibiliReply(caption, fallback, options) {
  const { draft, signal } = options;
  const { link, status } = caption;
  if (status !== 'subtitles') {
    const detail = {
      login_required: 'Spark 的 B 站专用账号需要登录。请打开「B 站登录」，完成后重发同一条链接。',
      no_subtitles: '这个分 P 的播放器接口没有返回字幕轨。',
      part_unavailable: '找不到链接指定的分 P。',
      automatic_track_unverified: 'B 站这次只返回自动字幕，Saya 暂无法确认它与该视频一致。',
      track_unavailable: '没能取得并核对该分 P 的字幕正文。',
      unavailable: '这次未能确认字幕内容。',
    }[status];
    const result = await fallback(link, signal);
    return { ...result, text: detail + '\n\n' + result.text, source: { ...result.source, captions: status } };
  }
  const { rows, title, partTitle, language, label, total } = caption;
  const spoken = rows.filter(row => {
    const text = row.text.replace(/^[♪♫【〔［\[(（\s]+|[♪♫】〕］\])）\s]+$/gu, '');
    return text && !soundMarker.test(text);
  });
  const sample = evenlySpaced(spoken, 32);
  const limited = sample.length !== total || sample.some(row => row.text.length > 84);
  const summary = sample.length ? await answerPublicReading({
    kind: 'subtitles', title, partTitle, part: link.part, sampled: limited, captions: sample.map(row => rowText(row, 84)),
  }, options) : undefined;
  const coverage = '读取 P' + link.part + ' 的' + (label || language || '平台') + '字幕 ' + rows.length + ' 句。';
  const excerpts = evenlySpaced(spoken.length ? spoken : rows, 3).map(row => rowText(row, 150)).join('\n');
  return {
    text: [
      'B 站视频《' + (title || link.id) + '》' + (partTitle ? ' · ' + partTitle : ''),
      coverage + (limited && summary ? '模型使用 ' + sample.length + ' 句时间分布样本。' : ''),
      summary ? (draft ? '评论草稿\n' : '字幕要点\n') + summary
        : !sample.length ? '字幕只有音乐或音效标记，无法据此总结内容。'
          : draft ? '这次未生成草稿，下面是读到的字幕片段。' : '下面是实际读到的字幕片段。',
      '字幕摘录\n' + excerpts,
      '本次读取了字幕，画面和原始音频未读取。',
    ].join('\n\n'),
    source: { platform: 'bilibili', url: link.url, status: 'subtitles', fields: ['subtitles'],
      part: link.part, caption_count: rows.length, ...(language && { language }), ...(summary && { model_answer: true }) },
  };
}

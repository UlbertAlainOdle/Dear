import { parseFragment } from 'parse5';
import { ProxyAgent } from 'undici';

const biliHosts = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com']);
const xHosts = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']);
const xEmbed = 'https://publish.x.com/oembed';
const sentence = new Intl.Segmenter('zh', { granularity: 'sentence' });
const maxBytes = 256 * 1024;
const allowedRedirects = new Set([301, 302, 303, 307, 308]);

class LinkError extends Error {
  constructor(reason, status) {
    super(reason);
    this.status = status;
  }
}

function target(url) {
  if (!['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password) return null;
  if (biliHosts.has(url.hostname)) {
    const id = /^\/video\/(BV[A-Za-z0-9]{10}|av[1-9]\d{0,18})\/?$/u.exec(url.pathname)?.[1];
    const part = url.searchParams.get('p') ?? '1';
    if (id && /^[1-9]\d{0,4}$/u.test(part)) {
      return { platform: 'bilibili', id, part: Number(part),
        url: `https://www.bilibili.com/video/${id}/${part === '1' ? '' : `?p=${part}`}` };
    }
  }
  if (url.hostname === 'b23.tv' && /^\/[A-Za-z\d]{1,32}\/?$/u.test(url.pathname)) {
    return { platform: 'bilibili', url: `https://b23.tv${url.pathname}`, short: true };
  }
  if (xHosts.has(url.hostname)) {
    const match = /^\/(i\/web|[A-Za-z0-9_]{1,15})\/status\/([1-9]\d{0,19})(?:\/(?:photo|video)\/\d{1,2})?\/?$/u.exec(url.pathname);
    if (match) return { platform: 'x', id: match[2], url: `https://x.com/${match[1]}/status/${match[2]}` };
  }
  return null;
}

export function publicLinkIntent(content) {
  const urls = Array.from(content.matchAll(/https?:\/\/[^\s<>"'「」“”。，！？；、）】》]+/giu), ([raw]) =>
    URL.parse(raw.replace(/[.,)!?;\]]+$/u, ''))).filter(Boolean);
  const supported = urls.filter(url => biliHosts.has(url.hostname) || xHosts.has(url.hostname) || url.hostname === 'b23.tv');
  if (!supported.length || /(?:别|不要|不用|无需|先不)(?:去)?(?:打开|访问|读取|点开|联网)/u.test(content)) return undefined;
  if (urls.length !== 1) return { reason: 'multiple_links', text: '请一次贴一条要我读的公开链接。' };
  return target(supported[0]) ?? {
    reason: 'unsupported_link', text: '请提供 B 站的具体视频链接，或 X 的单条公开帖子链接。',
  };
}

export function publicLinkFollowUp(content) {
  if (/https?:\/\/|(?:别|不要|不用|无需|先不).{0,5}(?:重读|重新加载|打开|读取|访问|联网)/iu.test(content)) return;
  const mention = /(?:刚才|前面|上面|前一|上一)(?:的)?(?:那|这)?(?:一)?(?:个|条|部|段)?\s*(B\s*站视频|X\s*帖子|视频|帖子|贴文|字幕|链接)/iu.exec(content);
  if (!mention) return;
  const targetKind = mention[1];
  const platform = /视频|字幕/u.test(targetKind) ? 'bilibili' : /帖|贴文/u.test(targetKind) ? 'x' : undefined;
  return { platform };
}

function clean(value, limit) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u202a-\u202e\u2066-\u2069]/gu, '').replace(/[\s\u0000-\u001f]+/gu, ' ').trim().slice(0, limit).trim();
}

function excerpt(value) {
  const text = clean(value, 2000).replace(/[-=─]{4,}/gu, ' ').replace(/ {2,}/gu, ' ').trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return '';
  const first = Array.from(sentence.segment(text), part => part.segment).slice(0, 2).join('').trim();
  return first.length > 220 ? `${first.slice(0, 219).trimEnd()}…` : first;
}

async function request(fetcher, url, signal, accept) {
  return fetcher(url, {
    method: 'GET', redirect: 'manual', signal,
    headers: { Accept: accept, 'User-Agent': 'Saya public-link reader/0.1' },
  });
}

async function json(fetcher, url, signal) {
  const response = await request(fetcher, url, signal, 'application/json');
  return readPublicJson(response);
}

export async function readPublicJson(response, limit = maxBytes) {
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    await response.body?.cancel();
    throw new LinkError(response.ok ? 'unexpected_response' : 'platform_http', response.status);
  }
  if (!response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new LinkError('unexpected_response');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new LinkError('unexpected_response');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel();
  }
}

export async function resolveBili(link, fetcher, signal) {
  const response = await request(fetcher, link.url, signal, '*/*');
  const location = response.headers.get('location');
  await response.body?.cancel();
  if (!allowedRedirects.has(response.status) || !location) throw new LinkError('short_link', response.status);
  const destination = URL.parse(location, link.url);
  const resolved = destination && target(destination);
  if (!resolved || resolved.platform !== 'bilibili' || resolved.short) throw new LinkError('short_link');
  return resolved;
}

async function readBili(link, fetcher, signal) {
  const url = new URL('https://api.bilibili.com/x/web-interface/view');
  if (link.id.startsWith('BV')) url.searchParams.set('bvid', link.id);
  else url.searchParams.set('aid', link.id.slice(2));
  const body = await json(fetcher, url, signal);
  if (body?.code !== 0) throw new LinkError('platform_code', Number.isSafeInteger(body?.code) ? body.code : undefined);
  const row = body.data;
  if (!row || (link.id.startsWith('BV') ? row.bvid !== link.id : String(row.aid) !== link.id.slice(2))) {
    throw new LinkError('source_mismatch');
  }
  const title = clean(row.title, 180);
  const author = clean(row.owner?.name, 80);
  const description = clean(row.desc, 1800);
  const summary = excerpt(description);
  const fields = [title && 'title', author && 'author', summary && 'description'].filter(Boolean);
  if (!fields.length) throw new LinkError('no_content');
  return {
    status: summary ? 'excerpt' : 'metadata_only', fields,
    reading: summary ? { kind: 'description', title, author, text: description } : undefined,
    text: [
      title && `B 站视频《${title}》${author ? `，UP 主 ${author}` : ''}。`,
      !title && author && `B 站返回了 UP 主 ${author}。`,
      summary ? `简介提要（原文摘录）\n${summary}` : '这次只拿到上面的元数据，暂无可用简介。',
      '本次只读取公开元数据。字幕、评论、画面和音频未读取。',
    ].filter(Boolean).join('\n'),
  };
}

function htmlText(node) {
  if (node.nodeName === '#text') return node.value;
  if (node.tagName === 'br') return ' ';
  if (['script', 'style', 'template'].includes(node.tagName)) return '';
  return (node.childNodes ?? []).map(htmlText).join('');
}

async function readX(link, fetcher, signal) {
  const url = new URL(xEmbed);
  url.search = new URLSearchParams({ url: link.url, omit_script: '1', dnt: '1', hide_thread: 'true' });
  const body = await json(fetcher, url, signal);
  const source = typeof body?.url === 'string' && URL.parse(body.url);
  if (!source || target(source)?.id !== link.id || !xHosts.has(source.hostname)) throw new LinkError('source_mismatch');
  if (typeof body.html !== 'string') throw new LinkError('unexpected_response');
  const quote = parseFragment(body.html).childNodes.find(node => node.tagName === 'blockquote' &&
    node.attrs.some(attr => attr.name === 'class' && attr.value.split(/\s+/u).includes('twitter-tweet')));
  if (!quote) throw new LinkError('unexpected_response');
  const post = quote.childNodes.find(node => node.tagName === 'p');
  const postText = clean(post && htmlText(post).replace(/(?:https?:\/\/)?(?:t\.co|pic\.x\.com|pic\.twitter\.com)\/[A-Za-z\d]+/gu, ''), 2400);
  const summary = excerpt(postText);
  const author = clean(body.author_name, 80);
  const fields = [author && 'author', summary && 'post_text'].filter(Boolean);
  if (!fields.length) throw new LinkError('no_content');
  return {
    status: summary ? 'excerpt' : 'metadata_only', fields,
    reading: summary ? { kind: 'post_text', author, text: postText } : undefined,
    text: [
      author && `X 发帖账号显示名为 ${author}。`,
      summary ? `正文提要（原文摘录）\n${summary}` : '官方嵌入接口未返回可用正文。',
      '本次只读取官方嵌入接口提供的帖子资料。图片、视频、回复和完整串文未读取。',
    ].filter(Boolean).join('\n'),
  };
}

export function createPublicLinkReader(proxyUrl) {
  let dispatcher;
  if (proxyUrl) {
    const proxy = new URL(proxyUrl);
    if (proxy.protocol !== 'http:' || proxy.hostname !== '127.0.0.1' || !proxy.port ||
        proxy.pathname !== '/' || proxy.username || proxy.password || proxy.search || proxy.hash) {
      throw new Error('X public reads require a loopback HTTP proxy URL');
    }
    dispatcher = new ProxyAgent(proxy.href);
  }
  return (intent, signal) => readPublicLink(intent, {
    signal, xFetcher: dispatcher ? (url, options) => fetch(url, { ...options, dispatcher }) : fetch,
  });
}

export async function readPublicLink(intent, { signal, fetcher = fetch, xFetcher = fetcher } = {}) {
  if (intent.reason) return { text: intent.text, source: { status: 'invalid', reason: intent.reason, fields: [] } };
  const url = typeof intent.url === 'string' && URL.parse(intent.url);
  let link = url && target(url);
  if (!link) {
    return {
      text: '这条链接无法识别为可读取的 B 站视频或 X 帖子。',
      source: { status: 'invalid', reason: 'unsupported_link', fields: [] },
    };
  }
  const timeout = AbortSignal.timeout(9000);
  const networkSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    if (link.short) link = await resolveBili(link, fetcher, networkSignal);
    const { text, status, fields, reading } = link.platform === 'bilibili'
      ? await readBili(link, fetcher, networkSignal) : await readX(link, xFetcher, networkSignal);
    return { text, source: { status, platform: link.platform, url: link.url, fields }, ...(reading && { reading }) };
  } catch (error) {
    signal?.throwIfAborted();
    const reason = timeout.aborted ? 'timeout' : error instanceof LinkError ? error.message : 'unreadable';
    const status = !timeout.aborted && error instanceof LinkError ? error.status : undefined;
    const detail = {
      timeout: '访问超时', platform_http: `平台返回 HTTP ${status}`, platform_code: `平台返回错误${status === undefined ? '' : `代码 ${status}`}`,
      short_link: '短链未解析为允许读取的 B 站视频', source_mismatch: '响应无法与所贴链接对应',
      no_content: '平台没有提供可用内容', unexpected_response: '平台响应无法解析为可用内容', unreadable: '访问失败或响应无法解析',
    }[reason];
    return {
      text: `这次没有读到可总结的内容（${detail}）。你可以贴出简介、字幕或帖子正文作为材料。`,
      source: { status: 'unavailable', platform: link.platform, url: link.url, reason, platform_status: status, fields: [] },
    };
  }
}

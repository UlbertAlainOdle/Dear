import { readFile } from 'node:fs/promises';

const root = '/favorites/';
const backend = 'http://127.0.0.1:16302';
const actor = '910000000000000001';
const page = new URL('../../Code/static/qq-favorites.html', import.meta.url);
const script = new URL('../../Code/static/js/qq_favorites.js', import.meta.url);

export async function serveFavorites(req, res, path, { origin, admin }) {
  if (!path.startsWith(root)) return false;
  const headers = {
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'self'; img-src 'self' blob:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    'referrer-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
  };
  const respond = (code, type, body) => res.writeHead(code, { ...headers, 'content-type': type }).end(body);
  const fail = (code, detail) => respond(code, 'application/json; charset=utf-8', JSON.stringify({ detail }));
  try {
    const url = new URL(path, origin);
    if (req.method === 'GET' && url.pathname === root) {
      respond(200, 'text/html; charset=utf-8', (await readFile(page, 'utf8'))
        .replace('/static/js/qq_favorites.js', '/qq-login/favorites/qq_favorites.js'));
      return true;
    }
    if (req.method === 'GET' && url.pathname === root + 'qq_favorites.js') {
      respond(200, 'text/javascript; charset=utf-8', await readFile(script));
      return true;
    }
    const action = url.pathname.slice(root.length);
    const read = req.method === 'GET' && (
      ['api/favorites', 'api/expression-policy'].includes(action) ||
      /^api\/favorites\/[a-f0-9]{32}\/preview$/u.test(action));
    const write = req.method === 'POST' &&
      /^api\/(?:favorites\/(?:import|select|refresh|analyze)|expression-policy)$/u.test(action);
    if (!read && (!write || req.headers.origin !== origin)) {
      fail(write ? 403 : 404, '此操作不可用。');
      return true;
    }
    const target = new URL('/api/qq/' + action.slice('api/'.length), backend);
    target.searchParams.set('owner_id', actor);
    if (action === 'api/favorites/analyze') target.searchParams.set('key', url.searchParams.get('key') || '');
    let body;
    if (write) {
      let size = 0;
      const chunks = [];
      const limit = action.endsWith('/import') ? 4 * 1024 * 1024 + 4096 : 256 * 1024;
      for await (const chunk of req) {
        if ((size += chunk.length) > limit) {
          fail(413, '上传内容过大。');
          return true;
        }
        chunks.push(chunk);
      }
      const submitted = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      body = JSON.stringify({ ...submitted, owner_id: actor });
    }
    const reply = await fetch(target, {
      method: write ? (action === 'api/expression-policy' ? 'PUT' : 'POST') : 'GET',
      headers: { authorization: 'Bearer ' + admin, origin: backend, 'content-type': 'application/json' },
      body, redirect: 'error', signal: AbortSignal.timeout(action.endsWith('/analyze') ? 65_000 : 25_000),
    });
    respond(reply.status, reply.headers.get('content-type') || 'application/json', Buffer.from(await reply.arrayBuffer()));
  } catch (error) {
    fail(error instanceof SyntaxError ? 400 : 503, '收藏操作暂不可用。');
  }
  return true;
}

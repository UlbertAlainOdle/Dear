import { createServer, request } from 'node:http';
import { constants } from 'node:fs';
import { readFile } from 'node:fs/promises';

const publishedFiles = new Map([
  ['Saya-PC-2026-11-19.zip', ['../dist/Saya-PC-2026-11-19.zip', 'application/zip', 'attachment']],
  ['Saya-PC-2026-11-19.zip.sha256', ['../dist/Saya-PC-2026-11-19.zip.sha256', 'text/plain; charset=utf-8', 'attachment']],
  ['Saya-Desktop-2026-11-19.zip', ['../dist/Saya-Desktop-2026-11-19.zip', 'application/zip', 'attachment']],
  ['Saya-Desktop-2026-11-19.zip.sha256',
    ['../dist/Saya-Desktop-2026-11-19.zip.sha256', 'text/plain; charset=utf-8', 'attachment']],
  ['saya-original-qwen-neutral.wav',
    ['../../Code/docs/experiments/qwen-mood/direction/vector-routes/neutral-synthesize.wav', 'audio/wav', 'inline']],
  ['saya-rebuilt-qwen-neutral.wav',
    ['../../plans/results/2026-11-19-qwen-design-rebuild/neutral.wav', 'audio/wav', 'inline']],
  ['saya-rebuilt-qwen-sad.wav',
    ['../../plans/results/2026-11-19-qwen-design-rebuild/sad.wav', 'audio/wav', 'inline']],
  ['saya-qwen-archived-speech-reference.wav',
    ['../../plans/results/2026-11-19-qwen-omni/neutral.wav', 'audio/wav', 'inline']],
]);

async function sendPublishedFile(res, name) {
  const file = publishedFiles.get(name);
  let data;
  if (file) {
    data = await readFile(new URL(file[0], import.meta.url), {
      flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    }).catch(() => undefined);
  }
  if (res.destroyed) return;
  if (!data) {
    res.writeHead(404, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  res.writeHead(200, {
    'Content-Type': file[1],
    'Content-Length': data.length,
    'Content-Disposition': `${file[2]}; filename="${name}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(data);
}

const researchOwnerPaths = new Set([
  '/api/research/access', '/api/research/review', '/api/research/operations', '/api/research/operations/approval',
  '/api/research/operations/skill',
]);

export function createPrivateWeb({ host, owner, upstreamPort, legacyPort, researchOwnerToken }) {
  if (!/^[a-z0-9.-]+\.ts\.net$/u.test(host) || !/^[^\s@]+@[^\s@]+$/u.test(owner) ||
      !Number.isSafeInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535 ||
      (legacyPort !== undefined && (!Number.isSafeInteger(legacyPort) || legacyPort < 1 || legacyPort > 65535))) {
    throw new Error('Invalid private web configuration');
  }
  const origin = 'https://' + host;
  const upstream = '127.0.0.1:' + upstreamPort;
  const webSockets = new Set();
  const server = createServer((req, res) => {
    const path = req.url?.split('?')[0];
    const windowToken = req.headers['x-saya-web-window'];
    const commonVoiceAsset = ['/static/js/pcm_voice_player.js', '/static/js/pcm_voice_worklet.js'].includes(path);
    const legacy = legacyPort && (windowToken || (path?.startsWith('/static/') && !commonVoiceAsset) ||
      path?.startsWith('/MMD/') || ['/api/web-window/status', '/api/device-backup', '/voice-legacy.js',
        '/legacy-backup.js'].includes(path));
    const read = req.method === 'GET' || req.method === 'HEAD';
    if (req.headers['tailscale-user-login'] !== owner ||
        (req.headers.origin && req.headers.origin !== origin) ||
        !(read || req.method === 'POST' || (legacy && ['PUT', 'PATCH', 'DELETE'].includes(req.method))) ||
        !req.url?.startsWith('/') || req.url.startsWith('//') ||
        (!read && (req.headers['sec-fetch-site'] === 'cross-site' ||
          (legacy && (!windowToken || req.headers.origin !== origin))))) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('请在 Tailscale 中使用获准的个人账号访问 Saya。');
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/files/')) {
      void sendPublishedFile(res, req.url.slice('/files/'.length));
      return;
    }
    const qqLogin = path === '/qq-login' || path?.startsWith('/qq-login/');
    const port = qqLogin ? 16299 : legacy ? legacyPort : upstreamPort;
    const destination = qqLogin ? '127.0.0.1:16299' : legacy ? '127.0.0.1:' + legacyPort : upstream;
    const headers = { host: destination };
    if (qqLogin) headers['tailscale-user-login'] = owner;
    if (!legacy && researchOwnerToken && researchOwnerPaths.has(path)) {
      headers['x-saya-research-owner'] = researchOwnerToken;
    }
    const forward = ['content-type', 'content-length', 'last-event-id'];
    if (legacy) forward.push('x-saya-web-window', 'x-saya-qq-ui', 'cookie', 'range', 'if-range');
    for (const name of forward) {
      if (req.headers[name]) headers[name] = req.headers[name];
    }
    if (req.headers.origin) headers.origin = qqLogin ? origin : 'http://' + destination;
    const target = request({
      hostname: '127.0.0.1', port, path: req.url, method: req.method, headers,
    }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    target.on('error', () => {
      if (res.headersSent) res.destroy();
      else {
        res.writeHead(502, { 'Cache-Control': 'no-store' });
        res.end();
      }
    });
    res.once('close', () => target.destroy());
    req.pipe(target);
  });
  if (legacyPort) {
    server.on('upgrade', (req, socket, head) => {
      if (req.url !== '/api/web-window/connect' || req.method !== 'GET' ||
          req.headers['tailscale-user-login'] !== owner || req.headers.origin !== origin ||
          req.headers.upgrade?.toLowerCase() !== 'websocket' ||
          !req.headers['sec-websocket-key'] || req.headers['sec-websocket-version'] !== '13') {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      webSockets.add(socket);
      socket.once('close', () => webSockets.delete(socket));
      const destination = '127.0.0.1:' + legacyPort;
      const target = request({
        hostname: '127.0.0.1', port: legacyPort, path: req.url,
        headers: {
          host: destination, origin: 'http://' + destination, upgrade: 'websocket', connection: 'Upgrade',
          'sec-websocket-key': req.headers['sec-websocket-key'], 'sec-websocket-version': '13',
        },
      });
      target.on('upgrade', (response, peer, pending) => {
        peer.on('error', () => socket.destroy());
        socket.once('close', () => peer.destroy());
        peer.once('close', () => socket.destroy());
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: ' + response.headers['sec-websocket-accept'] + '\r\n\r\n');
        if (pending.length) socket.write(pending);
        if (head.length) peer.write(head);
        socket.pipe(peer).pipe(socket);
      });
      target.on('response', response => { response.resume(); socket.destroy(); });
      target.on('error', () => socket.destroy());
      socket.on('error', () => target.destroy());
      socket.once('close', () => target.destroy());
      target.end();
    });
  }
  server.closeWebSockets = () => {
    for (const socket of webSockets) socket.destroy();
  };
  return server;
}

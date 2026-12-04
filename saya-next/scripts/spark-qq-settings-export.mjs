const root = '/settings-export';
const filename = 'saya-settings.json';
const actor = '910000000000000001';

export async function serveSettingsExport(req, res, path, access, backend = 'http://127.0.0.1:16302') {
  const { origin, admin } = typeof access === 'string' ? { admin: access } : access;
  const download = path === root + '/' + filename && req.method === 'GET';
  const upload = path === root + '/upload/' + filename && req.method === 'POST';
  const otherUpload = path.startsWith(root + '/upload/') && req.method === 'POST' && !upload;
  const restore = path === root + '/restore' && req.method === 'POST';
  const url = new URL(path, 'http://127.0.0.1');
  const attachmentPath = /^\/private-attachments(?:\/memory-options|\/[a-f0-9]{32})?$/u.test(url.pathname);
  const attachmentRead = attachmentPath && req.method === 'GET';
  const attachmentWrite = /^\/private-attachments\/[a-f0-9]{32}\/(?:revoke|link|unlink)$/u.test(path) && req.method === 'POST';
  const initiative = path === '/proactive';
  const initiativeRead = initiative && req.method === 'GET';
  const initiativeWrite = initiative && req.method === 'POST';
  if (!download && !upload && !otherUpload && !restore && !attachmentRead && !attachmentWrite &&
      !initiativeRead && !initiativeWrite) return false;
  const send = (code, body, headers = {}) => res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    ...headers,
  }).end(body);
  const message = (code, detail) => send(code, JSON.stringify({ message: detail }));
  if (req.method === 'POST' && (!origin || req.headers.origin !== origin)) {
    message(403, '请从 QQ 登录页更新设定。');
    return true;
  }
  if (otherUpload) {
    message(400, '请选择同名的 saya-settings.json。');
    return true;
  }
  try {
    let body;
    if (req.method === 'POST') {
      const chunks = [];
      let size = 0;
      const limit = upload ? 8192 : 512;
      for await (const chunk of req) {
        if ((size += chunk.length) > limit) {
          message(413, '文件或请求过大。');
          return true;
        }
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks);
    }
    const action = initiative ? 'proactive/owner-switch' : attachmentPath || attachmentWrite ? url.pathname.slice(1) + url.search
      : download ? 'settings-export' : restore ? 'settings-import/restore' : 'settings-import';
    const response = await fetch(backend + '/api/qq/' + action, {
      method: req.method, body,
      headers: { authorization: 'Bearer ' + admin, 'content-type': 'application/json',
        'x-saya-settings-owner': actor, ...(upload && { 'x-saya-settings-filename': filename }) },
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (download && !response.ok) throw new Error('settings_export_unavailable');
    const disposition = response.headers.get('content-disposition');
    send(response.status, Buffer.from(await response.arrayBuffer()), disposition ? {
      'content-disposition': disposition, 'content-type': response.headers.get('content-type'),
    } : {});
  } catch {
    message(503, initiative ? '主动互动状态暂时无法确认，请刷新重试。'
      : download ? 'Saya 的设定文件暂时无法读取。' : '设定更新的结果暂时无法确认。请下载当前设定核对。');
  }
  return true;
}

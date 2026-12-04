const button = document.getElementById('generate');
const image = document.getElementById('login-qr');
const status = document.getElementById('login-status');
const messages = new Map(Object.entries({
  signed_in: 'Spark 已登录 B 站。可以返回聊天发视频链接。',
  login_required: 'Spark 尚未登录，或会话已过期。',
  waiting: '等待扫码。',
  scanned: '已扫码，请在哔哩哔哩 App 内确认。',
  expired: '二维码已过期，请重新生成。',
  unavailable: 'B 站暂未返回可用结果。可以稍后重试。',
  idle: '请先生成二维码。',
}));
const waiting = new Set(['waiting', 'scanned']);
let timer;

async function request(path, post = false) {
  const response = await fetch('/api/bilibili/' + path, post ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  } : {});
  return (await response.json()) ?? { status: 'unavailable' };
}

function render(result) {
  status.textContent = messages.get(result.status) ?? messages.get('unavailable');
  if (result.qr?.startsWith('data:image/png;base64,')) {
    image.src = result.qr;
    image.hidden = false;
  }
  button.disabled = waiting.has(result.status);
  if (!waiting.has(result.status)) {
    image.removeAttribute('src');
    image.hidden = true;
    return;
  }
  timer = setTimeout(() => update('login/poll', true), 2600);
}

async function update(path, post) {
  try {
    render(await request(path, post));
  } catch {
    render({ status: 'unavailable' });
  }
}

button.onclick = () => {
  clearTimeout(timer);
  button.disabled = true;
  status.textContent = '正在向 B 站请求二维码。';
  void update('login/start', true);
};
button.disabled = true;
void update('status', false);

const status = document.getElementById('status');
const messages = {
  unsupported: '请先切到 www.bilibili.com 的具体视频页面。',
  player_missing: '播放器尚未就绪。打开 CC 并开始播放后再试。',
  collecting: '正在记录实际显示的字幕。结束后回来点击「停止并保存」。',
  empty: '本次没有读到字幕。请核对 CC 是否开启，以及画面是否已经显示字幕。',
};

async function act(action) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https:\/\/www\.bilibili\.com\/video\//u.test(tab.url)) {
    status.textContent = messages.unsupported;
    return;
  }
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['capture.js'] });
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id }, args: [action], func: name => globalThis.SayaBiliCaption[name](),
  });
  if (result.captions) {
    const file = new Blob([JSON.stringify(result.captions, null, 2)], { type: 'application/json' });
    const href = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = href;
    link.download = 'saya-bilibili-captions.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(href), 10000);
    status.textContent = `保存了 ${result.captions.rows.length} 条字幕。播放器采样可能只覆盖部分视频。`;
  } else {
    status.textContent = messages[result.status] ?? `读取到 ${result.count} 条已加载字幕，可以保存。`;
  }
}

for (const [id, action] of [['start', 'start'], ['save', 'export']]) {
  document.getElementById(id).addEventListener('click', () => {
    act(action).catch(() => { status.textContent = '无法读取当前标签页。请重新打开视频页并核对扩展权限。'; });
  });
}

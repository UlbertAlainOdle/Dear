window.SayaWebWindow?.whenReady(() => {
  const button = document.getElementById('saya-device-backup');
  const status = document.getElementById('backup-restore-status');
  if (!button || !status) return;

  button.addEventListener('click', async () => {
    const scopes = Array.from(document.querySelectorAll('#backup-scope-grid input:checked'), input => input.value);
    if (!scopes.length) {
      status.textContent = '请先选择要备份的数据。';
      return;
    }
    button.disabled = true;
    status.textContent = '';
    try {
      const destination = window.showDirectoryPicker ? await window.showDirectoryPicker({
        id: 'saya-device-backup', mode: 'readwrite',
      }) : null;
      status.textContent = '正在生成备份…';
      const response = await fetch('/api/device-backup', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scopes }),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(typeof error?.detail === 'string' ? error.detail : '无法生成备份。');
      }
      const filename = /filename="(saya-backup-\d{8}-\d{6}-\d{6}\.zip)"/u.exec(
        response.headers.get('Content-Disposition') ?? '')?.[1];
      if (!filename) throw new Error('服务端未返回有效的备份文件名。');
      if (destination) {
        const file = await destination.getFileHandle(filename, { create: true });
        await response.body.pipeTo(await file.createWritable());
        status.textContent = `已保存 ${filename}。`;
      } else {
        const url = URL.createObjectURL(await response.blob());
        const download = Object.assign(document.createElement('a'), { href: url, download: filename });
        download.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        status.textContent = '备份已交给浏览器下载。';
      }
    } catch (error) {
      status.textContent = error.name === 'AbortError' ? '已取消备份。' : error.message;
    } finally {
      button.disabled = false;
    }
  });
});

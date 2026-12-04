(() => {
  const extensions = /\.(pmx|pmd|vmd|png|bmp|sph|spa|jpe?g|tga|dds|gif|webp)$/iu;
  const key = path => path.replaceAll('\\', '/').normalize('NFC').toLowerCase();
  const encodePath = path => path.split('/').map(encodeURIComponent).join('/');

  async function storedHandle(mode, handle) {
    if (!window.indexedDB) return undefined;
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('saya-local-mmd', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('folders');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction('folders', mode);
        const store = transaction.objectStore('folders');
        const request = mode === 'readonly' ? store.get('mmd') : store.put(handle, 'mmd');
        transaction.oncomplete = () => resolve(request.result);
        transaction.onabort = () => reject(transaction.error);
      });
    } finally { db.close(); }
  }

  async function* scan(handle, directory = '') {
    for await (const [name, entry] of handle.entries()) {
      const path = directory + name;
      if (entry.kind === 'directory') yield* scan(entry, path + '/');
      else if (extensions.test(path)) yield [path, await entry.getFile()];
    }
  }

  window.SayaLocalMmd = function create(models, onChange) {
    const button = document.getElementById('mmd-local-folder');
    const input = document.getElementById('mmd-local-input');
    const status = document.getElementById('mmd-local-status');
    const blobs = new Map();
    let files;
    let unavailable;
    let selection = 0;
    let directoryStatus = '';
    let modelMessage = '';
    let motionMessage = '';

    function refreshStatus() {
      status.textContent = `${directoryStatus}${modelMessage}${motionMessage}`;
    }

    function pathFor(address) {
      try {
        const url = new URL(address.replaceAll('\\', '/'), location.href);
        if (url.origin === location.origin && url.pathname.startsWith('/MMD/')) {
          const encoded = url.pathname.slice(5).replace(/%(?![\da-f]{2})/giu, '%25');
          return key(decodeURIComponent(encoded));
        }
      } catch { /* invalid model resource URL */ }
      return null;
    }

    function resetUrls() {
      for (const url of blobs.values()) URL.revokeObjectURL(url);
      blobs.clear();
      if (unavailable) URL.revokeObjectURL(unavailable);
      unavailable = undefined;
    }

    function install(entries, folder) {
      const next = new Map();
      const ambiguous = new Set();
      for (const [path, file] of entries) {
        if (!extensions.test(path)) continue;
        const id = key(path);
        if (next.has(id)) ambiguous.add(id);
        next.set(id, { path, file });
      }
      for (const id of ambiguous) next.delete(id);
      const available = models.filter(model => next.has(pathFor(model.url))).map(model => model.id);
      if (!available.length) {
        status.textContent = '没有找到原版模型。请选择包含各角色子目录的 MMD 文件夹。';
        return false;
      }
      resetUrls();
      files = next;
      directoryStatus = `已连接此设备的 ${folder} 目录，找到 ${available.length} 个模型。`;
      modelMessage = motionMessage = '';
      refreshStatus();
      onChange(available);
      return true;
    }

    async function installHandle(handle, generation) {
      const entries = [];
      for await (const row of scan(handle)) entries.push(row);
      return generation === selection && install(entries, handle.name);
    }

    async function restore() {
      const generation = selection;
      try {
        const handle = await storedHandle('readonly');
        if (handle && await handle.queryPermission({ mode: 'read' }) === 'granted') {
          if (await installHandle(handle, generation)) return true;
        }
      } catch { /* the directory picker can re-establish access */ }
      return Boolean(files);
    }

    button.addEventListener('click', async () => {
      if (typeof window.showDirectoryPicker !== 'function') { input.click(); return; }
      const generation = ++selection;
      button.disabled = true;
      try {
        const handle = await window.showDirectoryPicker({ id: 'saya-mmd', mode: 'read' });
        if (await installHandle(handle, generation)) void storedHandle('readwrite', handle).catch(() => {});
      } catch (error) {
        if (error.name !== 'AbortError') status.textContent = '读取目录失败。可使用兼容目录选择重新尝试。';
      } finally { button.disabled = false; }
    });
    document.getElementById('mmd-local-fallback').addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
      const selected = Array.from(input.files);
      if (!selected.length) return;
      selection += 1;
      const folder = selected[0].webkitRelativePath.split('/')[0];
      install(selected.map(file => [file.webkitRelativePath.slice(folder.length + 1), file]), folder);
      input.value = '';
    });
    window.addEventListener('pagehide', event => { if (!event.persisted) resetUrls(); });

    return {
      restore,
      get active() { return Boolean(files); },
      modelStatus(message) {
        if (!files) return;
        modelMessage = message;
        refreshStatus();
      },
      resolve(url) {
        if (!files || /^(?:data|blob):/iu.test(url)) return url;
        const id = pathFor(url);
        const entry = files.get(id);
        if (!entry) return unavailable ??= URL.createObjectURL(new Blob());
        if (!blobs.has(id)) blobs.set(id, URL.createObjectURL(entry.file));
        return blobs.get(id);
      },
      motions(manifest = [], manifestEnabled = false) {
        let motions;
        if (manifestEnabled) {
          motions = manifest.filter(entry => entry?.enabled !== false && typeof entry?.url === 'string' &&
            files.has(pathFor(entry.url)));
        } else {
          const entries = new Map(manifest.filter(entry => typeof entry?.url === 'string')
            .map(entry => [pathFor(entry.url), entry]));
          motions = Array.from(files.values(), ({ path }) => path)
            .filter(path => /^motion\/[^/]+\.vmd$/iu.test(path))
            .sort((left, right) => left.localeCompare(right))
            .map(path => {
              const file = path.slice(path.lastIndexOf('/') + 1);
              const id = file.slice(0, -4);
              return entries.get(key(path)) ?? { id, name: id, file, url: '/MMD/' + encodePath(path) };
            }).filter(entry => entry.enabled !== false);
        }
        motionMessage = `匹配 ${motions.length} 个本地动作。`;
        refreshStatus();
        return motions;
      },
    };
  };
})();

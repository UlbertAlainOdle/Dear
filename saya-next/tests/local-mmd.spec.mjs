import { expect, test } from '@playwright/test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { motionFixtureVmd, speechFixturePmx } from './fixtures/mmd-model.mjs';

const model = '/MMD/初音/Lab Model.pmx';
const texture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/n1sAAAAASUVORK5CYII=', 'base64');
const codeRoot = new URL('../../Code/static/libs/three-r106/', import.meta.url);

test('local directory supplies the original MMD loader and its relative textures without a server request', async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), 'saya-local-mmd-'));
  const root = join(directory, 'MMD');
  const assets = new Map();
  const requested = [];
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    requested.push(path);
    const asset = assets.get(path);
    if (!asset) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'Content-Type': asset.type });
    response.end(asset.body);
  });
  try {
    await mkdir(join(root, '初音', 'Textures'), { recursive: true });
    await mkdir(join(root, 'motion'));
    await writeFile(join(root, '初音', 'Lab Model.pmx'), speechFixturePmx('textures\\Skin100%.png'));
    await writeFile(join(root, '初音', 'Textures', 'skin100%.png'), texture);
    await writeFile(join(root, 'motion', 'Idle 01.vmd'), motionFixtureVmd());
    for (const script of ['three.min.js', 'mmdparser.min.js', 'MMDLoader.js']) {
      assets.set('/' + script, { type: 'text/javascript', body: await readFile(new URL(script, codeRoot)) });
    }
    assets.set('/local-mmd.js', { type: 'text/javascript', body: await readFile(new URL('../web/local-mmd.js', import.meta.url)) });
    assets.set('/', { type: 'text/html', body: `<!doctype html><meta charset="utf-8">
      <button id="mmd-local-folder">Choose</button><button id="mmd-local-fallback">Fallback</button>
      <input type="file" id="mmd-local-input" webkitdirectory multiple hidden><p role="status" id="mmd-local-status"></p>
      <script src="/three.min.js"></script><script src="/mmdparser.min.js"></script><script src="/MMDLoader.js"></script><script src="/local-mmd.js"></script>
      <script>
      const presets = [{id:'demo', url:${JSON.stringify(model)}},{id:'absent', url:'/MMD/absent.pmx'}];
      const manager = new THREE.LoadingManager();
      window.local = SayaLocalMmd(presets, available => { window.available = available; });
      manager.setURLModifier(url => local.resolve(url));
      window.load = () => new Promise((resolve, reject) => {
        let loaded;
        manager.onLoad = () => {
          const map = loaded?.material[0].map;
          resolve({ jaw: Number.isInteger(loaded?.morphTargetDictionary?.['あ']), textureWidth: map?.image?.naturalWidth });
        };
        manager.onError = url => reject(new Error('Loader failed for ' + url));
        new THREE.MMDLoader(manager).load(presets[0].url, mesh => { loaded = mesh; }, undefined, reject);
      });
      </script>` });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.locator('#mmd-local-input').setInputFiles(root);
    await expect(page.getByRole('status')).toContainText('找到 1 个模型');
    const loaded = await page.evaluate(() => window.load());
    expect(loaded).toEqual({ jaw: true, textureWidth: 1 });
    expect(await page.evaluate(() => ({ available, motions: local.motions() }))).toEqual({
      available: ['demo'], motions: [{ id: 'Idle 01', name: 'Idle 01', file: 'Idle 01.vmd', url: '/MMD/motion/Idle%2001.vmd' }],
    });
    const manifest = { id: 'IdlePreset', url: '/MMD/motion/Idle%2001.vmd',
      categories: { normal_idle: 25 }, playback: 'loop', cooldown_ms: 3000 };
    expect(await page.evaluate(entry => local.motions([entry, { id: 'absent', url: '/MMD/motion/missing.vmd' },
      { ...entry, id: 'disabled', enabled: false }], true), manifest)).toEqual([manifest]);
    const frames = await page.evaluate(async () => {
      const manager = new THREE.LoadingManager();
      manager.setURLModifier(url => local.resolve(url));
      const loader = new THREE.MMDLoader(manager);
      const motion = await new Promise((resolve, reject) => loader.loadVMD(local.motions()[0].url, resolve, undefined, reject));
      return motion.motions.map(frame => [frame.boneName, frame.frameNum, frame.position[0]]);
    });
    expect(frames).toEqual([['root', 0, 0], ['root', 30, 1]]);
    expect(requested.filter(path => path.startsWith('/MMD/'))).toEqual([]);
    expect(await page.evaluate(async () => (await fetch(local.resolve('/MMD/missing.png'))).arrayBuffer().then(x => x.byteLength))).toBe(0);
    await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const modelDir = await root.getDirectoryHandle('初音', { create: true });
      const textureDir = await modelDir.getDirectoryHandle('Textures', { create: true });
      for (const [directory, name, path] of [[modelDir, 'Lab Model.pmx', '/MMD/初音/Lab Model.pmx'],
        [textureDir, 'skin100%.png', '/MMD/初音/Textures/skin100%.png']]) {
        const handle = await directory.getFileHandle(name, { create: true });
        const writer = await handle.createWritable();
        await writer.write(await fetch(local.resolve(path)).then(response => response.arrayBuffer()));
        await writer.close();
      }
      Object.defineProperty(window, 'showDirectoryPicker', { configurable: true, value: async () => root });
    });
    await page.getByRole('button', { name: 'Choose' }).click();
    await expect.poll(() => page.evaluate(async () => {
      if (!(await indexedDB.databases()).some(entry => entry.name === 'saya-local-mmd')) return false;
      const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open('saya-local-mmd');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        if (!database.objectStoreNames.contains('folders')) return false;
        return await new Promise(resolve => {
          const transaction = database.transaction('folders');
          const request = transaction.objectStore('folders').get('mmd');
          request.onsuccess = () => resolve(Boolean(request.result));
        });
      } finally { database.close(); }
    })).toBe(true);
    await page.reload();
    expect(await page.evaluate(() => local.restore())).toBe(true);
    expect(await page.evaluate(() => window.load())).toEqual({ jaw: true, textureWidth: 1 });
    expect(requested.filter(path => path.startsWith('/MMD/'))).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await new Promise(resolve => server.close(resolve));
  }
});
